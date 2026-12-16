/* GuGod 云端存档。浏览器本机档始终独立，只有主动连接才同步。 */
const Cloud = (() => {
  const endpoint = location.origin === 'http://127.0.0.1:8931' ? 'http://127.0.0.1:8787'
    : location.origin === 'https://guinngs.github.io' ? 'https://gugod-saves.guinngs.workers.dev' : '';
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const uuid = () => crypto.randomUUID();
  const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(28)), x => alphabet[x & 31]).join('');
  const pretty = key => 'GUGOD-' + key.match(/.{4}/g).join('-');
  const normalize = value => value.toUpperCase().replace(/[\s-]/g,'').replace(/^GUGOD(?=.{28}$)/,'');
  const current = 'gugod_cloud_session';
  const guestRound = 'gugod_guest_round';
  let db, session, queue = Promise.resolve(), timer, retry, running, locked = false, ready = false;
  let message = '', status = '', warning = false, known = new Set(), draftSerial = 0;
  const isActive = () => !!session;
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
  async function cache(read, writes = [], deletes = []) {
    const conn = await database();
    return new Promise((resolve,reject)=>{
      const tx = conn.transaction('saves',writes.length || deletes.length ? 'readwrite' : 'readonly');
      const table = tx.objectStore('saves');
      const gets = read.map(key=>table.get(key));
      for (const k of deletes) table.delete(k);
      for (const [k,v] of writes) table.put(v,k);
      tx.oncomplete = () => resolve(gets.map(req=>req.result));
      tx.onabort = () => reject(error(507,'本机缓存空间不足，暂未保存，请保留此页面。'));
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
  function changed({clearHistory = false} = {}) {
    if (!ready) return;
    if (!session) {
      try {
        if (G.game && !G.game.done) localStorage.setItem(guestRound,JSON.stringify(gameState()));
        else localStorage.removeItem(guestRound);
      } catch { STORAGE_FAIL = true; }
      return;
    }
    const s = session;
    // Publish the new balance, empty archive and history in one revision.
    s.state = snapshot(s.state.name,clearHistory ? [] : s.state.archive);
    const additions = loadRecs().filter(r=>!known.has(r.cloudId)).map(r=>[r.cloudId,r]);
    const present = new Set(s.state.history.map(m=>m.id));
    s.pending = [...s.pending.filter(id=>present.has(id)),...additions.map(([id])=>id)];
    const removed = [...known].filter(id=>!present.has(id)).map(id=>recordKey(s,id));
    known = present;
    s.dirty = true;
    s.operation = uuid();
    draftSerial++;
    persist(s,additions,[],removed).catch(e=>note(explanation(e),true));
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
      if (session === s) { s.conflict = true; s.other = describe(fresh.state); await persist(s); }
      return;
    }
    await persist(fresh);
    apply(fresh,records);
  }
  async function sync() {
    if (!session || running || session.conflict || session.rotating) return running;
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
          try { s.other = describe((await api(s.key,'load')).state); } catch {}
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
    const key = randomKey();
    const reply = await api(key,'create',{operation:uuid()});
    const state = snapshot($('cloudName').value.trim() || '训练者',localJSON(ACC_ARCH_KEY,[]));
    const s = {...reply,state,key,operation:uuid(),pending:state.history.map(m=>m.id),dirty:true};
    await persist(s,loadRecs().map(r=>[r.cloudId,r]));
    session = s;
    known = new Set(s.pending);
    $('cloudNick').value = state.name;
    reveal();
    await sync();
  }
  async function login() {
    const key = normalize($('cloudInput').value);
    if (!/^[A-HJ-NP-Z2-9]{28}$/.test(key)) throw error(400,'请输入完整的存档 Key，可直接粘贴带横线的格式。');
    const reply = await api(key,'load');
    const s = {...reply,key,dirty:false,pending:[]};
    const records = await hydrate(s);
    await persist(s);
    apply(s, records);
    $('cloudInput').value = '';
    note('已同步');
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
  async function resolveConflict(local) {
    const s = session;
    const remote = await api(s.key,'load');
    const fresh = {...remote,key:s.key,pending:[],dirty:false};
    const remoteRecords = await hydrate(fresh);
    // Each fork retains its own account balance. Only distinct completed rounds are merged.
    const loser = local ? fresh : s;
    const saved = {state:loser.state,records:local ? remoteRecords : loadRecs()};
    const merged = local ? {...s,revision:remote.revision,conflict:false} : fresh;
    const records = local ? [...loadRecs()] : remoteRecords;
    const remoteIds = new Set(remoteRecords.map(r=>r.cloudId));
    const ids = new Set(records.map(r=>r.cloudId));
    const extra = local ? remoteRecords.filter(r=>!ids.has(r.cloudId)) :
      loadRecs().filter(r=>s.pending.includes(r.cloudId) && !ids.has(r.cloudId));
    records.push(...extra);
    records.sort((a,b)=>Date.parse(b.ts)-Date.parse(a.ts));
    merged.state = {...merged.state,history:records.map(r=>({id:r.cloudId,marked:!!r.marked}))};
    // A round present in the chosen local copy may have been deleted remotely.
    // Stage it again before publishing a manifest that references it.
    merged.pending = records.map(r=>r.cloudId).filter(id=>!remoteIds.has(id));
    merged.dirty = local || extra.length > 0;
    merged.operation = uuid();
    merged.backup = true;
    await persist(merged,[],[[s.id+'/backup',saved]]);
    apply(merged,records);
    if (merged.dirty) await sync(); else note('已同步');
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
  async function disconnect() {
    const s = session;
    if (!confirm((s.dirty || s.conflict || s.rotating ? '还有未同步进度，请先导出备份。' : '') +
      '退出后回到原本机档。再次连接需要 Key，确定已妥善保存？')) return;
    clearTimeout(timer);
    clearTimeout(retry);
    await queue.catch(()=>{});
    await cache([],[],[current,s.id+'/backup',...s.state.history.map(m=>recordKey(s,m.id))]);
    session = null;
    location.reload();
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
    $('cloudEntryText').textContent = !s ? '云存档' : warning ? '同步提醒' : s.dirty ? '待同步' : '我的存档';
    $('cloudEntry').dataset.status = warning ? 'warning' : s ? 'online' : '';
    $('configure').dataset.sync = !s ? '' : warning ? 'warning' : s.dirty ? 'pending' : 'ok';
    $('configure').title = s ? '开局设置 · ' + status : '开局设置';
    $('cloudGuest').hidden = !!s;
    $('cloudLinked').hidden = !s;
    $('cloudMsg').textContent = message || status;
    $('cloudMsg').classList.toggle('problem',warning);
    $('cloudClose').disabled = locked;
    for (const b of $('cloudDialog').querySelectorAll('[data-cloud]')) b.disabled = busy;
    $('cloudSummary').textContent = s ? s.state.name + ' · ' + s.state.history.length + ' 局' :
      '创建时同步当前账户、' + loadRecs().length + ' 局复盘、设置和未完成对局，保留独立本机档。';
    if (!s) return;
    $('cloudStamp').textContent = '上次同步  ' + (s.revision ? new Date(s.changed).toLocaleString('zh-CN',{hour12:false}) : '待完成');
    $('cloudConflict').hidden = !s.conflict;
    if (s.conflict) {
      $('cloudCompare').textContent = '本机  ' + describe(s.state) + '\n云端  ' + (s.other || '待重新读取');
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
    if (session) $('cloudNick').value = session.state.name;
    $('cloudDialog').showModal();
    draw();
  }
  const actions = {
    create, login, rotate, disconnect, sync,
    toggle:()=> $('cloudSecret').hidden ? reveal() : conceal(),
    copy:async()=>{
      try { await navigator.clipboard.writeText(pretty(session.key)); message='Key 已复制，请妥善保存。'; }
      catch { message='请长按或选中 Key 复制。'; }
    },
    card:()=> $('cloudCard').toBlob(blob=>download('GuGod-私密身份卡.png',blob)),
    rename:()=>{
      const nick = $('cloudNick').value.trim();
      if (!nick) throw error(400,'请输入昵称。');
      session.state.name = nick;
      changed();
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
      if (s) {
        const records = await hydrate(s);
        apply(s,records);
        if (s.rotating) note('请继续更换 Key',true);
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
      if (!session) { $('cloudInput').value=qr; dialog(); }
      else if (normalize(qr) !== session.key) { dialog(); note('请先退出当前存档，再扫描另一个 Key。',true); }
    }
  }
  return { init, changed, isActive, sync, draw, archive:a=>{
    session.state.archive = [a,...session.state.archive].slice(0,50);
  }};
})();
