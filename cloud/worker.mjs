// GuGod save service. No repository credentials, e-mail addresses or Key in URLs.
const ID = /^[a-f0-9-]{36}$/;
const KEY = /^[A-HJ-NP-Z2-9]{28}$/;
const size = text => new TextEncoder().encode(text).length;
const fail = status => { throw new HttpError(status); };
class HttpError extends Error {
  constructor(status) { super(); this.status = status; }
}
async function digest(key) {
  if (typeof key !== 'string' || !KEY.test(key)) fail(401);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('gugod/v1/' + key));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}
function validateState(s) {
  if (!s || s.format !== 1 || typeof s.name !== 'string' || s.name.length > 24 ||
      !Number.isFinite(s.account?.equity) || s.account.equity < 0 ||
      !Array.isArray(s.history) || !Array.isArray(s.archive) || !Array.isArray(s.bots)) fail(400);
  if (s.game && (!Array.isArray(s.game.R?.b) || !Array.isArray(s.game.lots) ||
      !['open','close'].includes(s.game.phase) || s.game.done)) fail(400);
  const ids = new Set();
  for (const row of s.history) {
    if (!row || !ID.test(row.id) || ids.has(row.id)) fail(400);
    ids.add(row.id);
  }
  const json = JSON.stringify(s);
  if (size(json) > 1500000) fail(413);
  return json;
}
async function route(req, env, path) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  if (!(await env.LIMIT.limit({key:ip})).success) fail(429);
  const hash = await digest(req.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1]);
  if (req.method !== 'POST' || !req.headers.get('content-type')?.startsWith('application/json')) fail(400);
  if (Number(req.headers.get('content-length')) > 1700000) fail(413);
  const raw = await req.text();
  if (size(raw) > 1700000) fail(413);
  let p;
  try { p = JSON.parse(raw); } catch { fail(400); }
  if (!p || typeof p !== 'object') fail(400);
  const query = (sql,...args) => env.DB.prepare(sql).bind(...args);
  const now = Date.now();
  if (path === '/create') {
    if (!(await env.SIGNUP.limit({key:ip})).success) fail(429);
    if (!ID.test(p.operation)) fail(400);
    await query('INSERT OR IGNORE INTO profiles(id,digest,operation,changed) VALUES (?,?,?,?)',
      crypto.randomUUID(), hash, p.operation, now).run();
  }
  const a = await query('SELECT id,revision,operation,changed FROM profiles WHERE digest=?',hash).first();
  if (!a) fail(401);
  if (path === '/create' && p.operation !== a.operation) fail(409);
  if (path === '/create' || path === '/load') {
    if (p.revision === a.revision || path === '/create') return a;
    const row = await query('SELECT id,revision,operation,changed,state FROM profiles WHERE digest=?',hash).first();
    if (!row) fail(401);
    return {...row, state:JSON.parse(row.state)};
  }
  if (path === '/records') {
    if (!Array.isArray(p.ids) || p.ids.length > 12 || !p.ids.every(id=>ID.test(id))) fail(400);
    // Avoid accumulating twelve very large rounds in the same Worker response.
    const rows = [];
    let bytes = 0;
    for (const id of p.ids) {
      const row = await query('SELECT body FROM rounds WHERE owner=? AND id=?',a.id,id).first();
      if (!row) fail(404);
      rows.push([id,JSON.parse(row.body)]);
      bytes += row.body.length;
      if (bytes >= 900000) break;
    }
    return { rows };
  }
  if (path === '/upload') {
    if (!Array.isArray(p.rows) || !p.rows.length || p.rows.length > 20) fail(400);
    const stmts = p.rows.map(pair=>{
      if (!Array.isArray(pair)) fail(400);
      const [id,record] = pair;
      if (!ID.test(id) || !Array.isArray(record?.trades) || typeof record.ts !== 'string') fail(400);
      const json = JSON.stringify(record);
      if (size(json) > 1500000) fail(413);
      return query('INSERT OR IGNORE INTO rounds(owner,id,body) VALUES (?,?,?)',a.id,id,json);
    });
    await env.DB.batch(stmts);
    return { ok:true };
  }
  if (path !== '/save' && path !== '/rotate') fail(404);
  if (!ID.test(p.operation) || !Number.isSafeInteger(p.revision)) fail(400);
  // A lost acknowledgement must not apply the same settlement twice.
  if (p.operation === a.operation) return a;
  if (a.revision !== p.revision) fail(409);
  let results;
  if (path === '/rotate') {
    const next = await digest(p.key);
    if (next === hash) fail(400);
    results = [await query('UPDATE profiles SET digest=?,revision=revision+1,operation=?,changed=? WHERE digest=? AND revision=?',
      next,p.operation,now,hash,p.revision).run()];
  } else {
    const json = validateState(p.state);
    // Only publish a complete manifest. Remove just the previous revision's
    // deleted records, never uploads being staged by another device.
    const old = await query("SELECT json_extract(state,'$.history') AS history FROM profiles WHERE digest=? AND revision=?",hash,p.revision).first();
    if (!old) fail(409);
    const keep = new Set(p.state.history.map(item=>item.id));
    const removed = JSON.parse(old.history || '[]').map(row=>row.id).filter(id=>!keep.has(id));
    const stmts = [query(`UPDATE profiles SET state=?1,revision=revision+1,operation=?2,changed=?3
      WHERE digest=?4 AND revision=?5 AND NOT EXISTS (
        SELECT 1 FROM json_each(?1,'$.history') h WHERE NOT EXISTS (
          SELECT 1 FROM rounds WHERE owner=?6 AND id=json_extract(h.value,'$.id')
        )
      )`,json,p.operation,now,hash,p.revision,a.id)];
    if (removed.length) stmts.push(query(`DELETE FROM rounds WHERE owner=? AND id IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM profiles WHERE id=? AND operation=?)`,a.id,JSON.stringify(removed),a.id,p.operation));
    results = await env.DB.batch(stmts);
  }
  if (!results[0].meta.changes) fail(409);
  return {id:a.id,revision:p.revision+1,operation:p.operation,changed:now};
}
export default {
  async fetch(request,env) {
    const origin = request.headers.get('Origin');
    if (origin !== env.APP_ORIGIN) return new Response(null,{status:403});
    const headers = {
      'Access-Control-Allow-Origin':origin, 'Access-Control-Allow-Methods':'POST, OPTIONS',
      'Access-Control-Allow-Headers':'authorization, content-type', 'Access-Control-Max-Age':'3600',
      'Cache-Control':'no-store', 'Vary':'Origin', 'X-Content-Type-Options':'nosniff',
    };
    if (request.method === 'OPTIONS') return new Response(null,{status:204,headers});
    try {
      const data = await route(request,env,new URL(request.url).pathname);
      return Response.json(data,{headers});
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      return Response.json({error:status},{status,headers});
    }
  }
};
