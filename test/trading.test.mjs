import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const engine = vm.createContext({});
vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], engine);
const { createGame, gameAct, revealDay, canBuy, canSell, canBail, sellAt, gameSettle,
  extendStage, buildRecord, comparisonLines, positionAction, tradeEntries, takeAction, orderOptions } = engine;

function resetFixture(cloud = false) {
  const storage = new Map([
    ['kline_account_v1', JSON.stringify({equity:123456,start:100000,rounds:2})],
    ['kline_practice_records_v1', JSON.stringify([{rid:'a',marked:true},{rid:'b'}])],
    ['kline_account_archive_v1', JSON.stringify([{equity:90000}])],
  ]);
  const writes = [];
  const ctx = vm.createContext({
    localStorage: {
      getItem:k=>storage.get(k) ?? null, setItem:(k,v)=>storage.set(k,v), removeItem:k=>storage.delete(k),
    },
    Cloud: {
      isActive:()=>cloud,
      archive:a=>writes.push(['archive',a.equity]),
      changed:({clearHistory})=>writes.push(['sync',clearHistory,ctx.loadAcc().equity,ctx.loadRecs().length]),
    },
  });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],ctx);
  vm.runInContext('G.game = {cash:123}; G.lastRec = loadRecs()[0]; REP.rec = G.lastRec',ctx);
  return {storage,ctx,writes};
}

test('默认重置只归档权益，完整保留可导出的复盘和重点标记',()=>{
  const {ctx,storage} = resetFixture();
  const original = JSON.stringify(ctx.loadRecs());
  ctx.resetProgress();
  assert.equal(ctx.loadAcc().equity,100000);
  assert.equal(ctx.loadAcc().rounds,0);
  assert.equal(JSON.stringify(ctx.loadRecs()),original);
  assert.equal(storage.get('kline_practice_records_v1'),original);
  assert.deepEqual(JSON.parse(storage.get('kline_account_archive_v1')).map(a=>a.equity),[123456,90000]);
});

test('选择同时清空时重置内存、账户归档和 JSON 数据，后续只导出新局',()=>{
  const {ctx,storage} = resetFixture();
  ctx.resetProgress(true);
  assert.equal(vm.runInContext('G.game === null && G.lastRec === null && REP.rec === null',ctx),true);
  assert.equal(storage.get('kline_practice_records_v1'),'[]');
  assert.equal(storage.has('kline_account_archive_v1'),false);
  assert.equal(JSON.parse(storage.get('kline_account_v1')).rounds,0);
  ctx.saveRecs([{rid:'c'},...ctx.loadRecs()]);
  assert.deepEqual(JSON.parse(storage.get('kline_practice_records_v1')),[{rid:'c'}]);
});

test('云档按选择一次提交重置后的余额及复盘范围，独立本机账户不变',()=>{
  for (const clear of [true,false]) {
    const {ctx,storage,writes} = resetFixture(true);
    const original = new Map(storage);
    ctx.resetProgress(clear);
    assert.deepEqual(storage,original);
    assert.deepEqual(writes,clear ? [['sync',true,100000,0]] : [['archive',123456],['sync',false,100000,2]]);
  }
});

function game(length = 6, cash = 100000) {
  const b = Array.from({ length: 10 }, (_, i) => [
    `2026-03-${String(i + 1).padStart(2, '0')}`, 10 + i, 10.5 + i,
  ]);
  return createGame({
    P: 1, L: length, c: 'test', b,
    is: b.map((_, i) => 3010 + i * 10),
    iK: b.map((_, i) => [3000 + i * 10]),
  }, cash);
}

test('推进到次日只展示开盘行情，玩家当场决定是否买入', () => {
  const g = game();
  assert.ok(takeAction(g, 'b'));
  assert.ok(takeAction(g, 'b'));
  assert.equal(g.phase, 'open');
  assert.equal(g.idx, g.P + 1);
  assert.equal(g.shares, 0);
  assert.equal(g.cash, g.base);
  assert.equal('order' in g, false);
  const quote = orderOptions(g).a;
  g.judgment = {view:'看涨',tags:[],text:'看到开盘价后入场'};
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.shares, quote.shares);
  assert.equal(g.lots[0].bPrice, 12);
  assert.equal(g.lots[0].bPhase, 'open');
  assert.equal(g.lots[0].bIdx, g.P + 1);
  assert.equal(g.judgments[0].phase, 'open');
  assert.equal(g.judgments[0].idx, g.P + 1);
  assert.equal(g.phase, 'close');
});

test('开盘仅参考当前价格报价，不能绕过推进直接按其他交易日价格交易', () => {
  const g = game();
  const before = JSON.stringify(orderOptions(g));
  g.R.b[g.idx][2] = 999;
  g.R.b[g.idx+1][1] = 888;
  assert.equal(JSON.stringify(orderOptions(g)), before);
  assert.equal(engine.buyAt(g, g.idx+1), false);
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.lots[0].bPrice, 11);
  assert.equal(sellAt(g, g.idx+1), false);
  assert.ok(takeAction(g, 'b'));
  assert.equal(sellAt(g, g.idx, g.R.b[g.idx][2]), false);
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.trades[0].sPrice, 888);
});

test('开盘买半仓后收盘不可卖，下一日开盘须主动点卖出才成交', () => {
  const g = game();
  assert.ok(takeAction(g, 'position'));
  const bought = g.shares;
  assert.equal(g.position, 'half');
  assert.equal(takeAction(g, 'a'), false);
  assert.equal(orderOptions(g).a.reason, '今日可卖 0 股');
  assert.equal(g.idx, g.P);
  assert.ok(takeAction(g, 'b'));
  assert.equal(g.phase, 'open');
  assert.equal(g.trades.length, 0);
  assert.equal(g.shares, bought);
  assert.equal(orderOptions(g).a.shares, bought);
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.trades[0].hold, 1);
  assert.equal(g.trades[0].sPrice, g.R.b[g.P+1][1]);
  assert.equal(g.trades[0].sPhase, 'open');
  assert.equal(g.shares, 0);
});

test('收盘报价独立于明日开盘价，次日按实际开盘价重算可买股数', () => {
  const g = game(6, 2300);
  assert.ok(takeAction(g, 'b'));
  const before = JSON.stringify(orderOptions(g));
  g.R.b[g.P + 1][1] = 15;
  assert.equal(JSON.stringify(orderOptions(g)), before);
  assert.ok(takeAction(g, 'b'));
  assert.equal(g.cash, 2300);
  assert.match(orderOptions(g).position.reason, /不足一手/);
  assert.equal(takeAction(g, 'position'), false);
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.shares, 100);
});

test('倒数第二日收盘可买，末日开盘仍可卖出旧仓并续期', () => {
  const g = game(2);
  assert.ok(takeAction(g, 'b'));
  assert.ok(takeAction(g, 'position'));
  assert.ok(takeAction(g, 'b'));
  assert.equal(takeAction(g, 'position'), false);
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.shares, 0);
  assert.equal(takeAction(g, 'b'), false);
  assert.ok(extendStage(g));
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.lots[0].bIdx,g.P+1);
  assert.equal(g.lots[0].bPhase,'close');
  assert.equal(g.lots[0].bPrice,g.R.b[g.P+1][2]);
  assert.equal(sellableOn(g),0);
});

for (const kind of ['buyHalf', 'buy']) {
  test(`${kind} 收盘成交后不重复交易，次日开盘立即可卖`, () => {
    const g = game();
    revealDay(g);
    assert.ok(gameAct(g, kind));
    assert.equal(g.phase, 'close');
    assert.equal(g.idx, g.P);
    assert.equal(canBuy(g), false);
    assert.equal(canSell(g), false);
    assert.equal(positionAction(g), null);
    const before = JSON.stringify(g);
    for (const action of ['sell', 'sellHalf', 'buy', 'buyHalf']) {
      assert.equal(gameAct(g, action), false);
    }
    assert.equal(canBail(g), false);
    assert.equal(gameSettle(g, true), null);
    assert.equal(JSON.stringify(g), before);
    assert.ok(gameAct(g, 'hold'));
    assert.ok(canSell(g));
    assert.ok(gameAct(g, 'sell'));
    assert.equal(g.trades[0].hold, 1);
    assert.equal(g.trades[0].sPrice, g.R.b[g.P + 1][1]);
    assert.equal(g.shares, 0);
  });

  test(`${kind} 当天收盘不能借跑路强平，次日开盘可退出`, () => {
    const g = game();
    assert.ok(gameAct(g, kind));
    const before = JSON.stringify(g);
    assert.equal(canBail(g), false);
    assert.equal(sellAt(g, g.idx, g.R.b[g.idx][2]), false);
    assert.equal(gameSettle(g, true), null);
    assert.equal(gameSettle(g), null);
    assert.equal(buildRecord(g), null);
    assert.equal(JSON.stringify(g), before);
    assert.ok(gameAct(g, 'hold'));
    assert.ok(canBail(g));
    const result = gameSettle(g, true);
    assert.equal(g.trades[0].hold, 1);
    assert.equal(g.trades[0].sPrice, 12);
    assert.equal(g.exit.phase, 'open');
    assert.equal(g.L, 2);
    assert.equal(g.eq.at(-1), g.cash);
    assert.equal(gameSettle(g, true), result);
    assert.equal(g.trades.length, 1);
  });
}

test('半仓加满后锁住当日新仓，跨日减半按 FIFO 分摊费用', () => {
  const g = game();
  gameAct(g, 'buyHalf');
  const initial = g.lots[0].shares;
  g.R.b[g.P + 1][1] = 10;
  gameAct(g, 'hold');
  gameAct(g, 'buy');
  const cost = g.buyCost;
  assert.equal(g.lots.length, 2);
  assert.ok(takeAction(g, 'b')); // 跳过本次加仓目的，揭晓收盘
  assert.equal(orderOptions(g).a.shares, initial);
  assert.equal(gameSettle(g, true), null);
  assert.ok(gameAct(g, 'hold'));
  assert.equal(orderOptions(g).a.shares, g.shares);
  assert.equal(positionAction(g), 'sellHalf');
  assert.ok(gameAct(g, 'sellHalf'));
  assert.equal(g.position, 'half');
  assert.equal(g.trades[0].entries[0].shares, initial);
  assert.ok(takeAction(g, 'b'));
  assert.equal(positionAction(g), 'buy');
  assert.equal(canBail(g), false);
  assert.equal(sellableOn(g), g.shares);
  assert.ok(gameAct(g, 'sell'));
  assert.ok(Math.abs(g.trades[0].cost + g.trades[1].cost - cost) < 1e-8);
  assert.ok(Math.abs(g.cash - (g.base - cost + g.trades[0].net + g.trades[1].net)) < 1e-8);
  for (const t of g.trades) {
    for (const entry of tradeEntries(t)) assert.ok(entry.bIdx < t.sIdx);
  }
});

test('未续期的阶段末禁买，续期后可按本日收盘价交易，最终按旧仓结算', () => {
  const g = game(2);
  revealDay(g);
  assert.equal(canBuy(g), true);
  assert.equal(extendStage(g), false);
  gameAct(g, 'wait');
  assert.equal(canBuy(g), false);
  revealDay(g);
  assert.ok(extendStage(g));
  assert.equal(g.phase,'close');
  assert.equal(g.idx,g.P+1);
  assert.ok(gameAct(g, 'buy'));
  while (g.idx < g.lastIdx) {
    assert.ok(gameAct(g, 'hold'));
    assert.ok(revealDay(g));
  }
  assert.ok(gameSettle(g));
  assert.equal(g.shares, 0);
  assert.equal(g.trades[0].sPrice, g.R.b[g.lastIdx][2]);
  assert.equal(g.eq.length, g.L);
  assert.equal(buildRecord(g).len, g.L);
});

test('开盘退出以实际开盘价比较，复盘曲线兼容旧局', () => {
  const g = game();
  gameAct(g, 'buyHalf');
  gameAct(g, 'hold');
  g.R.b[g.idx][2] = 999;
  g.R.is[g.idx] = 99999;
  const result = gameSettle(g, true);
  assert.equal(result.bh, 12 / 11 - 1);
  assert.equal(result.bench, 3020 / 3010 - 1);
  assert.equal(g.trades[0].bench, result.bench);
  assert.equal(g.trades[0].bh, result.bh);
  const rec = buildRecord(g);
  const lines = comparisonLines(g, rec, g.L);
  assert.equal(lines.bh.at(-1), (1 + result.bh) * 100);
  assert.equal(lines.bench.at(-1), (1 + result.bench) * 100);
  delete rec.benchStart;
  assert.equal(comparisonLines(g, rec, g.L).bh[0], 100);
  const fresh = game();
  assert.equal(gameSettle(fresh, true).bh, 0);
  assert.equal(fresh.result.bench, 0);
});

test('收盘余额不足不推进，买一手后次日只能整手卖出', () => {
  const g = game(5, 2000);
  revealDay(g);
  const before = JSON.stringify(g);
  assert.equal(gameAct(g, 'buyHalf'), false);
  assert.equal(JSON.stringify(g), before);
  assert.ok(gameAct(g, 'buy'));
  assert.equal(g.shares, 100);
  assert.ok(takeAction(g, 'b'));
  assert.equal(orderOptions(g).a.shares, 100);
  assert.equal(positionAction(g), null);
  assert.equal(takeAction(g, 'position'), false);
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.shares, 0);
});

test('未上市区间是有效的空响应，接口异常才需要重试', () => {
  const empty = { data: { sh688981: { day: [] } }, code: 0 };
  assert.deepEqual(engine.klineRows(empty), []);
  assert.equal(engine.klineRows({ ...empty, code: 1 }), null);
  assert.equal(engine.klineRows({ data: {} }), null);
  assert.equal(engine.klineRows(null), null);
});

test('备用行情脚本兼容变量赋值和回调，成功即清理', async () => {
  const data = { code: 0, data: { sh600000: { qfqday: [['2020-01-02', 10]] } } };
  for (const format of ['assign', 'callback']) {
    const window = {
      addEventListener(name,fn) { this[name]=fn; },
      removeEventListener(name) { delete this[name]; },
    };
    let requests = 0, removed = 0;
    const inner = {
      createElement: () => ({}),
      head: {
        appendChild(script) {
          requests++;
          const key = new URL(script.src).searchParams.get('_var');
          if (format === 'assign') child[key] = data;
          else child[key](data);
          script.onload?.();
        },
      },
    };
    const child = {};
    const document = {
      createElement(tag) {
        assert.equal(tag,'iframe');
        return { contentWindow:child, setAttribute(k,v){this[k]=v;}, remove(){removed++;} };
      },
      body: { appendChild(frame) {
        assert.equal(frame.sandbox,'allow-scripts');
        const parent = { postMessage: data => window.message({source:child,data}) };
        vm.runInNewContext(frame.srcdoc.slice(8,-9),{window:child,parent,document:inner});
      }},
    };
    const ctx = vm.createContext({ setTimeout, clearTimeout });
    vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], ctx);
    Object.assign(ctx, { window, document });
    const rows = await ctx.jsonpKline('sh600000', '2020-01-01', '2020-01-03', 100);
    assert.deepEqual(rows, data.data.sh600000.qfqday);
    assert.equal(requests, 1);
    assert.equal(removed, 1);
    assert.equal(window.message, undefined);
  }
});

test('重复日线不会制造额外的交易日', () => {
  const rows = [
    ['2026-03-03', 12, 13, 13, 12, 500],
    ['2026-03-02', 11, 12, 12, 11, 300],
    ['2026-03-03', 12, 12.5, 13, 12, 800],
  ];
  const bars = engine.rowsToBars(rows, 'sh600000');
  assert.equal(bars.length, 2);
  assert.equal(bars[0][0], '2026-03-02');
  assert.equal(bars[1][2], 12.5);
});

test('跨年份抽局不把未请求过的区间当作已缓存，也不沿用失败前的指数', async () => {
  const requests = [];
  engine.fetchKline = async (_, start) => {
    requests.push(start);
    if (start === '2025-01-01') return null;
    return [[start, 3000, 3010, 3020, 2990]];
  };
  for (const year of [2015, 2020, 2018, 2018, 2025]) {
    const start = year + '-01-01';
    const series = await engine.ensureIndex('上证指数', start, year + '-02-01');
    if (year === 2025) assert.equal(series, null);
    else assert.equal(series.mapD[start][0], 3000);
  }
  assert.deepEqual(requests, ['2015-01-01', '2020-01-01', '2018-01-01', '2025-01-01']);
});

test('难度只改变抽中权重，各档均可抽到涨跌两种行情', () => {
  const threshold = {};
  for (const level of ['rookie', 'regular', 'pro']) {
    const candidates = [.1, -.1].map(change => ({
      round: change, weight: engine.roundWeight({ level }, 0, change),
    }));
    assert.equal(engine.sampleRound(candidates, () => 0), .1);
    assert.equal(engine.sampleRound(candidates, () => .999), -.1);
    threshold[level] = candidates[0].weight / (candidates[0].weight + candidates[1].weight);
  }
  assert.equal(threshold.regular, .5);
  assert.ok(threshold.rookie > .5 && threshold.pro < .5);
  assert.equal(engine.sampleRound([]), null);
});

test('选股偏好分别识别平稳走势、连续上涨、交替波动和放量强势', () => {
  const market = {};
  function bars(price, volume = () => 100) {
    return Array.from({ length: 60 }, (_, i) => {
      market[i] = 3000;
      return [i, price(i), price(i), 0, 0, volume(i)];
    });
  }
  const steady = bars(() => 10);
  const trend = bars(i => 10 + i * .07);
  const swing = bars(i => 10 + Math.cos(Math.PI * i / 5));
  const leader = bars(i => i < 40 ? 10 : 10 + (i - 40) * .15, i => i < 55 ? 100 : 240);
  for (const [style, preferred, other] of [
    ['steady', steady, swing], ['trend', trend, steady],
    ['swing', swing, trend], ['leader', leader, trend],
  ]) {
    assert.ok(engine.styleScore(style, preferred, market) > engine.styleScore(style, other, market));
  }
  assert.equal(vm.runInContext('BLUE_POOL.length', engine), 48);
});

test('首阶段固定 30 日，保留原始日线并保存开局条件，续期不换股', () => {
  const mode = { level: 'pro', style: 'trend', screen: 'trend', leverage: 3 };
  const bars = Array.from({ length: 220 }, (_, i) => {
    const date = new Date(Date.UTC(2017, 9, i + 1)).toISOString().slice(0, 10);
    const price = 10 + Math.sin(i / 6);
    return [date, price, price, price + .1, price - .1, 100];
  });
  const market = { map: Object.fromEntries(bars.map(b => [b[0], 3000])) };
  const original = JSON.stringify(bars);
  const choices = engine.candidateRounds(bars, ['x', 'test'], market, mode, '2018-01-01', '2018-01-31');
  assert.ok(choices.length > 1);
  for (const {round} of choices) {
    assert.equal(round.L, 30);
    assert.ok(engine.matchesScreen('trend', round.b.slice(0, round.P)));
  }
  const round = choices[0].round;
  engine.attachIndex(round, market.map);
  const g = createGame(round);
  mode.level = 'rookie';
  g.idx = g.lastIdx;
  revealDay(g);
  assert.ok(extendStage(g));
  assert.equal(g.R, round);
  assert.ok(gameSettle(g, true));
  const rec = buildRecord(g);
  assert.equal(rec.mode.level, 'pro');
  assert.equal(rec.mode.style, 'trend');
  assert.equal(rec.mode.screen, 'trend');
  assert.equal(rec.mode.leverage, 3);
  assert.equal(rec.ver, vm.runInContext('RELEASES[0][0]', engine));
  assert.equal(JSON.stringify(bars), original);
});

test('旧复盘和无法识别的开局设置可安全读取', () => {
  assert.equal(engine.describeMode(null), '经典模式');
  const fallback = engine.validMode({ level: 'bad', style: 'toString', length: -1, theme: 'unknown' });
  assert.equal(fallback.level, 'rookie');
  assert.equal(fallback.style, 'any');
  assert.equal(fallback.leverage, 1);
  assert.equal(fallback.screen, 'any');
  assert.match(engine.describeMode({ level:'regular', style:'steady', theme:'grind2018' }), /阴跌年代/);
});

test('多批无数据则换股，不能放宽条件或改变难度', async () => {
  const ctx = vm.createContext({ setTimeout, clearTimeout });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], ctx);
  const symbols = new Set();
  ctx.fetchKline = async (symbol, start) => {
    if (symbol !== 'sh000001') {
      symbols.add(symbol);
      if (symbols.size <= 12) return [];
    }
    return Array.from({ length: 600 }, (_, i) => {
      const date = new Date(Date.parse(start) + 86400000 * i).toISOString().slice(0, 10);
      const price = 10 + Math.sin(i / 5);
      return [date, price, price, price + .1, price - .1, 1000];
    });
  };
  const mode = { level: 'pro', style: 'leader', screen:'macd', leverage:1 };
  const round = await ctx.buildRound(mode);
  assert.equal(symbols.size, 15);
  assert.equal(round.mode.level, 'pro');
  assert.equal(round.mode.screen, 'macd');
  assert.equal(round.L, 30);
  assert.ok(engine.matchesScreen('macd', round.b.slice(0,round.P)));
});

function financed(leverage, length = 6, level = 'pro') {
  const R = game(length).R;
  R.mode = {level, leverage};
  R.b.forEach(row => { row[1] = row[2] = 10; });
  return createGame(R);
}

test('三档难度都可按局选择杠杆，缺省及异常倍数使用自有资金', () => {
  for (const n of [0,1,1.5,101,Infinity,null]) assert.equal(financed(n).leverage,1);
  assert.equal(financed(10,6,'unknown').leverage,1);
  for (const level of ['rookie','regular','pro']) for (const n of [1,2,37,100]) {
    assert.equal(engine.validMode({level}).leverage,1);
    const g = financed(n,6,level);
    assert.equal(engine.describeMode(g.R.mode).includes(n + '×'), n > 1);
    assert.equal(g.leverage,n);
    assert.ok(gameAct(g,'buy'));
    assert.ok(g.cash >= 0);
    const a = engine.accountAt(g);
    assert.ok(Math.abs(a.equity - (g.base-a.holdings*.0003)) < 1e-7);
    assert.equal(a.loan, a.holdings - a.holdings / n);
    assert.equal(g.marginCall,false);
  }
});

test('按自然日和实际卖出份额分摊借款与利息，最终权益扣除全部费用', () => {
  const g = financed(3);
  g.R.b[g.P][0] = '2026-02-28';
  gameAct(g,'buyHalf');
  const first = g.lots[0].loan;
  gameAct(g,'hold');
  gameAct(g,'buy');
  const second = g.lots[1].loan;
  const total = g.shares*10;
  assert.ok(takeAction(g,'b'));
  gameAct(g,'hold');
  assert.ok(gameAct(g,'sellHalf'));
  const partial = g.trades[0];
  assert.ok(Math.abs(partial.interest-first*.06*4/365)<1e-7);
  assert.ok(Math.abs(engine.accountAt(g).loan-second)<1e-7);
  assert.ok(takeAction(g,'b'));
  gameAct(g,'hold');
  gameAct(g,'sell');
  assert.ok(gameSettle(g,true));
  const interest = (first * 4 + second * 2) * .06 / 365;
  assert.ok(Math.abs(g.interestPaid - interest)<1e-7);
  assert.ok(Math.abs(g.cash - (g.base-total*(.0003*2+.0005)-interest))<1e-6);
  assert.equal(engine.accountAt(g).loan,0);
  assert.equal(buildRecord(g).interest,g.interestPaid);
});

test('收盘触发强平锁定操作，次日即使反弹仍按开盘价平仓，不绕过 T+1', () => {
  const g = financed(100);
  g.R.b[g.P][2] = 9.9;
  assert.ok(takeAction(g,'a'));
  assert.equal(g.marginCall,true);
  assert.equal(g.trades.length,0);
  assert.equal(takeAction(g,'a'),false);
  assert.equal(gameSettle(g,true),null);
  assert.ok(takeAction(g,'b'));
  assert.equal(g.done,true);
  assert.equal(g.forced,true);
  assert.equal(g.trades.length,1);
  assert.equal(g.trades[0].hold,1);
  assert.equal(g.trades[0].sPrice,10);
  assert.equal(g.exit.phase,'open');
  assert.equal(buildRecord(g).forced,true);
  assert.ok(g.cash > 0);
});

test('隔夜跳空在开盘决策前强平，穿仓只扣到零，不读取当日收盘价', () => {
  const g = financed(20);
  g.R.b[g.P+1][1] = 9;
  g.R.b[g.P+1][2] = 100;
  assert.ok(takeAction(g,'a'));
  assert.equal(takeAction(g,'position'),false);
  assert.ok(takeAction(g,'b'));
  assert.equal(g.trades.length,1);
  assert.equal(g.done,true);
  assert.equal(g.shares,0);
  assert.equal(g.cash,0);
  assert.equal(g.result.ret,-1);
  assert.ok(g.shortfall > 0);
  assert.equal(g.eq.at(-1),0);
  assert.equal(g.result.bh,9/10-1);
  assert.equal('order' in g,false);
});

test('续期首日开盘检查强平，阶段末触发风险按收盘结算', () => {
  for (const late of [true,false]) {
    const g = financed(20,2);
    g.R.b[g.P+1][2] = late ? 10 : 9.6;
    g.R.b[g.P+2][1] = 9.6;
    gameAct(g,'buy');
    gameAct(g,'hold');
    revealDay(g);
    if (late) {
      assert.ok(extendStage(g));
      assert.equal(g.done,false);
      assert.equal(g.phase,'close');
      assert.ok(takeAction(g,'b'));
    }
    assert.equal(g.done,true);
    assert.equal(g.forced,true);
    assert.equal(g.trades[0].sPrice,9.6);
    assert.equal(g.trades[0].hold,late?2:1);
    assert.ok(g.cash>0 && g.cash<g.base);
  }
});

function series(fn) {
  return Array.from({length:60},(_,i)=>{
    const [p,v] = fn(i);
    return [String(i),p,p,p,p,v || 100];
  });
}
test('八种技术条件均可筛出样本，平盘不命中；随机不限信号', () => {
  const fixtures = {
    macd: i=>[i===59?11:10],
    breakout:i=>[i===59?11:10,i===59?150:100],
    oversold:i=>[i===59?9:10],
    trend:i=>[10+i*.05],
    pullback:i=>[10+i*.01,i===59?50:100],
    rsi:i=>[i===59?12:12-i*.01],
    boll:i=>[i===58?9:10],
    expansion:i=>[10+i*.01,100+i],
  };
  const flat = series(()=>[10]);
  assert.ok(engine.matchesScreen('any',flat));
  for (const [key,fn] of Object.entries(fixtures)) {
    assert.equal(engine.matchesScreen(key,flat),false,key);
    assert.equal(engine.matchesScreen(key,series(fn)),true,key);
  }
});

test('当日才出现的放量突破不能用于今天开局，数据不足30日不抽', () => {
  const bars = Array.from({length:91},(_,i)=>{
    const d = new Date(Date.UTC(2022,1,i+1)).toISOString().slice(0,10);
    const p = i < 60 ? 10 : 10.5+Math.sin((i-60)/5);
    return [d,p,p,p+.05,p-.05,i===60?200:100];
  });
  const index = {map:Object.fromEntries(bars.map(b=>[b[0],3000]))};
  const pick = bs=>engine.candidateRounds(bs,['x','test'],index,{screen:'breakout',style:'any',level:'regular'},bars[60][0],bars[62][0]);
  assert.equal(pick(bars.slice(0,90)).length,0);
  const choices = pick(bars);
  assert.equal(choices.length,1);
  assert.equal(choices[0].round.b[60][0],bars[61][0]);
});

test('五种陪练开盘均不接触未揭晓收盘，合并同日同向信号，支持关闭', () => {
  const b = series(()=>[10]);
  b.push(['60',10,11,11,10,200],['61',11,8,11,8,300]);
  const g = createGame({P:60,L:2,c:'test',b,sh:b.map(()=>3000),is:b.map(()=>3000)});
  assert.equal(engine.getSignals(g).some(r=>r.day===60),false);
  revealDay(g);
  const rows = engine.getSignals(g);
  assert.equal(rows.length,1);
  assert.equal(rows[0].day,60);
  assert.deepEqual(Array.from(rows[0].buy,x=>x[0]),['trend','break']);
  assert.equal(engine.getSignals(g,['break'])[0].buy.length,1);
  assert.equal(engine.getSignals(g,[]).length,0);
  assert.ok(gameAct(g,'wait'));
  assert.ok(engine.getSignals(g).every(r=>r.day<=60));
  revealDay(g);
  assert.equal(engine.getSignals(g).at(-1).sell.length,2);
});

test('旧偏好中的高杠杆不会自动开启，历史局仍显示原倍数', () => {
  const old = {level:'pro', style:'trend', screen:'macd', leverage:100};
  const ctx = vm.createContext({ localStorage: { getItem: () => JSON.stringify(old) } });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], ctx);
  assert.equal(ctx.readMode().leverage, 1);
  assert.equal(ctx.readMode().style, 'trend');
  assert.equal(ctx.readMode().screen, 'macd');
  assert.match(ctx.describeMode(old), /100×/);
});

test('理由只记在决策时点，收盘成交、次日持有和提前结算各自独立', () => {
  const g = game();
  g.judgment = {view:'观望',tags:['装死再看'],text:''};
  takeAction(g, 'b');
  assert.equal(g.judgment, null);
  const draft = {view:'看涨',tags:['MACD 看好','量能逐步放大'],text:'等回踩'};
  g.judgment = draft;
  assert.ok(takeAction(g,'position'));
  assert.equal(g.judgments.length,2);
  assert.equal(g.judgment,null);
  assert.equal(g.lots[0].bIdx, g.P);
  assert.equal(takeAction(g,'a'),false);
  assert.equal(g.judgments.length,2);
  takeAction(g,'b');
  g.judgment = {view:'',tags:['我在赌'],text:''};
  takeAction(g,'b');
  takeAction(g,'b');
  g.judgment = {view:'看空',tags:[],text:'<自定义>'};
  assert.ok(gameSettle(g,true));
  const rec = JSON.parse(JSON.stringify(buildRecord(g)));
  assert.deepEqual(rec.judgments.map(j=>[j.idx-g.P,j.phase,j.action]), [
    [0,'open','观望'], [0,'close','半仓买入'], [1,'open','持有'], [2,'open','提前结算'],
  ]);
  assert.deepEqual(rec.judgments[1],{...draft,idx:g.P,phase:'close',action:'半仓买入',atClose:true});
  assert.equal(rec.judgments[3].text, '<自定义>');
});

test('判断不影响成交和收益，跳过、续期与新局均不继承上一时点的理由', () => {
  const marked = game(2), plain = game(2);
  for (const g of [marked, plain]) {
    if (g === marked) g.judgment = {view:'看涨', tags:[], text:''};
    for (const side of ['a','b','b']) assert.ok(takeAction(g,side));
    assert.ok(extendStage(g));
    assert.equal(g.judgment,null);
    assert.ok(gameSettle(g,true));
  }
  assert.deepEqual(marked.trades,plain.trades);
  assert.deepEqual(marked.result,plain.result);
  assert.equal(buildRecord(marked).judgments.length,1);
  assert.equal(buildRecord(plain).judgments.length,0);
  assert.equal(game().judgments.length,0);
});

test('买不起时保留草稿，次日强平也不会改变前日的判断', () => {
  const g = game(6,1000);
  revealDay(g);
  g.judgment = {view:'看涨',tags:[],text:''};
  assert.equal(takeAction(g,'a'),false);
  assert.equal(g.judgment.view,'看涨');
  takeAction(g,'b');
  assert.equal(g.shares,0);
  assert.equal(g.judgments[0].action,'观望');
  const h = financed(10,6,'rookie');
  gameAct(h,'buy');
  h.R.b[h.idx+1][1] = 9;
  h.judgment = {view:'看空',tags:[],text:''};
  assert.equal(takeAction(h,'a'),false);
  takeAction(h,'b');
  assert.ok(h.forced);
  assert.equal(buildRecord(h).judgments[0].action, '持有');
  assert.equal(h.judgments[0].idx,h.P);
});

const { buildReplay, replayView, replayJump, replayActions } = engine;
const { reportChartView, tradePins, pinBadges } = engine;

// 预热 60 日，首局 30 日，行情还可以向后延续。只用虚构量价和订单。
function trainingGame(available = 347) {
  const b = [];
  for (let t = Date.UTC(2017,1,10); b.length < 60+available; t += 864e5) {
    const dt = new Date(t), date = dt.toISOString().slice(0,10);
    if ([0,6].includes(dt.getUTCDay()) || ['2017-05-29','2017-05-30'].includes(date)) continue;
    b.push([date,10,10.2,10.6,9.8,100]);
  }
  return createGame({ c:'test', P:60, L:30, b, is:b.map(()=>3000) });
}

function reportGame(days = 90, available = 347) {
  const g = trainingGame(available);
  for (let day=1; day<=days; day++) {
    const action = [1,29,59,67].includes(day) ? 'buy' : [4,31,61,90].includes(day) ? 'sell' : 'wait';
    assert.ok(gameAct(g,action));
    if (day < days) {
      if (day%30 === 0) assert.ok(extendStage(g));
      assert.ok(engine.nextOpen(g));
    }
  }
  assert.ok(gameSettle(g,days < g.L));
  return g;
}

test('第 30 日开盘续期不揭晓收盘，开盘加仓后收盘只可卖出昨日持仓',()=>{
  const g = trainingGame(), i = g.lastIdx;
  g.idx = i-1;
  assert.ok(gameAct(g,'buyHalf'));
  const old = g.shares;
  assert.ok(engine.nextOpen(g));
  g.R.b[i][1] = 8;
  g.judgment = {view:'看涨',tags:[],text:'开盘加仓'};
  assert.ok(extendStage(g));
  assert.equal(extendStage(g),false);
  assert.equal(g.L,60);
  assert.equal(g.idx,i);
  assert.equal(g.phase,'open');
  assert.equal(g.judgments.length,0);
  assert.equal(g.judgment.text,'开盘加仓');
  assert.ok(takeAction(g,'position'));
  const added = g.shares-old;
  assert.notEqual(added,old);
  assert.equal(g.lots.at(-1).bPrice,8);
  assert.equal(g.judgments[0].phase,'open');
  assert.equal(g.phase,'open');
  assert.ok(takeAction(g,'b'));
  assert.equal(g.phase,'close');
  assert.equal(orderOptions(g).a.shares,old);
  assert.ok(takeAction(g,'a'));
  assert.equal(g.trades[0].sIdx,i);
  assert.equal(g.trades[0].sPhase,'close');
  assert.equal(g.shares,added);
  assert.equal(sellableOn(g),0);
  assert.equal(canBail(g),false);
  assert.ok(takeAction(g,'b'));
  assert.equal(g.idx,i+1);
  assert.equal(g.phase,'open');
  assert.equal(sellableOn(g),added);
});

test('第 30 和 60 日收盘续期均保留当日理由与成交价，只有主动推进才解锁 T+1',()=>{
  const g = trainingGame();
  for (let day=1;day<=60;day++) {
    assert.ok(revealDay(g));
    if (day%30 === 0) {
      const i = g.idx;
      g.judgment={view:'看涨',tags:[],text:'收盘买入'};
      const prior = JSON.stringify([g.cash,g.eq,g.trades,g.judgment,g.judgments]);
      assert.ok(extendStage(g));
      assert.equal(g.L,day+30);
      assert.equal(g.idx,i);
      assert.equal(g.phase,'close');
      assert.equal(JSON.stringify([g.cash,g.eq,g.trades,g.judgment,g.judgments]),prior);
      assert.ok(takeAction(g,'position'));
      assert.equal(g.lots.at(-1).bPrice,g.R.b[i][2]);
      assert.equal(g.lots.at(-1).bIdx,i);
      assert.equal(g.judgments.at(-1).phase,'close');
      assert.equal(g.judgments.at(-1).idx,i);
      assert.equal(g.judgments.at(-1).atClose,true);
      if (g.pendingPurpose) assert.ok(takeAction(g,'a'));
      assert.equal(takeAction(g,'a'),false);
      assert.equal(g.eq.length,day);
    }
    assert.ok(takeAction(g,'b'));
    assert.equal(g.idx,g.P+day);
    assert.equal(g.phase,'open');
    assert.equal(sellableOn(g),g.shares);
  }
  assert.ok(gameSettle(g,true));
  const tape=buildReplay(buildRecord(g));
  assert.deepEqual(Array.from(tape.pins.filter(p=>p.buy),p=>p.step),[59,119]);
});

test('可用行情不足一阶段时按剩余天数续期，最后一个交易日不可再延长或买入',()=>{
  const g = trainingGame(31);
  g.idx=g.lastIdx;
  assert.ok(revealDay(g));
  assert.ok(extendStage(g));
  assert.equal(g.L,31);
  assert.ok(gameAct(g,'buy'));
  assert.ok(engine.nextOpen(g));
  assert.equal(extendStage(g),false);
  assert.equal(canBuy(g),false);
  assert.ok(revealDay(g));
  assert.equal(extendStage(g),false);
  assert.ok(gameSettle(g));
  assert.equal(g.trades[0].hold,1);
});

test('续期当天立即提前退出，不虚增已参与的阶段数',()=>{
  const g = trainingGame();
  g.idx=g.lastIdx;
  assert.ok(extendStage(g));
  assert.ok(gameSettle(g,true));
  const rec = buildRecord(g);
  assert.equal(rec.stages,1);
  assert.equal(rec.len,30);
  assert.equal(rec.exit.phase,'open');
});

test('续至 90 日后，现场结算和旧档在桌面及手机均显示整局日线，后续行情不参与绘图',()=>{
  const g = reportGame(), r = buildRecord(g);
  assert.equal(g.stage,3);
  assert.equal(g.R.L,30);
  assert.equal(r.round.L,90);
  assert.equal(r.start,'2017-05-05');
  assert.equal(r.end,'2017-09-11');
  const old = { ...r, round:{...r.round,L:30} };
  const history = { R:old.round, P:60, lastIdx:149, L:old.len };
  for (const width of [272,342,1194]) {
    for (const v of [reportChartView(g,r,width),reportChartView(g,null,width),reportChartView(history,old,width)]) {
      assert.ok(!v.weekly && v.firstIdx <= 60);
      assert.equal(v.idx,149);
      assert.equal(v.R.b.length,150);
      assert.equal(v.R.b[v.idx][0],r.end);
      assert.deepEqual(Array.from(v.pins,m=>m.i),[60,63,88,90,118,120,126,149]);
    }
  }
  assert.equal(g.R.b.length,407);
  assert.equal(old.round.L,30);
});

test('跨阶段持仓的买卖点分别留在成交阶段，最后一段不足 30 日时不越界',()=>{
  const g = reportGame(93,93), rec = buildRecord(g);
  const expected = [[60,63,88],[90,118],[120,126,149],[]];
  for (let n=1; n<=4; n++) {
    const view = reportChartView(g,rec,300,n);
    assert.equal(view.firstIdx,60+(n-1)*30);
    assert.equal(view.idx,n===4 ? 152 : 59+n*30);
    assert.deepEqual(Array.from(view.pins,p=>p.i),expected[n-1]);
  }
});

test('按成交时点去重，分批卖出不增加买点，同日开收盘分开计数，回放不提前显示',()=>{
  const g = game();
  assert.ok(gameAct(g,'buyHalf'));
  assert.ok(gameAct(g,'buy'));
  assert.ok(gameAct(g,'hold'));
  assert.ok(gameAct(g,'sellHalf'));
  assert.equal(tradePins(g).filter(p=>p.buy).length,2);
  assert.ok(takeAction(g,'b'));
  assert.ok(gameAct(g,'sell'));
  assert.ok(gameSettle(g,true));
  const rec = buildRecord(g), tape = buildReplay(rec);
  const v = reportChartView(g,rec,390);
  assert.deepEqual(Array.from(v.pins,p=>p.phase).sort(),['close','close','open','open']);
  assert.deepEqual(Array.from(pinBadges(v.pins,0,v.idx),p=>[p.i,p.buy,p.count]),
    [[g.P+1,false,2],[g.P,true,2]]);
  for (let i=0; i<4; i++) assert.equal(replayView(tape,i).pins.length,i+1);
});

test('超长局先按结算日截断再聚合周线，阶段图仍按日定位',()=>{
  const g = reportGame(120), rec = buildRecord(g);
  g.R.b[g.lastIdx+1][3] = 9999;
  const w = reportChartView(g,null,320);
  assert.ok(w.weekly);
  assert.equal(w.R.b.at(-1)[0],rec.end);
  assert.equal(w.R.b.at(-1)[3],10.6);
  assert.equal(w.pins.length,8);
  assert.equal(pinBadges(w.pins,0,w.idx).reduce((sum,p)=>sum+p.count,0),8);
  const stage = reportChartView(g,rec,320,3);
  assert.ok(!stage.weekly);
  assert.equal(stage.idx,149);
});

test('延续后提前退出仍保留暗线后视，按阶段看日线只包含实际参与部分',()=>{
  const g = reportGame(43), r = buildRecord(g);
  const v = reportChartView(g,r,320);
  assert.equal(v.cutI,g.lastIdx);
  assert.equal(v.idx,g.lastIdx+12);
  assert.equal(v.R.b.length,407);
  assert.equal(reportChartView(g,r,320,2).idx,g.lastIdx);
});

const { chipProfile, chipsForView, chipSummary } = engine;
const flatDay = (price,vol = 100) => ['day',price,price,price,price,vol];
const near = (a,b,tol=1e-7) => assert.ok(Math.abs(a-b)<tol, `${a} ≠ ${b}`);

test('开盘只能读取开盘价和已完成日线，分布沿用昨收，按今日开盘价计算获利比例',()=>{
  const past = [['d',10,10,12,8,500],flatDay(12)];
  const hidden = new Proxy([null,13],{get(row,key) {
    if (key !== '1') throw Error('开盘不应读取当前行的字段 '+String(key));
    return row[key];
  }});
  const bars = [...past,hidden];
  Object.defineProperty(bars,3,{get(){throw Error('不应读取明天的行情')}});
  const open = chipProfile(bars,2,true);
  const close = chipProfile(past,1,false);
  assert.deepEqual(open.bins,close.bins);
  assert.equal(open.mean,close.mean);
  assert.equal(open.profit,1);
  assert.ok(close.profit<1);
  assert.equal(chipProfile([...past,flatDay(7)],2,true).loss,1);
});

test('量价分布归一化，90% 区间、平均成本、主峰和获利比例与对称三角形相符',()=>{
  const d = chipProfile([['d',10,10,12,8,1000]],0,false);
  near(d.bins.reduce((sum,b)=>sum+b.mass,0),1);
  near(d.mean,10); near(d.profit,.5); near(d.loss,.5);
  near(d.p05,8+Math.sqrt(.4)); near(d.p95,12-Math.sqrt(.4));
  near(d.concentration,(d.p95-d.p05)/20);
  near(d.bins[d.peak].price,10,d.step);
  assert.ok(d.bins.every(b=>b.mass>=0));
  assert.match(chipSummary(d,false,10),/¥10.00/);
  assert.doesNotMatch(chipSummary(d,true,10),/¥/);
});

test('筹码使用 60 日窗口，20 日前同量权重减半，缺量不伪造筹码',()=>{
  const empty = Array.from({length:19},()=>flatDay(9,0));
  const d = chipProfile([flatDay(6),...empty,flatDay(12)],20,false);
  near(d.mean,10); near(d.profit,1/3); near(d.loss,0);
  assert.equal(d.bins[d.peak].price,12);
  const bars = [flatDay(30,1e10),...Array.from({length:60},()=>flatDay(9))];
  const now = chipProfile(bars,60,false);
  assert.equal(now.days,60); near(now.mean,9); near(now.concentration,0);
  assert.equal(now.profit+now.loss,0);
  assert.equal(now.bins.length,1);
  assert.equal(chipProfile(empty,3,false),null);
  assert.equal(chipProfile(bars,0,true),null);
  assert.equal(chipProfile([['old',10,11]],0,false),null);
});

test('训练与逐帧回放按同一时点估算，悬停只取历史，缩放不改变筹码且不写入存档',()=>{
  const R = {b:[flatDay(8),flatDay(10),['d',11,13,14,10,500],flatDay(99,1e8)]};
  const before = JSON.stringify(R);
  const tape = {R,frames:[{idx:2,open:true},{idx:2,open:false}],pins:[],rec:{}};
  const open = chipsForView(replayView(tape,0,20,'chips'));
  assert.equal(open.days,2);
  assert.deepEqual(chipsForView({R,idx:2,openOnly:true,zoom:90}),open);
  assert.deepEqual(chipsForView({R,idx:2,hover:1,openOnly:true}),chipProfile(R.b,1,false));
  const close = chipsForView(replayView(tape,1,60,'chips'));
  assert.equal(close.days,3); assert.ok(close.mean>open.mean);
  assert.deepEqual(chipsForView({R,idx:2,openOnly:false}),close);
  assert.equal(close.high,14);
  assert.equal(JSON.stringify(R),before);
});
const archive = g => JSON.parse(JSON.stringify(buildRecord(g)));

test('首次建仓、未成交、全部清仓和结算平仓不询问调仓目的',()=>{
  for (const kind of ['buyHalf','buy']) {
    const g=game();
    assert.ok(gameAct(g,kind));
    assert.equal(g.pendingPurpose,null);
    assert.equal(g.phase,'close');
    assert.equal(gameAct(g,'sell'),false);
    assert.equal(g.pendingPurpose,null);
    assert.ok(takeAction(g,'b'));
    if (kind==='buy') assert.ok(gameAct(g,'sell'));
    assert.equal(g.pendingPurpose,null);
    assert.ok(gameSettle(g,true));
    assert.equal(g.pendingPurpose,null);
    assert.equal(g.judgments.length,0);
  }
});

test('两次调仓分别记录开盘、收盘目的，原判断与成交合并，存档恢复后仍可选择',()=>{
  for (const [side,add,reduce] of [['a','更多利润','利润兑现'],['position','平摊成本','风险预知']]) {
    let g=financed(1);
    g.R.b[g.P+1][1]=8;
    g.R.b[g.P+1][2]=9;
    assert.ok(gameAct(g,'buyHalf'));
    assert.ok(takeAction(g,'b'));
    g.judgment={view:'看涨',tags:['低开'],text:'考虑增加仓位'};
    assert.ok(takeAction(g,'position'));
    assert.equal(g.pendingPurpose.shareChange,6300);
    assert.equal(g.phase,'open');
    assert.equal(engine.lastSeen(g),g.P);
    assert.equal(engine.markPx(g),8);
    assert.equal(g.shares,11200);
    assert.equal(engine.recordPurpose(g,reduce),false);
    assert.equal(gameAct(g,'sell'),false);
    assert.equal(canBail(g),false);
    g=JSON.parse(JSON.stringify(g));
    const cash=g.cash;
    assert.ok(takeAction(g,side));
    assert.equal(g.phase,'close');
    assert.equal(g.cash,cash);
    assert.equal(g.shares,11200);
    assert.equal(sellableOn(g),4900);
    assert.equal(g.judgments.length,1);
    assert.equal(g.judgments[0].text,'考虑增加仓位');
    assert.equal(g.judgments[0].purpose,add);
    assert.equal(engine.recordPurpose(g,add),false);
    assert.ok(takeAction(g,'a')); // 卖出全部旧仓，仍保留当天新仓
    assert.equal(g.pendingPurpose.shareChange,-4900);
    g=JSON.parse(JSON.stringify(g));
    assert.ok(takeAction(g,side));
    assert.equal(g.phase,'close');
    assert.equal(g.idx,g.P+1);
    assert.equal(g.shares,6300);
    assert.equal(g.trades.length,1);
    assert.equal(g.judgments.length,2);
    assert.equal(g.judgments[1].purpose,reduce);
    assert.equal(g.judgments[1].atClose,true);
    assert.equal(takeAction(g,'position'),false);
    assert.ok(takeAction(g,'b'));
    assert.ok(gameSettle(g,true));
    const tape=buildReplay(archive(g));
    assert.equal(tape.frames[2].judgment.purpose,add);
    assert.equal(tape.frames[3].judgment.purpose,reduce);
    assert.equal(tape.frames[3].order,undefined);
    assert.equal(tape.frames[4].judgment,undefined);
    assert.equal(engine.purposeSummary(tape.frames[2].judgment),'加仓 6,300 股 · '+add);
    assert.equal(engine.purposeSummary(tape.frames[3].judgment),'减仓 4,900 股 · '+reduce);
  }
});

test('跳过开盘减仓、收盘加仓目的只推进一次，记录与否不改变股数、费用、权益或 T+1',()=>{
  function run(skip) {
    const g=financed(3);
    assert.ok(takeAction(g,'a'));
    assert.ok(takeAction(g,'b'));
    assert.ok(takeAction(g,'position'));
    assert.ok(g.pendingPurpose.shareChange<0);
    assert.ok(takeAction(g,skip?'b':'a'));
    assert.equal(g.idx,g.P+1);
    assert.equal(g.phase,'close');
    assert.equal(g.pendingPurpose,null);
    assert.ok(takeAction(g,'position'));
    assert.ok(g.pendingPurpose.shareChange>0);
    if (!skip) assert.ok(takeAction(g,'position'));
    assert.ok(takeAction(g,'b'));
    assert.equal(g.idx,g.P+2);
    assert.equal(g.phase,'open');
    assert.equal(g.pendingPurpose,null);
    assert.equal(sellableOn(g),g.shares);
    assert.ok(gameSettle(g,true));
    return archive(g);
  }
  const skipped=run(true), recorded=run(false);
  assert.equal(skipped.judgments.length,0);
  assert.deepEqual(recorded.judgments.map(j=>j.purpose),['利润兑现','平摊成本']);
  for (const key of ['trades','eq','interest','cash','equity','ret']) assert.deepEqual(skipped[key],recorded[key]);
});

test('阶段末开盘减仓可以跳过目的，保留原理由，续期后仍可按当日收盘价加仓',()=>{
  const g=game(2);
  gameAct(g,'buy');
  takeAction(g,'b');
  g.judgment={view:'看空',tags:[],text:'先减半'};
  assert.ok(takeAction(g,'position'));
  assert.equal(extendStage(g),false);
  assert.ok(takeAction(g,'b'));
  assert.equal(g.judgments.length,1);
  assert.equal(g.judgments[0].text,'先减半');
  assert.equal(g.judgments[0].purpose,undefined);
  assert.ok(extendStage(g));
  assert.ok(takeAction(g,'position'));
  assert.ok(takeAction(g,'a'));
  assert.equal(g.judgments[1].phase,'close');
  assert.equal(g.judgments[1].purpose,'更多利润');
});

test('开盘加仓选择或跳过目的后才判断收盘风险，次日强平不会再提示调仓',()=>{
  for(const side of ['a','b']){
    const g=financed(20);
    gameAct(g,'buyHalf');
    takeAction(g,'b');
    g.R.b[g.idx][2]=9;
    assert.ok(takeAction(g,'position'));
    assert.equal(g.marginCall,false);
    assert.ok(takeAction(g,side));
    assert.equal(g.marginCall,true);
    assert.ok(takeAction(g,'b'));
    assert.equal(g.forced,true);
    assert.equal(g.done,true);
    assert.equal(g.pendingPurpose,null);
  }
});

test('只读回放兼容旧局收盘委托，买入标记和成交在次日开盘才出现', () => {
  const g = game();
  revealDay(g);
  gameAct(g,'wait');
  gameAct(g,'buyHalf');
  const shares = g.shares, equity = engine.accountAt(g,2,g.R.b[2][1]).equity;
  gameAct(g,'hold');
  assert.ok(gameSettle(g,true));
  const rec = archive(g);
  rec.orders = [[1,'buyHalf'],[2,'sell']];
  rec.judgments = [{idx:1,phase:'close',action:'半仓买入',view:'看涨',tags:['放量'],text:'<当时的想法>'}];
  rec.signals = [0,1,2].map(day=>({day,buy:[['core','buy']],sell:[]}));
  const before = JSON.stringify(rec), p = buildReplay(rec);
  assert.equal(p.frames.length,5);
  assert.equal(p.R.b.length,g.P+3);
  assert.equal(p.frames[0].judgment,undefined);
  assert.equal(p.frames[1].judgment.text,'<当时的想法>');
  assert.equal(p.frames[1].shares,0);
  assert.match(replayActions(p.frames[1]), /收盘委托.*半仓买入/);
  assert.equal(p.frames[2].shares,shares);
  assert.equal(p.frames[2].equity,equity);
  assert.equal(p.frames[4].open,true);
  assert.equal(p.frames[4].equity,g.cash);
  assert.equal(p.frames[4].shares,0);
  assert.equal(replayView(p,1).pins.length,0);
  assert.equal(replayView(p,2).pins.length,1);
  assert.equal(replayView(p,2).signals.length,2);
  assert.equal(replayView(p,3).signals.length,3);
  assert.equal(replayView(p,4).pins.length,2);
  engine.indicators(p.R);
  assert.equal(JSON.stringify(rec),before);
});

test('回放还原多批融资仓位、分摊利息及减半后平仓，买点不因分批卖出而重复', () => {
  const g = financed(3);
  g.R.b[g.P][0] = '2026-02-28';
  gameAct(g,'buyHalf');
  const half = g.shares;
  gameAct(g,'hold');
  gameAct(g,'buy');
  const full = g.shares;
  assert.ok(takeAction(g,'b'));
  gameAct(g,'hold');
  gameAct(g,'sellHalf');
  const partial = engine.accountAt(g);
  assert.ok(takeAction(g,'b'));
  gameAct(g,'hold');
  gameAct(g,'sell');
  gameSettle(g,true);
  const p = buildReplay(archive(g));
  assert.equal(p.frames[0].shares,half);
  assert.equal(p.frames[2].shares,full);
  assert.equal(p.frames[4].shares,full-g.trades[0].shares);
  for (const key of ['interest','loan','equity']) assert.ok(Math.abs(p.frames[4][key]-partial[key])<1e-7);
  assert.equal(p.frames.at(-1).loan,0);
  assert.equal(p.frames.at(-1).equity,g.cash);
  assert.equal(p.pins.filter(m=>m.buy).length,2);
});

test('回放按实际成交相位标记买卖，收盘结算不在开盘泄露，旧记录按成交价推断', () => {
  for (const exitAtOpen of [true,false]) {
    const g = financed(1,2);
    gameAct(g,'buy');
    gameAct(g,'hold');
    if (exitAtOpen) gameAct(g,'sell');
    else revealDay(g);
    gameSettle(g);
    const rec = archive(g), p = buildReplay(rec);
    assert.equal(p.frames[2].sales.length,Number(exitAtOpen));
    assert.equal(p.frames[3].sales.length,Number(!exitAtOpen));
    assert.equal(p.frames[3].shares,0);
    assert.equal(replayView(p,2).pins.length,exitAtOpen ? 2 : 1);
    delete rec.trades[0].sPhase;
    delete rec.orders;
    delete rec.judgments;
    delete rec.signals;
    rec.round.b[g.P+1][exitAtOpen ? 2 : 1] = 11;
    assert.equal(buildReplay(rec).frames[2].sales.length,Number(exitAtOpen));
    assert.equal(tradePins(rec).find(p=>!p.buy).phase,exitAtOpen ? 'open' : 'close');
  }
});

test('未成交的委托在次日回放提示，旧局可以从判断恢复委托，收盘无结果剧透', () => {
  const g = game(6,1200);
  revealDay(g);
  gameAct(g,'wait');
  gameSettle(g,true);
  const rec = archive(g);
  rec.orders = [[1,'buy','miss']];
  rec.judgments = [{idx:1,phase:'close',action:'全仓买入（未成交）',view:'看涨',tags:[],text:'观察'}];
  for (const old of [false,true]) {
    if (old) delete rec.orders;
    const p = buildReplay(rec);
    assert.match(replayActions(p.frames[1]), /收盘委托/);
    assert.doesNotMatch(replayActions(p.frames[1]), /未成交/);
    assert.match(replayActions(p.frames[2]), /未成交/);
    assert.equal(p.pins.length,0);
  }
});

test('回放穿仓归零、跳空强平和收盘触发次日强平，不展示退出后的上涨', () => {
  for (const gap of [true,false]) {
    const g = financed(20);
    g.R.b[g.P+1][1] = 9;
    g.R.b[g.P+1][2] = 50;
    if (!gap) g.R.b[g.P][2] = 9.5;
    gameAct(g,'buy');
    if (gap) assert.equal(takeAction(g,'position'),false);
    takeAction(g,'b');
    const p = buildReplay(archive(g));
    assert.equal(p.frames.length,3);
    assert.equal(p.frames[1].breached,!gap);
    assert.equal(p.frames[2].equity,0);
    assert.equal(p.frames[2].price,9);
    assert.equal(p.frames[2].forced,true);
    assert.doesNotMatch(replayActions(p.frames[2]),/委托成交/);
    assert.match(replayActions(p.frames[2]),/强制平仓/);
    assert.ok(replayView(p,2).openOnly);
  }
});

test('旧局隔夜半仓委托失败后开盘手动全仓，回放分开显示失败委托与实际成交', () => {
  const g = game(6,2300);
  revealDay(g);
  g.R.b[g.P+1][1] = 15;
  for (const side of ['b','a','b']) assert.ok(takeAction(g,side));
  assert.ok(gameSettle(g,true));
  const rec = archive(g);
  rec.orders = [[1,'buyHalf','miss']];
  const p = buildReplay(rec);
  assert.match(replayActions(p.frames[1]),/半仓买入/);
  assert.doesNotMatch(replayActions(p.frames[1]),/未成交/);
  assert.match(replayActions(p.frames[2]),/未成交\n买入 100 股/);
  assert.doesNotMatch(replayActions(p.frames[2]),/委托成交/);
});

test('单步退出、续期、空仓观望、关键点跳转和无数据旧局', () => {
  assert.equal(buildReplay({}),null);
  assert.equal(buildReplay({round:{P:1,b:[],L:30}}),null);
  const one = game();
  gameSettle(one,true);
  const single = buildReplay(archive(one));
  assert.equal(single.frames.length,1);
  assert.equal(replayJump(single,0,1),0);
  const g = game(2);
  revealDay(g);
  gameAct(g,'wait');
  g.judgment = {view:'观望',tags:[],text:''};
  revealDay(g);
  assert.ok(extendStage(g));
  assert.ok(takeAction(g,'b'));
  assert.ok(revealDay(g));
  gameSettle(g,true);
  const p = buildReplay(archive(g));
  assert.equal(p.frames.length,6);
  assert.equal(replayJump(p,0,1),2);
  assert.equal(replayJump(p,2,1),5);
  assert.equal(replayJump(p,5,-1),2);
  assert.equal(replayJump(p,2,-1),0);
  assert.ok(p.frames.every(f=>f.equity===g.base && f.shares===0));
});

const { sellableOn, closeFilled } = engine;

test('开盘和收盘理由分别记录，收盘买入按当日价格成交，复盘只在收盘时出现买点', () => {
  const g = game();
  g.judgment = {view:'观望',tags:['低开不及预期'],text:'等收盘'};
  assert.ok(takeAction(g,'b'));
  g.judgment = {view:'看涨',tags:['放量突破'],text:'试半仓'};
  assert.ok(takeAction(g,'position'));
  assert.ok(g.shares>0);
  assert.equal(g.idx,g.P);
  assert.equal(g.phase,'close');
  assert.equal(g.lots[0].bPhase,'close');
  assert.equal(g.lots[0].bPrice,g.R.b[g.P][2]);
  assert.ok(closeFilled(g));
  assert.equal(sellableOn(g,g.idx),0);
  assert.equal(takeAction(g,'a'),false);
  assert.equal(gameAct(g,'sell'),false);
  assert.equal(gameSettle(g,true),null);
  assert.ok(takeAction(g,'b'));
  assert.ok(canSell(g));
  assert.ok(takeAction(g,'a'));
  assert.ok(gameSettle(g,true));
  const r = archive(g);
  assert.equal('orders' in r,false);
  assert.deepEqual(r.judgments.map(j=>[j.phase,j.action,j.text]),[['open','观望','等收盘'],['close','半仓买入','试半仓']]);
  assert.equal(r.judgments[1].atClose,true);
  assert.equal(r.trades[0].bPhase,'close');
  assert.equal(r.trades[0].sPhase,'open');
  assert.ok(Math.abs(r.trades[0].bench-(g.R.iK[g.P+1][0]/g.R.is[g.P]-1))<1e-9);
  const p = buildReplay(r);
  assert.equal(p.frames[0].shares,0);
  assert.equal(p.frames[0].judgment.text,'等收盘');
  assert.equal(p.frames[1].judgment.text,'试半仓');
  assert.equal(p.frames[1].shares,r.trades[0].shares);
  assert.equal(replayView(p,0).pins.length,0);
  assert.equal(replayView(p,1).pins.length,1);
  assert.match(replayActions(p.frames[1]),/收盘成交 · 买入/);
  assert.doesNotMatch(replayActions(p.frames[1]),/委托/);
});

test('旧仓 4900 股、开盘加仓 6300 股，收盘可卖 4900 股或减半卖 2400 股', () => {
  for (const half of [false,true]) {
    const g = financed(1);
    g.R.b[g.P+1][1]=8;
    g.R.b[g.P+1][2]=9;
    assert.ok(gameAct(g,'buyHalf'));
    const old = g.shares;
    assert.ok(gameAct(g,'hold'));
    assert.equal(orderOptions(g).a.shares,4900);
    assert.equal(orderOptions(g).position.shares,6300);
    assert.ok(takeAction(g,'position'));
    const added = g.shares-old;
    assert.equal(old,4900);
    assert.equal(added,6300);
    assert.equal(g.lots[1].bPrice,8);
    assert.ok(takeAction(g,'b'));
    assert.equal(g.phase,'close');
    const options = orderOptions(g);
    assert.equal(options.a.name,'卖出旧仓');
    assert.equal(options.a.shares,4900);
    assert.equal(options.position.shares,2400);
    assert.equal(sellableOn(g),old);
    assert.ok(canSell(g));
    assert.ok(canSell(g,true));
    const before = JSON.stringify(g);
    assert.equal(sellAt(g,g.idx,g.R.b[g.idx][2]),false);
    assert.equal(gameSettle(g,true),null);
    assert.equal(JSON.stringify(g),before);
    g.judgment = {view:'看空',tags:[],text:'卖昨天的'};
    const side = half ? 'position' : 'a', sold = options[side].shares;
    assert.ok(takeAction(g,side));
    assert.equal(g.trades[0].shares,sold);
    assert.equal(g.trades[0].sPrice,9);
    assert.equal(g.trades[0].sPhase,'close');
    assert.equal(g.shares,old+added-sold);
    assert.equal(g.lots.at(-1).bIdx,g.idx);
    assert.equal(g.lots.at(-1).shares,added);
    assert.equal(sellableOn(g),old-sold);
    assert.equal(canBail(g),false);
    assert.equal(gameAct(g,'sell'),false);
    assert.ok(takeAction(g,'b'));
    assert.equal(sellableOn(g),old+added-sold);
    assert.ok(gameSettle(g,true));
    const p = buildReplay(archive(g));
    assert.equal(p.frames[2].shares,old+added);
    assert.equal(p.frames[3].shares,old+added-sold);
    assert.equal(p.frames[2].sellable,old);
    assert.equal(p.frames[3].sellable,old-sold);
    assert.equal(p.frames[4].sellable,0);
    assert.equal(p.frames[3].judgment.action,half?'卖出可卖量的一半':'卖出旧仓');
    assert.ok(g.trades.every(t=>tradeEntries(t).every(e=>e.bIdx<t.sIdx)));
  }
});

test('开盘减半只扣一次，收盘可卖其余股数，次日仅解锁新买的部分', () => {
  const g = financed(1);
  assert.ok(takeAction(g,'a'));
  assert.ok(takeAction(g,'b'));
  assert.equal(sellableOn(g),9900);
  assert.ok(takeAction(g,'position'));
  assert.equal(g.trades[0].shares,4900);
  assert.equal(sellableOn(g),5000);
  assert.ok(takeAction(g,'b'));
  assert.equal(orderOptions(g).a.shares,5000);
  assert.ok(takeAction(g,'position'));
  const added = g.lots.at(-1).shares;
  assert.equal(sellableOn(g),5000);
  assert.ok(takeAction(g,'b'));
  assert.equal(sellableOn(g),5000+added);
  assert.ok(gameSettle(g,true));
  const p = buildReplay(archive(g));
  assert.equal(p.frames[2].sellable,5000);
  assert.equal(p.frames[3].sellable,5000);
  assert.equal(p.frames[3].shares,5000+added);
});

test('旧仓够减半时只扣旧批次，收盘卖出分摊融资和利息，权益与回放一致', () => {
  const g = financed(3);
  g.R.b[2][1]=11;
  g.R.b[2][2]=10.9;
  gameAct(g,'buyHalf');
  const old = g.shares;
  gameAct(g,'hold');
  gameAct(g,'buy');
  const young = {...g.lots[1]}, qty = Math.floor(old/200)*100;
  assert.ok(qty < old);
  assert.ok(takeAction(g,'b'));
  assert.equal(positionAction(g),'sellHalf');
  takeAction(g,'position');
  assert.equal(g.trades[0].shares,qty);
  assert.equal(g.trades[0].sPrice,10.9);
  assert.ok(g.trades[0].interest>0);
  assert.equal(sellableOn(g,g.idx),old-qty);
  assert.deepEqual({...g.lots[1]},young);
  const account = engine.accountAt(g);
  assert.equal(g.eq[1],account.equity);
  takeAction(g,'b');
  gameSettle(g,true);
  const p = buildReplay(archive(g));
  assert.ok(Math.abs(p.frames[3].loan-account.loan)<1e-7);
  assert.equal(p.frames[3].equity,account.equity);
});

test('同日开盘和收盘分两次买入均锁定，次日卖出正确拆分批次和价格', () => {
  const g = game();
  takeAction(g,'position');
  const half = g.shares;
  assert.equal(canSell(g),false);
  assert.equal(gameAct(g,'sell'),false);
  assert.equal(takeAction(g,'a'),false);
  assert.ok(takeAction(g,'position'));
  const full = g.shares;
  assert.ok(full>half);
  assert.equal(sellableOn(g,g.idx),0);
  assert.equal(gameSettle(g,true),null);
  takeAction(g,'b');
  takeAction(g,'a');
  gameSettle(g,true);
  const rec = archive(g);
  assert.deepEqual(rec.trades[0].entries.map(e=>[e.bPhase,e.bPrice]),[['open',11],['close',11.5]]);
  const p = buildReplay(rec);
  assert.equal(p.frames[0].shares,half);
  assert.equal(p.frames[1].shares,full);
  assert.equal(p.frames[2].shares,0);
});

test('开盘卖出昨日持股，收盘可再买入，收盘理由不记在下一日开盘', () => {
  const g = game();
  gameAct(g,'buy');
  gameAct(g,'hold');
  gameAct(g,'sell');
  g.judgment={view:'看涨',tags:[],text:'重新入场'};
  assert.ok(takeAction(g,'position'));
  assert.equal(g.judgments[0].text,'重新入场');
  assert.equal(g.judgments[0].phase,'close');
  assert.equal(g.judgments[0].idx,g.P+1);
  assert.equal(g.lots[0].bPrice,g.R.b[g.idx][2]);
  assert.equal(sellableOn(g,g.idx),0);
  takeAction(g,'b');
  assert.equal(g.idx,g.P+2);
  assert.ok(canSell(g));
  revealDay(g);
  takeAction(g,'b');
  assert.equal(g.idx,g.P+3);
  assert.equal(g.judgment,null);
});

test('收盘下单不提前按次日跳空强平，次日开盘强平。阶段末仍禁买', () => {
  const g = financed(20);
  g.R.b[g.P+1][1]=9;
  revealDay(g);
  assert.ok(gameAct(g,'buy'));
  assert.equal(g.done,false);
  assert.equal(g.marginCall,false);
  assert.equal(g.idx,g.P);
  assert.ok(takeAction(g,'b'));
  assert.equal(g.forced,true);
  assert.equal(g.trades[0].hold,1);
  assert.equal(g.cash,0);
  const h = game(2);
  revealDay(h);
  assert.equal(canBuy(h),true);
  takeAction(h,'b');
  assert.equal(canBuy(h),false);
  revealDay(h);
  assert.equal(gameAct(h,'buy'),false);
});
