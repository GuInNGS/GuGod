import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../cloud/worker.mjs';

const uuid = () => crypto.randomUUID();
const origin = 'https://guinngs.github.io';
const key = 'A'.repeat(28), second = 'B'.repeat(28);
const state = history => ({format:1,account:{equity:100000},name:'训练',bots:[],archive:[],history});
const record = {ts:'2026-12-16T01:11:00.000Z',trades:[]};

// Exercise the production SQL and schema without a Cloudflare login.
function service(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../cloud/schema.sql',import.meta.url),'utf8'));
  t.after(()=>db.close());
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return { bind(...values) {
        if (sql.includes('?1')) values = [Object.fromEntries(values.map((v,i)=>[i+1,v]))];
        return { first:()=>stmt.get(...values), run:()=>({meta:stmt.run(...values)}) };
      }};
    },
    batch(stmts) {
      db.exec('BEGIN');
      try { const output = stmts.map(s=>s.run()); db.exec('COMMIT'); return output; }
      catch(e) { db.exec('ROLLBACK'); throw e; }
    }
  };
  const limit = { limit:()=>({success:true}) };
  const env = {APP_ORIGIN:origin,DB,LIMIT:limit,SIGNUP:limit};
  const call = async (path,body={},token=key,status=200,from=origin)=>{
    const res = await worker.fetch(new Request('https://unit.test/'+path,{
      method:'POST',headers:{'content-type':'application/json','Authorization':'Bearer '+token,'Origin':from},
      body:JSON.stringify(body)
    }),env);
    assert.equal(res.status,status,path);
    if (status===403) return;
    assert.equal(res.headers.get('Cache-Control'),'no-store');
    return res.json();
  };
  return {db,call,env};
}

test('云档分开授权，D1 不保存原始 Key，拒绝陌生站点和无效 Key', async t=>{
  const {db,call,env} = service(t);
  const operation = uuid();
  await call('create',{operation},key,403,'https://example.org');
  await call('load',{},'short',401);
  const a = await call('create',{operation});
  assert.equal((await call('create',{operation})).id,a.id);
  await call('create',{operation:uuid()},key,409);
  await call('load',{},second,401);
  const b = await call('create',{operation:uuid()},second);
  assert.notEqual(a.id,b.id);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM profiles').all()).includes(key));
  const id = uuid();
  await call('upload',{rows:[[id,record]]});
  await call('records',{ids:[id]},second,404);
  await call('save',{revision:0,operation:uuid(),state:state([{id}])},second,409);
  env.LIMIT = {limit:()=>({success:false})};
  await call('load',{},key,429);
});

test('多端保存按版本防覆盖，断网重发不重复结算，换 Key 后旧凭据失效', async t=>{
  const {call} = service(t);
  await call('create',{operation:uuid()});
  const body = {revision:0,operation:uuid(),state:state([])};
  assert.equal((await call('save',body)).revision,1);
  assert.equal((await call('save',body)).revision,1);
  await call('save',{...body,operation:uuid()},key,409);
  assert.deepEqual((await call('load')).state,body.state);
  assert.ok(!('state' in await call('load',{revision:1})));
  await call('rotate',{key:second,revision:0,operation:uuid()},key,409);
  const r = await call('rotate',{key:second,revision:1,operation:uuid()});
  assert.equal(r.revision,2);
  await call('load',{},key,401);
  assert.deepEqual((await call('load',{},second)).state,body.state);
});

test('复盘分批上传、重复提交、标记和删除不会破坏其他对局', async t=>{
  const {call} = service(t);
  await call('create',{operation:uuid()});
  const id = uuid(), newer = uuid();
  const first = {revision:0,operation:uuid(),state:state([{id}])};
  await call('save',first,key,409);
  await call('upload',{rows:[[id,record]]});
  await call('upload',{rows:[[id,{...record,ts:'repeated'}],[newer,record]]});
  await call('save',first);
  assert.deepEqual((await call('records',{ids:[id]})).rows,[[id,record]]);
  await call('save',{operation:uuid(),revision:1,state:state([{id,marked:true}])});
  assert.equal((await call('load')).state.history[0].marked,true);
  await call('save',{operation:uuid(),revision:2,state:state([{id:newer}])});
  await call('records',{ids:[id]},key,404);
  assert.equal((await call('records',{ids:[newer]})).rows[0][0],newer);
  await call('save',{operation:uuid(),revision:3,state:state([{id:newer},{id:newer}])},key,400);
  await call('save',{operation:uuid(),revision:3,state:state([])});
  await call('records',{ids:[newer]},key,404);
});
