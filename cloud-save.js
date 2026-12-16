/* 独立本机档和各个云账户分开保存。离线副本只保留服务端签发的账户编号，不保留 Key。 */
const SaveMerge = (() => {
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  const sameProgress = (a,b) => !!a && !!b && same(a.account,b.account) && same(a.game,b.game);
  const order = (a,b) => Date.parse(b.ts)-Date.parse(a.ts);
  const manifest = records => records.map(r=>({id:r.cloudId,marked:!!r.marked}));

  // 历史本机档没有稳定的云端 ID。用结算时间和题目去重，同一题的两次训练仍是两局。
  function localExtras(local, current) {
    const signature = r => JSON.stringify([r.ts,r.rid || (r.code+'|'+r.start)]);
    const seen = new Set(current.map(signature));
    const ids = new Set(current.map(r=>r.cloudId).filter(Boolean));
    return local.filter(r=>{
      if (!r?.ts || !Array.isArray(r.trades) || ids.has(r.cloudId) || seen.has(signature(r))) return false;
      seen.add(signature(r));
      if (r.cloudId) ids.add(r.cloudId);
      return true;
    });
  }

  // 只合并同一账户。以最后一次同步为共同起点，保留两端新增、标星和明确删除的记录。
  // 资金、未完成局与对应的账户归档始终整套选择，绝不累加两边的余额。
  function plan(local, remote, left, right, choice) {
    if (!local.id || local.id !== remote.id) throw new Error('存档编号不一致');
    const a = local.state, b = remote.state, base = local.base;
    const unchanged = local.revision === remote.revision;
    const localMoved = !sameProgress(a,base), remoteMoved = !unchanged && !sameProgress(b,base);
    const conflict = !choice && localMoved && remoteMoved && !sameProgress(a,b);
    const useLocal = choice ? choice === 'local' : unchanged || localMoved;
    const previous = new Map((base?.history || []).map(m=>[m.id,m.marked]));
    const fromLocal = new Map(left.map(r=>[r.cloudId,r]));
    const fromRemote = new Set(right.map(r=>r.cloudId));
    const newIds = new Set(local.pending);
    const records = [];
    for (const r of right) {
      const id = r.cloudId, mine = fromLocal.get(id);
      if (!mine && (previous.has(id) || unchanged)) continue;
      const marked = mine && mine.marked !== previous.get(id) ? mine.marked : r.marked;
      records.push({...r,marked:!!marked});
    }
    const additions = left.filter(r=>!fromRemote.has(r.cloudId) && newIds.has(r.cloudId));
    records.push(...additions);
    records.sort(order);
    const state = {...(useLocal ? a : b),history:manifest(records)};
    for (const field of ['name','bots','mode','study']) {
      if (base && same(a[field],base[field])) state[field] = b[field];
      else if (base && same(b[field],base[field])) state[field] = a[field];
    }
    return {state,records,conflict,useLocal,pending:additions.map(r=>r.cloudId)};
  }
  return {plan,localExtras,manifest,order,sameProgress};
})();

const Cloud = (() => {
  const endpoint = location.origin === 'http://127.0.0.1:8931' ? 'http://127.0.0.1:8787'
    : location.origin === 'https://guinngs.github.io' ? 'https://gugod-saves.guinngs.workers.dev' : '';
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const uuid = () => crypto.randomUUID();
  const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(28)), x => alphabet[x & 31]).join('');
  const pretty = key => 'GUGOD-' + key.match(/.{4}/g).join('-');
  const normalize = value => value.toUpperCase().replace(/[\s-]/g,'').replace(/^GUGOD(?=.{28}$)/,'');
  const current = 'gugod_cloud_session';
  const parked = id => id + '/offline';
  const guestRound = 'gugod_guest_round';
  let db, session, queue = Promise.resolve(), timer, retry, running, locked = false, ready = false;
  let message = '', status = '', warning = false, known = new Set(), draftSerial = 0;
  const isActive = () => !!session;
  const isLinked = () => !!session?.key;
  let generation = null;
  const error = (code, text) => Object.assign(new Error(text), {code});
  const explanation = e => e.code ? e.message : '连接中断。进度保留在本机，联网后会重试。';
  const bytes = s => new TextEncoder().encode(s).length;
  function localJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  }
  async function api(key, path, body = {}) {
    if (!endpoint) throw error(503,'此版本尚未连接云存档服务。可继续本机训练。');
    const response = await fetch(endpoint + '/' + path, {
      method:'POST', mode:'cors', credentials:'omit', cache:'no-store', redirect:'error',
      referrerPolicy:'no-referrer', signal:AbortSignal.timeout(20000),
      headers:{'Content-Type':'application/json', Authorization:'Bearer ' + key},
      body:JSON.stringify(body)
    });
    if (!response.ok) {
      const errors = {400:'存档格式不受支持。',401:'Key 不正确或已更换。',403:'当前网址未获授权，请从游戏主页访问。',
        404:'记录已在其他设备更新，请重新同步。',409:'云端有更新。请选择要保留的进度。',
        413:'单局存档过大，已暂停上传。',429:'同步请求较多，请稍后重试。'};
      throw error(response.status,errors[response.status] || '云端暂时不可用，请稍后重试。');
    }
    // Only the two free-text fields are rendered verbatim with textContent.
    return JSON.parse(await response.text(), (key,value) => {
      if (['__proto__','constructor','prototype'].includes(key)) return undefined;
      return typeof value === 'string' && key !== 'text' ? value.replaceAll('<','‹') : value;
    });
  }
  // IndexedDB keeps pending changes alongside their records in one transaction.
  async function database() {
    if (db) return db;
    db = await new Promise((resolve,reject)=>{
      const req = indexedDB.open('gugod-cloud-v1',1);
      req.onupgradeneeded = () => req.result.createObjectStore('saves');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(error(507,'本机存储不可用，请允许浏览器保存数据。'));
    });
    return db;
  }
  async function cache(read, writes = [], deletes = [], removeOwner = null) {
    const conn = await database();
    return new Promise((resolve,reject)=>{
      const tx = conn.transaction('saves',writes.length || deletes.length ? 'readwrite' : 'readonly');
      const table = tx.objectStore('saves');
      const gets = read.map(key=>table.get(key));
      const active = writes.find(([k])=>k===current);
      let stale = false;
      function write() {
        // 公用设备连同旧版缓存、云端已删除的历史和备份一起移除，仅限这个账户。
        if (removeOwner) table.delete(IDBKeyRange.bound(removeOwner+'/',removeOwner+'/\uffff'));
        for (const k of deletes) table.delete(k);
        for (const [k,v] of writes) table.put(v,k);
      }
      // 旧标签页不能在另一页退出或切换账号之后把旧 Key 写回。
      if (writes.length || deletes.length) {
        const check = table.get(current);
        check.onsuccess = () => {
          if ((check.result?.generation ?? null) !== generation) {
            stale = true;
            tx.abort();
            return;
          }
          if (active) active[1].generation = uuid();
          write();
        };
      } else write();
      tx.oncomplete = () => {
        if (active) generation = active[1].generation;
        resolve(gets.map(req=>req.result));
      };
      tx.onabort = () => reject(stale ? error(412,'其他页面已切换或更新存档。请先导出备份，再刷新此页。')
        : error(507,'本机缓存空间不足，暂未保存，请保留此页面。'));
    });
  }
  const recordKey = (s,id) => s.id + '/' + id;
  function persist(s, rows = [], extra = [], deletes = []) {
    const writes = [[current, structuredClone(s)], ...extra, ...rows.map(([id,r])=>[recordKey(s,id),structuredClone(r)])];
    queue = queue.catch(()=>{}).then(()=>cache([],writes,deletes));
    return queue;
  }
  function gameState() {
    const g = G.game;
    if (!g || g.done) return null;
    const { _ind, ...R } = g.R;
    const { signals, ...rest } = g;
    return structuredClone({ ...rest, R });
  }
  function checkGame(g) {
    if (!g) return;
    if (!g.R?.b?.[g.idx] || !Number.isInteger(g.idx) || g.idx < g.P || g.idx > g.lastIdx ||
        !['open','close'].includes(g.phase) || g.done || !Array.isArray(g.lots) ||
        g.lots.reduce((n,lot)=>n+lot.shares,0) !== g.shares || !Number.isFinite(g.cash)) {
      throw error(400,'本局数据不完整，未替换现有存档。');
    }
  }
  function snapshot(name,archive) {
    return {
      format:1, name, archive, account:{ ...loadAcc() }, mode:{ ...selectedMode,leverage:1 },
      bots:[...selectedBots], study:G.study || '', game:gameState(),
      history:loadRecs().map(r=>({id:r.cloudId || (r.cloudId = uuid()), marked:!!r.marked}))
    };
  }
  function validate(s) {
    if (s?.format !== 1 || !Array.isArray(s.history) || !Array.isArray(s.bots) ||
        !Array.isArray(s.archive) || !Number.isFinite(s.account?.equity) || s.account.equity < 0)
      throw error(400,'这份存档尚未完成首次同步或版本不兼容。');
    checkGame(s.game);
  }
  function apply(s, records) {
    const data = s.state;
    validate(data);
    session = s;
    $('cloudNick').value = data.name;
    ACC = {...data.account};
    RECS = records;
    known = new Set(data.history.map(m=>m.id));
    compareGuest();
    selectedMode = validMode(data.mode);
    selectedBots = Object.keys(ADVISERS).filter(id=>data.bots.includes(id));
    G.study = ['all','volume','index','macd','chips'].includes(data.study) ? data.study : undefined;
    G.game = structuredClone(data.game);
    G.resuming = !!G.game;
    G.hover = -1;
    G.saved = false;
    G.lastRec = null;
    NEXT = null;
    refreshHistBadge();
    if (G.game) renderAll();
    showStart();
  }
  async function hydrate(s) {
    validate(s.state);
    const list = s.state.history;
    const rows = await cache(list.map(m=>recordKey(s,m.id)));
    const missing = list.filter((_,i)=>!rows[i]).map(m=>m.id);
    const found = new Map();
    if (missing.length && !s.key) throw error(507,'离线副本缺少对局，请重新连接原 Key。');
    while (missing.length) {
      const ids = missing.slice(0,12);
      const {rows:page} = await api(s.key,'records',{ids});
      if (!page?.length || page.some(([id,r],i)=>id!==ids[i] || !Array.isArray(r?.trades)))
        throw error(400,'历史对局不完整，请重试。');
      await cache([],page.map(([id,r])=>[recordKey(s,id),r]));
      for (const [id,r] of page) found.set(id,r);
      missing.splice(0,page.length);
    }
    return list.map((m,i)=>({...(rows[i] || found.get(m.id)),cloudId:m.id,marked:m.marked}));
  }
  function note(text,bad = false) {
    status = text;
    warning = bad;
    draw();
  }
  function changed({clearHistory = false, name} = {}) {
    if (!ready) return;
    if (!session) {
      try {
        if (G.game && !G.game.done) localStorage.setItem(guestRound,JSON.stringify(gameState()));
        else localStorage.removeItem(guestRound);
      } catch { STORAGE_FAIL = true; }
      return;
    }
    const s = session;
    if (!s.dirty) s.base = s.state;
    s.state = snapshot(name ?? s.state.name,clearHistory ? [] : s.state.archive);
    const additions = loadRecs().filter(r=>!known.has(r.cloudId)).map(r=>[r.cloudId,r]);
    const present = new Set(s.state.history.map(m=>m.id));
    s.pending = [...s.pending.filter(id=>present.has(id)),...additions.map(([id])=>id)];
    const removed = [...known].filter(id=>!present.has(id)).map(id=>recordKey(s,id));
    known = present;
    s.dirty = true;
    s.operation = uuid();
    draftSerial++;
    persist(s,additions,[],removed).catch(e=>note(explanation(e),true));
    if (!s.key) { note('已保存在本机，连接原 Key 后自动合并。'); return; }
    if (s.conflict) { note('进度冲突，请选择存档',true); return; }
    note('待同步');
    schedule(550);
  }
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(()=>sync(),ms);
  }
  async function upload(s) {
    const docs = await cache(s.pending.map(id=>recordKey(s,id)));
    let rows = [], total = 0;
    for (let i=0;i<docs.length;i++) {
      if (!docs[i]) throw error(507,'缺少本机待上传对局，请保留此页并导出备份。');
      const len = bytes(JSON.stringify(docs[i])) + 80;
      if (rows.length && (total + len > 1500000 || rows.length >= 20)) {
        await api(s.key,'upload',{rows});
        rows = []; total = 0;
      }
      rows.push([s.pending[i],docs[i]]);
      total += len;
    }
    if (rows.length) await api(s.key,'upload',{rows});
  }
  async function push(s) {
    await queue;
    const copy = structuredClone(s);
    await upload(copy);
    const reply = await api(copy.key,'save',{state:copy.state,operation:copy.operation,revision:copy.revision});
    if (session !== s) return;
    s.revision = reply.revision;
    s.changed = reply.changed;
    s.pending = s.pending.filter(id=>!copy.pending.includes(id));
    s.dirty = s.operation !== copy.operation;
    if (s.dirty) s.base = copy.state;
    else delete s.base;
    await persist(s);
    if (s.dirty) schedule(350);
  }
  async function pull(s, force = false) {
    const serial = draftSerial;
    const data = await api(s.key,'load', force ? {} : {revision:s.revision});
    if (!Object.hasOwn(data,'state')) return;
    const fresh = {...data,key:s.key,dirty:false,pending:[],backup:s.backup};
    const records = await hydrate(fresh);
    if (session !== s || draftSerial !== serial || !START.open || (!force && G.game && !G.game.done && !locked)) {
      if (session === s) {
        s.conflict = true;
        s.other = describe(fresh.state);
        s.otherRevision = fresh.revision;
        await persist(s);
      }
      return;
    }
    await persist(fresh,[],await backupBeforeSwitch(s,fresh));
    apply(fresh,records);
  }
  async function sync() {
    if (!isLinked() || running || session.conflict || session.rotating) return running;
    // A reconnect during a clean, active round needs no request. Starting a
    // no-op Promise here would leave 'running' set after its synchronous finally.
    if (!session.dirty && !START.open) return;
    clearTimeout(retry);
    const s = session;
    note('同步中…');
    running = (async()=>{
      try {
        if (s.dirty) await push(s);
        else if (START.open) await pull(s);
        if (session?.conflict) note('云端有更新，请选择存档',true);
        else note(session?.dirty?'待同步':'已同步');
      } catch(e) {
        if (s !== session) return;
        if (e.code === 409) {
          s.conflict = true;
          try {
            const remote = await api(s.key,'load');
            s.other = describe(remote.state);
            s.otherRevision = remote.revision;
          } catch {}
          await persist(s).catch(()=>{});
        }
        else if (!e.code || e.code === 429 || e.code >= 500) retry = setTimeout(()=>sync(),30000);
        note(explanation(e),true);
      } finally {
        running = null;
        draw();
        if (session?.dirty && !warning && !session.conflict) schedule(450);
      }
    })();
    return running;
  }
  async function create() {
    if (session) return;
    const key = randomKey();
    const reply = await api(key,'create',{operation:uuid()});
    const state = snapshot($('cloudName').value.trim() || '训练者',localJSON(ACC_ARCH_KEY,[]));
    const s = {...reply,state,key,operation:uuid(),pending:state.history.map(m=>m.id),dirty:true};
    await persist(s,loadRecs().map(r=>[r.cloudId,r]));
    session = s;
    known = new Set(s.pending);
    compareGuest();
    $('cloudNick').value = state.name;
    reveal();
    await sync();
  }
  async function login() {
    if (isLinked()) return;
    const key = normalize($('cloudInput').value);
    if (!/^[A-HJ-NP-Z2-9]{28}$/.test(key)) throw error(400,'请输入完整的存档 Key，可直接粘贴带横线的格式。');
    await queue;
    const reply = await api(key,'load');
    const fresh = {...reply,key,dirty:false,pending:[]};
    const records = await hydrate(fresh);
    // 服务端验证成功后再按账户编号找离线副本。切换到别的 Key 不会带走这边的记录。
    const local = session?.id === fresh.id ? session : (await cache([parked(fresh.id)]))[0];
    const extra = session && session.id !== fresh.id ? [[parked(session.id),session]] : [];
    if (local && local.id !== fresh.id) throw error(400,'离线存档与当前账户不符。');
    if (local?.dirty && local.operation !== fresh.operation) {
      await combine(local,fresh,await hydrate(local),records,null,extra);
    } else {
      extra.push(...await backupBeforeSwitch(local,fresh));
      await persist(fresh,[],extra,[parked(fresh.id)]);
      apply(fresh,records);
      note('已同步');
    }
    $('cloudInput').value = '';
  }
  async function backupBeforeSwitch(local,fresh) {
    fresh.backup = !!local?.backup;
    if (!local || fresh.backup || SaveMerge.sameProgress(local.state,fresh.state)) return [];
    fresh.backup = true;
    return [[fresh.id+'/backup',{state:local.state,records:await hydrate(local)}]];
  }
  function download(name,blob) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),5000);
  }
  function backup(state,records) {
    download('GuGod-训练备份-' + Date.now() + '.json',new Blob([JSON.stringify({state,records})],{type:'application/json'}));
  }
  async function combine(local,fresh,left,right,choice,extra=[]) {
    const result = SaveMerge.plan(local,fresh,left,right,choice);
    if (result.conflict || (choice && local.otherRevision != null && local.otherRevision !== fresh.revision)) {
      const unresolved = {...local,key:fresh.key,conflict:true,other:describe(fresh.state),
        otherRevision:fresh.revision,combinedCount:result.records.length};
      await persist(unresolved,[],extra,[parked(fresh.id)]);
      apply(unresolved,left);
      note(choice ? '云端再次更新，请核对后重新选择。' : '两端都练过，请选择继续使用的资金和对局。',true);
      return;
    }
    const {state,records,pending,useLocal} = result;
    const saved = useLocal ? {state:fresh.state,records:right} : {state:local.state,records:left};
    await commitMerge(fresh,state,records,pending,saved,extra);
  }
  // 将备份、合并结果和待上传对局一起落盘，成功后才切换界面并提交云端版本。
  async function commitMerge(fresh,state,records,pending,saved,extra=[]) {
    validate(state);
    const dirty = pending.length > 0 || JSON.stringify(state) !== JSON.stringify(fresh.state);
    const merged = {...fresh,state,pending,dirty,operation:uuid(),backup:true};
    if (dirty) merged.base = fresh.state;
    const ids = new Set(pending);
    const rows = records.filter(r=>ids.has(r.cloudId)).map(r=>[r.cloudId,r]);
    await persist(merged,rows,[...extra,[fresh.id+'/backup',saved]],[parked(fresh.id)]);
    apply(merged,records);
    if (dirty) await sync();
    if (!merged.dirty && !merged.conflict) note('已同步 · 合并后共 ' + records.length + ' 局，已在本机备份。');
  }
  async function resolveConflict(local) {
    const s = session;
    if (!s?.key || !s.conflict) return;
    const fresh = {...await api(s.key,'load'),key:s.key,dirty:false,pending:[]};
    await combine(s,fresh,loadRecs(),await hydrate(fresh),local?'local':'remote');
  }
  async function rotate() {
    const s = session;
    if (!s.rotating) {
      if (s.dirty || s.conflict) throw error(409,'请先同步当前进度。');
      if (!confirm('更换后旧 Key 和旧二维码将失效。其他设备要用新 Key 登录，确定更换？')) return;
      s.rotating = {key:randomKey(),operation:uuid(),revision:s.revision};
      await persist(s);
    }
    let result;
    try { result = await api(s.key,'rotate',s.rotating); }
    catch(e) {
      if (e.code === 409) {
        delete s.rotating;
        s.conflict = true;
        await persist(s);
        throw e;
      }
      if (e.code !== 401) throw e;
      result = await api(s.rotating.key,'load',{revision:s.revision+1});
      if (result.id !== s.id) throw e;
    }
    s.key = s.rotating.key;
    s.revision = result.revision;
    s.changed = result.changed;
    delete s.rotating;
    await persist(s);
    reveal();
    note('已更换 Key');
    if (s.dirty) schedule(200);
  }
  async function disconnect(remove = false) {
    const s = session;
    if (!s || s.rotating) return;
    const text = remove
      ? '将从这台设备移除当前云存档的登录信息、离线副本和合并备份，返回独立本机档。云端记录保留。确定退出？'
      : s.key ? '退出后本设备可沿用当前进度训练。重新输入原 Key 会自动合并新增复盘。请先保存 Key，公用设备请改用「退出并移除副本」。'
        : '切换到独立本机档？当前离线进度会保留，下次连接原 Key 时合并。';
    if (!confirm(text)) return;
    clearTimeout(timer);
    clearTimeout(retry);
    if (s.key && s.dirty && !s.conflict) await sync();
    if (s.rotating || s.conflict) throw error(409,'请先解决进度冲突或完成更换 Key。');
    if (s.dirty && remove) throw error(409,'还有待上传进度，请先完成同步后再移除副本。');
    await queue;
    if (remove) {
      await cache([],[],[current],s.id);
    } else if (s.key) {
      const {key,...offline} = s;
      await persist(offline);
    } else {
      await cache([],[[parked(s.id),s]],[current]);
    }
    clearTimeout(timer);
    clearTimeout(retry);
    conceal();
    session = null;
    location.reload();
  }

  // 旧版本退出后写入独立本机档，无法证明它属于哪个用户。只在本人确认后导入。
  let guest = null;
  function compareGuest() {
    guest = null;
    if (!isLinked()) return;
    const list = localJSON(LS_KEY,[]);
    if (!Array.isArray(list)) return;
    const rows = SaveMerge.localExtras(list,loadRecs());
    if (!rows.length) return;
    const account = localJSON(ACC_KEY,null);
    guest = {rows,account,game:localJSON(guestRound,null),archive:localJSON(ACC_ARCH_KEY,[])};
  }
  async function importGuest(useAccount) {
    const s = session;
    if (!s?.key || s.dirty || s.conflict || s.rotating) return;
    compareGuest();
    if (!guest) return;
    const {rows,account,game,archive} = guest;
    const mode = useAccount ? '同时改用独立本机档的资金和未完成对局' : '保留当前云端资金和未完成对局';
    if (!confirm('将独立本机档中的 '+rows.length+' 局复盘合并到「'+s.state.name+'」，'+mode+'。请确认属于同一位玩家。')) return;
    const added = rows.map(r=>({...r,cloudId:uuid()}));
    const records = [...loadRecs(),...added].sort(SaveMerge.order);
    const state = {...s.state,history:SaveMerge.manifest(records)};
    if (useAccount) Object.assign(state,{account,game,archive});
    await commitMerge(s,state,records,added.map(r=>r.cloudId),{state:s.state,records:loadRecs()});
  }
  async function restore() {
    const s = session;
    if (!s?.key || s.dirty || s.conflict || s.rotating) return;
    const [saved] = await cache([s.id+'/backup']);
    if (!saved) throw error(404,'本机没有可恢复的备份。');
    validate(saved.state);
    if (!confirm('恢复备份中的账户和未完成对局？\n'+describe(saved.state)+'\n保留当前已有复盘，同时备份当前进度。')) return;
    const existing = new Set(loadRecs().map(r=>r.cloudId));
    const added = saved.records.filter(r=>!existing.has(r.cloudId));
    const records = [...loadRecs(),...added].sort(SaveMerge.order);
    const state = {...saved.state,history:SaveMerge.manifest(records)};
    await commitMerge(s,state,records,added.map(r=>r.cloudId),{state:s.state,records:loadRecs()});
  }
  function describe(state) {
    const g = state.game;
    return '¥' + money(state.account.equity) + ' · ' + (g ?
      '第 ' + (g.idx-g.P+1) + ' 日' + (g.phase==='open'?'开盘':'收盘') + ' · 持仓 ' + g.shares + ' 股' :
      '完成 ' + state.account.rounds + ' 局');
  }
  function conceal() {
    $('cloudSecret').hidden = true;
    $('cloudKey').textContent = '';
    const c = $('cloudCard');
    c.getContext('2d').clearRect(0,0,c.width,c.height);
  }
  function reveal() {
    const key = pretty(session.key);
    $('cloudKey').textContent = key;
    $('cloudSecret').hidden = false;
    const c = $('cloudCard'), ctx = c.getContext('2d');
    ctx.fillStyle = '#0c231f';
    ctx.fillRect(0,0,c.width,c.height);
    ctx.textAlign = 'center';
    function line(s,y,font,color) { ctx.fillStyle = color; ctx.font=font; ctx.fillText(s,360,y,660); }
    line('GuGod  ·  训练存档',72,'bold 36px sans-serif','#f6d698');
    const code = qrcode(0,'M');
    code.addData('https://guinngs.github.io/GuGod/#save=' + key);
    code.make();
    const n = code.getModuleCount(), cell = Math.floor(400/(n+8)), pad = 360-n*cell/2;
    ctx.fillStyle='#fff';
    ctx.fillRect(160,110,400,400);
    ctx.fillStyle='#071512';
    for(let y=0;y<n;y++) for(let x=0;x<n;x++) if (code.isDark(y,x)) ctx.fillRect(pad+x*cell,pad-50+y*cell,cell,cell);
    line(key,578,'bold 26px monospace','#fff');
    line('扫码恢复进度  ·  请勿分享此卡',641,'24px sans-serif','#c1d6cb');
  }
  function draw() {
    const s = session, busy = !!running || locked;
    const linked = isLinked(), offline = !!s && !linked;
    const mode = s?.conflict ? '有冲突' : warning ? '需检查' : !s ? '本机' : offline ? '离线' : s.dirty ? '待同步' : '云端';
    $('saveMode').textContent = mode;
    $('cloudEntryText').textContent = !s ? '云存档' : warning ? '同步提醒' : offline ? '离线续练' : s.dirty ? '待同步' : '我的存档';
    $('cloudEntry').dataset.status = warning ? 'warning' : linked ? 'online' : '';
    $('configure').dataset.sync = warning ? 'warning' : !s ? '' : offline ? 'offline' : s.dirty ? 'pending' : 'ok';
    $('configure').title = '开局设置 · '+mode+(status ? ' · '+status : '');
    $('cloudGuest').hidden = linked;
    $('cloudLinked').hidden = !linked;
    $('cloudCreate').hidden = $('guestIntro').hidden = offline;
    $('offlineInfo').hidden = $('offlineActions').hidden = !offline;
    $('cloudInputLabel').textContent = offline ? '输入原 Key，重连并自动合并' : '已有存档 · 换设备继续';
    if (offline) {
      $('offlineDetails').textContent = describe(s.state)+' · 新增 '+s.pending.length+' 局待合并';
    }
    $('cloudMsg').textContent = message || status;
    $('cloudMsg').classList.toggle('problem',warning);
    $('cloudClose').disabled = locked;
    for (const b of $('cloudDialog').querySelectorAll('[data-cloud]')) b.disabled = busy;
    $('cloudSummary').textContent = s ? s.state.name + ' · 历史复盘 ' + s.state.history.length + ' 局' :
      '创建时同步当前账户、' + loadRecs().length + ' 局复盘、设置和未完成对局，保留独立本机档。';
    if (!linked) return;
    const blocked = busy || s.dirty || s.rotating || s.conflict;
    $('cloudImport').hidden = !guest || !!s.conflict;
    if (guest) {
      $('guestCount').textContent = '独立本机档另有 '+guest.rows.length+' 局 · 查看并合并';
      $('guestCompare').textContent = '本机  '+(guest.account ? describe(guest) : '仅有复盘')+'\n云端  '+describe(s.state);
      $('importAccount').hidden = !guest.account;
      for (const b of $('cloudImport').querySelectorAll('button')) b.disabled = !!blocked;
    }
    $('cloudRestore').disabled = !!blocked;
    $('cloudDisconnect').disabled = busy || !!s.conflict || !!s.rotating;
    $('cloudRemove').disabled = busy || !!s.conflict || !!s.rotating;
    $('cloudStamp').textContent = '上次同步  ' + (s.revision ? new Date(s.changed).toLocaleString('zh-CN',{hour12:false}) : '待完成');
    $('cloudConflict').hidden = !s.conflict;
    if (s.conflict) {
      $('cloudCompare').textContent = '本机  ' + describe(s.state) + '\n云端  ' + (s.other || '待重新读取')
        + (s.combinedCount != null ? '\n合并后共 '+s.combinedCount+' 局复盘' : '');
    }
    $('cloudBackup').hidden = !s.backup;
    $('cloudRotate').textContent = s.rotating ? '继续更换 Key' : '更换 Key';
    $('cloudRotate').disabled = busy || !!s.conflict || (s.dirty && !s.rotating);
    $('cloudSync').disabled = busy || !!s.conflict || !!s.rotating;
    $('cloudRename').disabled = busy || !!s.rotating || !!s.conflict;
    $('cloudToggle').textContent = $('cloudSecret').hidden ? '查看存档 Key' : '收起存档 Key';
  }
  async function task(fn) {
    if (locked) return;
    locked = true;
    message = '';
    draw();
    try { await running; await fn(); }
    catch(e) { note(explanation(e),true); }
    finally { locked = false; draw(); }
  }
  function dialog() {
    message = '';
    conceal();
    compareGuest();
    $('cloudImport').open = false;
    if (session) $('cloudNick').value = session.state.name;
    $('cloudDialog').showModal();
    draw();
  }
  const actions = {
    create, login, rotate, disconnect, sync,
    remove:()=>disconnect(true), restore,
    importRecords:()=>importGuest(false), importAccount:()=>importGuest(true),
    toggle:()=> $('cloudSecret').hidden ? reveal() : conceal(),
    copy:async()=>{
      try { await navigator.clipboard.writeText(pretty(session.key)); message='Key 已复制，请妥善保存。'; }
      catch { message='请长按或选中 Key 复制。'; }
    },
    card:()=> $('cloudCard').toBlob(blob=>download('GuGod-私密身份卡.png',blob)),
    rename:()=>{
      const nick = $('cloudNick').value.trim();
      if (!nick) throw error(400,'请输入昵称。');
      changed({name:nick});
    },
    remote:()=>resolveConflict(false), local:()=>resolveConflict(true),
    backup:async()=>{ const [b] = await cache([session.id+'/backup']); if(b) backup(b.state,b.records); },
    export:()=>backup(session.state,loadRecs())
  };
  async function init() {
    const dialogEl = $('cloudDialog');
    $('cloudEntry').onclick = dialog;
    $('cloudClose').onclick = ()=>dialogEl.close();
    dialogEl.addEventListener('cancel',e=>{ if(locked)e.preventDefault(); });
    dialogEl.onclose = () => { conceal(); $('cloudInput').value=''; };
    dialogEl.onclick = e=>{
      const b = e.target.closest('[data-cloud]');
      if (b) task(actions[b.dataset.cloud]);
    };
    window.addEventListener('online',()=>{ if (ready && !locked) sync(); });
    document.addEventListener('visibilitychange',()=>{
      if (!ready || locked || !session) return;
      if (document.hidden && session.dirty) sync();
      else if (!document.hidden && START.open) sync();
    });
    const qr = location.hash.match(/^#save=([A-Za-z0-9-]{28,48})$/)?.[1];
    if (qr) history.replaceState(null,'',location.pathname+location.search);
    $('start').inert = true;
    try {
      const [s] = await cache([current]);
      generation = s?.generation ?? null;
      if (s) {
        const records = await hydrate(s);
        apply(s,records);
        if (!s.key) note('已退出 Key。训练进度只保存在此设备。');
        else if (s.rotating) note('请继续更换 Key',true);
        else if (s.conflict) note('进度冲突，请选择存档',true);
        else await task(sync);
      }
    } catch(e) { note(explanation(e),true); }
    if (!session) {
      const game = localJSON(guestRound,null);
      if (game) {
        try { checkGame(game); G.game = game; G.resuming = true; renderAll(); showStart(); } catch { G.game=null; G.resuming=false; }
      }
    }
    $('start').inert = false;
    ready = true;
    draw();
    if (qr) {
      if (!isLinked()) { $('cloudInput').value=qr; dialog(); }
      else if (normalize(qr) !== session.key) { dialog(); note('请先退出当前存档，再扫描另一个 Key。',true); }
    }
  }
  return { init, changed, isActive, isLinked, sync, draw, archive:a=>{
    session.state.archive = [a,...session.state.archive].slice(0,50);
  }};
})();
