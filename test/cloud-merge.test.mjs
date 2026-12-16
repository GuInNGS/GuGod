import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

// Execute the exact browser merge code without accessing a profile or making requests.
const src = readFileSync(new URL('../cloud-save.js',import.meta.url),'utf8');
const merge = runInNewContext(src+'\nSaveMerge',{location:{origin:''}});
const round = (id,day,marked=false)=>({
  cloudId:id,ts:new Date(Date.UTC(2026,11,day)).toISOString(),rid:'sz300082|2017-05-05',marked,trades:[]
});
const a = round('a',1), b = round('b',2), c = round('c',3);
const state = (rows,equity=100000,game=null)=>({
  name:'训练者',account:{equity},game,history:merge.manifest(rows),mode:{style:'any'},bots:[],archive:[]
});
const local = (rows,pending=[],equity,game)=>({
  id:'same',revision:1,pending,base:state([a]),state:state(rows,equity,game)
});
const remote = (rows,equity,game)=>({id:'same',revision:2,state:state(rows,equity,game)});
const ids = plan=>Array.from(plan.state.history,r=>r.id);
const holding = {phase:'close',shares:1200,lots:[{shares:1200,idx:36}],idx:36};

test('退出后多局续练，合并沿用离线资金、持仓和 T+1 批次，只上传新增对局',()=>{
  const l=local([c,b,a],['b','c'],118000,holding), r=remote([a]);
  r.revision=l.revision;
  const out=merge.plan(l,r,[c,b,a],[a]);
  assert.equal(out.conflict,false);
  assert.deepEqual(ids(out),['c','b','a']);
  assert.deepEqual(Array.from(out.pending),['c','b']);
  assert.equal(out.state.account.equity,118000);
  assert.deepEqual(out.state.game,holding);
});

test('同一题多次训练独立计数，已上传的局在重试时不重复',()=>{
  const l=local([b,a],['b'],99000), r=remote([b,a],99000);
  const out=merge.plan(l,r,[b,a],[b,a]);
  assert.equal(out.conflict,false);
  assert.deepEqual(ids(out),['b','a']);
  assert.equal(out.pending.length,0);
});

test('云端只更新昵称和标星，离线只改变持仓，无需用户选择',()=>{
  const l=local([a],[],100000,holding), marked={...a,marked:true}, r=remote([marked]);
  r.state.name='新昵称';
  const out=merge.plan(l,r,[a],[marked]);
  assert.equal(out.conflict,false);
  assert.deepEqual(out.state.game,holding);
  assert.equal(out.state.history[0].marked,true);
  assert.equal(out.state.name,'新昵称');
});

test('本机只改设置和标星，重连自动沿用云端新进度并保留本机改动',()=>{
  const marked={...a,marked:true}, l=local([marked]), r=remote([c,a],123000,holding);
  l.state.mode={style:'swing'};
  const out=merge.plan(l,r,[marked],[c,a]);
  assert.equal(out.conflict,false);
  assert.deepEqual(ids(out),['c','a']);
  assert.equal(out.state.history[1].marked,true);
  assert.equal(out.state.mode.style,'swing');
  assert.equal(out.state.account.equity,123000);
  assert.deepEqual(out.state.game,holding);
});

test('两端都推进时先提示，无论选哪边都保留双方复盘，资金和未完成局成套保留',()=>{
  const l=local([b,a],['b'],110000,holding), r=remote([c,a],95000);
  assert.equal(merge.plan(l,r,[b,a],[c,a]).conflict,true);
  for (const choice of ['local','remote']) {
    const out=merge.plan(l,r,[b,a],[c,a],choice);
    assert.deepEqual(ids(out),['c','b','a']);
    assert.deepEqual(Array.from(out.pending),['b']);
    assert.equal(out.state.account.equity,choice==='local'?110000:95000);
    assert.equal(out.state.game,choice==='local'?holding:null);
    assert.equal(out.conflict,false);
  }
  assert.equal(l.state.history.length,2);
  assert.equal(r.state.history.length,2);
});

test('相同资金下开盘和收盘持仓不同也要选择',()=>{
  const l=local([a],[],100000,holding), r=remote([a],100000,{...holding,phase:'open'});
  assert.equal(merge.plan(l,r,[a],[a]).conflict,true);
});

test('离线清空不影响云端新增，远端已删历史也不会从离线旧档复活',()=>{
  const cleared=merge.plan(local([]),remote([c,a]),[],[c,a]);
  assert.deepEqual(ids(cleared),['c']);
  const remoteCleared=merge.plan(local([b,a],['b']),remote([]),[b,a],[]);
  assert.deepEqual(ids(remoteCleared),['b']);
});

test('不同账户禁止合并，即使手动指定进度也无法跨 Key 合并',()=>{
  const r={...remote([a]),id:'other'};
  assert.throws(()=>merge.plan(local([b,a],['b']),r,[b,a],[a],'local'),/编号不一致/);
});

test('旧版本机档按时间和题目匹配，跳过已导入、重复和无效记录',()=>{
  const old=[{...a,cloudId:undefined},{...b,cloudId:undefined},b,{...b,ts:c.ts},null,{ts:c.ts}];
  const extra=merge.localExtras(old,[a]);
  assert.deepEqual(extra.map(r=>r.ts),[b.ts,c.ts]);
  assert.equal(merge.localExtras(old,[a,b,c]).length,0);
});
