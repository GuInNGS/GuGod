import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const engine = vm.createContext({});
vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], engine);
const { createGame, gameAct, revealDay, canBuy, canSell, canBail, sellAt, gameSettle,
  extendStage, buildRecord, comparisonLines, positionAction, tradeEntries, takeAction, orderOptions } = engine;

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

test('收盘预选、改选、撤销均不推进日期，也不动现金和持仓', () => {
  const g = game();
  assert.ok(takeAction(g, 'b'));
  const before = JSON.stringify(g);
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.order, 'buy');
  assert.equal(canBail(g), false);
  assert.equal(gameSettle(g, true), null);
  assert.ok(takeAction(g, 'position'));
  assert.equal(g.order, 'buyHalf');
  assert.ok(takeAction(g, 'position'));
  assert.equal(JSON.stringify(g), before);
  assert.ok(takeAction(g, 'b'));
  assert.equal(g.idx, g.P + 1);
  assert.equal(g.shares, 0);
});

test('半仓当日仅可选次日卖单，确认进入次日才卖出，不能在同一开盘重新买入', () => {
  const g = game();
  assert.ok(takeAction(g, 'position'));
  const bought = g.shares;
  assert.equal(g.position, 'half');
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.order, 'sell');
  assert.equal(g.trades.length, 0);
  assert.equal(g.shares, bought);
  assert.equal(g.idx, g.P);
  assert.ok(takeAction(g, 'b'));
  assert.equal(g.phase, 'open');
  assert.equal(g.order, null);
  assert.equal(g.trades[0].hold, 1);
  assert.equal(g.trades[0].sPrice, g.R.b[g.P+1][1]);
  assert.equal(takeAction(g, 'a'), false);
  assert.equal(takeAction(g, 'position'), false);
  assert.equal(g.shares, 0);
});

test('收盘不根据明日开盘价提前禁用，确认后资金不足仍能重新下单', () => {
  const g = game(6, 2300);
  assert.ok(takeAction(g, 'b'));
  const before = JSON.stringify(orderOptions(g));
  g.R.b[g.P + 1][1] = 15;
  assert.equal(JSON.stringify(orderOptions(g)), before);
  assert.ok(takeAction(g, 'position'));
  assert.ok(takeAction(g, 'b'));
  assert.equal(g.order, null);
  assert.equal(g.cash, 2300);
  assert.match(orderOptions(g).position.reason, /不足一手/);
  assert.equal(takeAction(g, 'position'), false);
  assert.ok(takeAction(g, 'a'));
  assert.equal(g.shares, 100);
});

test('接近阶段末不能预选买单，卖出旧仓仍可成交并续期', () => {
  const g = game(2);
  assert.ok(takeAction(g, 'position'));
  assert.equal(takeAction(g, 'position'), false);
  assert.equal(g.order, null);
  assert.ok(takeAction(g, 'a'));
  assert.ok(takeAction(g, 'b'));
  assert.equal(g.shares, 0);
  assert.ok(takeAction(g, 'b'));
  assert.equal(takeAction(g, 'b'), false);
  assert.ok(extendStage(g));
  assert.ok(takeAction(g, 'a'));
});

for (const kind of ['buyHalf', 'buy']) {
  test(`${kind} 昨收委托占用今开，今收委托最早明开成交`, () => {
    const g = game();
    revealDay(g);
    assert.ok(gameAct(g, kind));
    assert.equal(g.phase, 'open');
    assert.equal(g.idx, g.P + 1);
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
    assert.ok(revealDay(g));
    assert.ok(canSell(g));
    assert.ok(gameAct(g, 'sell'));
    assert.equal(g.trades[0].hold, 1);
    assert.equal(g.trades[0].sPrice, g.R.b[g.P + 2][1]);
    assert.equal(gameAct(g, 'buy'), false);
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
  gameAct(g, 'buy');
  const cost = g.buyCost;
  assert.equal(g.lots.length, 2);
  assert.equal(gameAct(g, 'sellHalf'), false);
  assert.equal(gameAct(g, 'sell'), false);
  assert.equal(gameSettle(g, true), null);
  revealDay(g);
  assert.equal(gameSettle(g, true), null);
  assert.equal(positionAction(g), 'sellHalf');
  assert.ok(gameAct(g, 'sellHalf'));
  assert.equal(g.position, 'half');
  assert.equal(g.trades[0].entries[0].shares, initial);
  assert.equal(positionAction(g), null);
  assert.equal(canBail(g), false);
  revealDay(g);
  assert.ok(gameAct(g, 'sell'));
  assert.ok(Math.abs(g.trades[0].cost + g.trades[1].cost - cost) < 1e-8);
  assert.ok(Math.abs(g.cash - (g.base - cost + g.trades[0].net + g.trades[1].net)) < 1e-8);
  for (const t of g.trades) {
    for (const entry of tradeEntries(t)) assert.ok(entry.bIdx < t.sIdx);
  }
});

test('末日禁买，续期后可交易，最终收盘按旧仓结算', () => {
  const g = game(2);
  revealDay(g);
  assert.equal(canBuy(g), false);
  gameAct(g, 'wait');
  assert.equal(extendStage(g), false);
  assert.equal(canBuy(g), false);
  revealDay(g);
  assert.ok(extendStage(g));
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

test('隔夜委托资金不足也要走到次日，未成交不占用开盘名额', () => {
  const g = game(5, 2000);
  revealDay(g);
  assert.ok(gameAct(g, 'buyHalf'));
  assert.equal(g.idx, g.P + 1);
  assert.equal(g.phase, 'open');
  assert.equal(g.cash, 2000);
  assert.equal(g.shares, 0);
  assert.ok(gameAct(g, 'buy'));
  assert.equal(g.shares, 100);
  assert.equal(positionAction(g), null);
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
    const window = {};
    let requests = 0, removed = 0;
    const document = {
      createElement: () => ({ remove() { removed++; } }),
      head: {
        appendChild(script) {
          requests++;
          const key = new URL(script.src).searchParams.get('_var');
          if (format === 'assign') window[key] = data;
          else window[key](data);
          script.onload?.();
        },
      },
    };
    const ctx = vm.createContext({ setTimeout, clearTimeout });
    vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], ctx);
    Object.assign(ctx, { window, document });
    const rows = await ctx.jsonpKline('sh600000', '2020-01-01', '2020-01-03', 100);
    assert.deepEqual(rows, data.data.sh600000.qfqday);
    assert.equal(requests, 1);
    assert.equal(removed, 1);
    assert.deepEqual(Object.keys(window), []);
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

test('抽局保留原始日线和主题边界，结算保存设置，续期不换股', () => {
  const mode = { level: 'pro', style: 'trend', theme: 'grind2018', length: 30 };
  const bars = Array.from({ length: 220 }, (_, i) => {
    const date = new Date(Date.UTC(2017, 9, i + 1)).toISOString().slice(0, 10);
    const price = 10 + Math.sin(i / 6);
    return [date, price, price, price + .1, price - .1, 100];
  });
  const market = { map: Object.fromEntries(bars.map(b => [b[0], 3000])) };
  const original = JSON.stringify(bars);
  const choices = engine.candidateRounds(bars, ['x', 'test'], market, mode, 30, '2018-01-01', '2018-01-31');
  assert.ok(choices.length > 1);
  for (const { round } of choices) assert.ok(round.b[round.P][0].startsWith('2018-01'));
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
  assert.equal(rec.mode.theme, 'grind2018');
  assert.equal(rec.ver, vm.runInContext('RELEASES[0][0]', engine));
  assert.equal(JSON.stringify(bars), original);
});

test('旧复盘和无法识别的开局设置可安全读取', () => {
  assert.equal(engine.describeMode(null), '经典模式');
  const fallback = engine.validMode({ level: 'bad', style: 'toString', length: -1, theme: 'unknown' });
  assert.equal(fallback.level, 'rookie');
  assert.equal(fallback.style, 'any');
  assert.equal(fallback.length, 0);
  assert.equal(fallback.theme, 'rand');
});

test('早期年代遇到多批尚未上市的股票时补抽，保留原主题和难度', async () => {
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
  const mode = { level: 'pro', style: 'leader', theme: 'crash2015', length: 60 };
  const round = await ctx.buildRound(mode);
  assert.equal(symbols.size, 15);
  assert.equal(round.mode.level, 'pro');
  assert.equal(round.mode.theme, 'crash2015');
  const start = round.b[round.P][0];
  assert.ok(start >= '2015-06-01' && start <= '2016-01-31');
});
