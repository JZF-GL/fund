#!/usr/bin/env node
/**
 * 汇总「猜次日涨跌」需要的本地数据，输出紧凑 JSON 供 AI 分析使用。
 * 依赖正在运行的 server.js（默认 http://127.0.0.1:5173）。
 *
 * 用法：node scripts/guess-context.js [baseUrl]
 */
const BASE = process.argv[2] || "http://127.0.0.1:5173";
const FUNDS = [
  { id: "ai", code: "012734", name: "易方达人工智能ETF联接C" },
  { id: "nev", code: "011513", name: "天弘中证新能源汽车指数C" },
  { id: "mfg", code: "024648", name: "中欧制造升级混合发起C" },
  { id: "ent", code: "014256", name: "富国中证娱乐主题指数增强(LOF)C" },
  { id: "coal", code: "013275", name: "富国中证煤炭指数(LOF)C" },
];

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`, {
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
  return res.json();
}

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function ma(points, n) {
  if (points.length < n) return null;
  const slice = points.slice(-n);
  return slice.reduce((a, b) => a + b.nav, 0) / n;
}

function sumPct(points, n) {
  const slice = points.slice(-n);
  const s = slice.reduce((a, b) => a + (Number(b.dailyPct) || 0), 0);
  return Number(s.toFixed(2));
}

function nextWeekday(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  do {
    d.setDate(d.getDate() + 1);
  } while (d.getDay() === 0 || d.getDay() === 6);
  return dayKey(d.getTime());
}

function dirOf(v) {
  if (v == null || !Number.isFinite(v)) return null;
  if (v > 0) return "up";
  if (v < 0) return "down";
  return "flat";
}

function sumPctRange(points, n) {
  const slice = points.slice(-n);
  if (slice.length < n) return null;
  const s = slice.reduce((a, b) => a + (Number(b.dailyPct) || 0), 0);
  return Number(s.toFixed(2));
}

// 大盘指数实时行情（腾讯行情），失败不影响主流程
async function fetchIndex(symbol) {
  const res = await fetch(`https://qt.gtimg.cn/q=${symbol}`, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: "https://gu.qq.com/" },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = new TextDecoder("utf-8").decode(await res.arrayBuffer());
  const q = (text.match(/="([^"]+)"/) || [])[1];
  if (!q) throw new Error("empty");
  const p = q.split("~");
  return {
    name: p[1],
    price: Number(p[3]),
    pct: Number(p[32]),
    high: Number(p[33]),
    low: Number(p[34]),
  };
}

// 反转触发信号：只有命中这里才允许做反转预测
function reversalSignals({ prevPct, cum3, distMa5Pct, intradayHigh, intradayLow, latestPct, upCount, downCount }) {
  const sig = [];
  if (prevPct != null && latestPct != null && prevPct >= 8 && latestPct < 0) {
    sig.push({
      key: "shockAfterSurge",
      text: `昨日暴涨 ${prevPct.toFixed(2)}% 后今日回落 ${latestPct.toFixed(2)}%`,
      bias: "down",
      strength: 2,
    });
  }
  if (cum3 != null && Math.abs(cum3) >= 15) {
    sig.push({
      key: "cum3Exhaust",
      text: `近 3 日累计 ${cum3 > 0 ? "+" : ""}${cum3}%${cum3 > 0 ? "（过热）" : "（超跌）"}`,
      bias: cum3 > 0 ? "down" : "up",
      strength: 2,
    });
  }
  if (distMa5Pct != null && distMa5Pct >= 5) {
    sig.push({
      key: "farAboveMa5",
      text: `收盘高于 MA5 ${distMa5Pct.toFixed(2)}%（均值回归压力）`,
      bias: "down",
      strength: 2,
    });
  }
  if (distMa5Pct != null && distMa5Pct <= -5) {
    sig.push({
      key: "farBelowMa5",
      text: `收盘低于 MA5 ${Math.abs(distMa5Pct).toFixed(2)}%（超跌反抽）`,
      bias: "up",
      strength: 2,
    });
  }
  if (intradayHigh != null && latestPct != null && intradayHigh - latestPct >= 1.5) {
    sig.push({
      key: "intradayFade",
      text: `估值自日内高点回撤 ${(intradayHigh - latestPct).toFixed(2)}pp（冲高回落，上方抛压）`,
      bias: "down",
      strength: 2,
    });
  }
  if (intradayLow != null && latestPct != null && latestPct - intradayLow >= 1.5) {
    sig.push({
      key: "intradayRamp",
      text: `估值自日内低点拉升 ${(latestPct - intradayLow).toFixed(2)}pp（尾盘走强）`,
      bias: "up",
      strength: 1,
    });
  }
  const total = upCount + downCount;
  if (total > 0 && downCount / total >= 0.7) {
    sig.push({
      key: "breadthWeak",
      text: `持仓 ${downCount} 跌 / ${upCount} 涨，下跌占比 ${Math.round((downCount / total) * 100)}%`,
      bias: "down",
      strength: 1,
    });
  }
  if (total > 0 && upCount / total >= 0.7) {
    sig.push({
      key: "breadthStrong",
      text: `持仓 ${upCount} 涨 / ${downCount} 跌，上涨占比 ${Math.round((upCount / total) * 100)}%`,
      bias: "up",
      strength: 1,
    });
  }
  return sig;
}

(async () => {
  const today = dayKey(Date.now());
  const out = { generatedAt: new Date().toISOString(), today, targetDate: nextWeekday(today), funds: [] };

  let status = null;
  try {
    status = await getJson("/api/status");
    out.server = {
      lastOk: status.collector && status.collector.lastOk,
      lastAt: status.collector && status.collector.lastAtLabel,
      inSession: status.collector && status.collector.inSession,
    };
  } catch (e) {
    out.server = { error: `服务未启动？${e.message}` };
  }

  let history = null;
  try {
    history = await getJson("/api/history");
  } catch {
    history = { funds: {} };
  }

  let daily = null;
  try {
    daily = await getJson("/api/daily-estimates");
  } catch {
    daily = { days: {} };
  }

  let live = null;
  try {
    live = await getJson("/api/holdings/live");
  } catch {
    live = null;
  }

  // 当日分时（用于算日内高点回撤）
  let todayPts = [];
  try {
    const t = await getJson("/api/today");
    todayPts = (t && t.points) || [];
  } catch {
    todayPts = [];
  }

  // 大盘指数
  out.market = {};
  const INDEXES = [
    ["sh000001", "上证指数"],
    ["sz399006", "创业板指"],
    ["sh000688", "科创50"],
  ];
  for (const [sym, label] of INDEXES) {
    try {
      const q = await fetchIndex(sym);
      out.market[label] = {
        pct: Number.isFinite(q.pct) ? q.pct : null,
        price: Number.isFinite(q.price) ? q.price : null,
        intradayFade:
          Number.isFinite(q.high) && Number.isFinite(q.price) && q.price > 0
            ? Number((((q.high - q.price) / (q.price / (1 + q.pct / 100))) * 100).toFixed(2))
            : null,
      };
    } catch {
      out.market[label] = { error: "unavailable" };
    }
  }

  for (const f of FUNDS) {
    const pts = ((history.funds && history.funds[f.id] && history.funds[f.id].points) || []).filter(
      (p) => Number.isFinite(p.nav)
    );
    const last = pts[pts.length - 1] || null;
    const recent = pts.slice(-10).map((p) => ({
      date: dayKey(p.ts),
      nav: p.nav,
      pct: Number.isFinite(p.dailyPct) ? Number(p.dailyPct.toFixed(2)) : null,
    }));

    const estDay = daily.days && daily.days[today];
    const est = estDay && estDay.funds ? estDay.funds[f.id] : null;

    const block = live && live.byFund ? live.byFund[f.id] : null;
    const stocks = (block && block.stocks) || [];
    const upCount = stocks.filter((s) => s.pct > 0).length;
    const downCount = stocks.filter((s) => s.pct < 0).length;
    const top = stocks
      .slice()
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 8)
      .map((s) => ({ name: s.name, weight: s.weight, pct: s.pct }));

    // 当日估值分时高低点
    const series = [];
    for (const pt of todayPts) {
      const d = pt.detail && pt.detail[f.id];
      if (d && Number.isFinite(d.pct)) series.push(Number(d.pct));
    }
    const intradayHigh = series.length ? Math.max(...series) : null;
    const intradayLow = series.length ? Math.min(...series) : null;
    const latestPct = series.length ? series[series.length - 1] : est ? est.pct : null;

    // 关键：目标日是「明天」，所以判断基准里的「今天」= 今日估值（净值尚未公布）。
    // 若今日真实净值已出（收盘后较久），则直接用真实值，避免重复计数。
    const realIsToday = last && dayKey(last.ts) === today;
    const todayPct = realIsToday
      ? Number(last.dailyPct)
      : Number.isFinite(latestPct)
        ? Number(latestPct)
        : est && Number.isFinite(est.pct)
          ? Number(est.pct)
          : null;

    const signalPts = pts.slice();
    if (!realIsToday && last && todayPct != null) {
      signalPts.push({
        nav: last.nav * (1 + todayPct / 100),
        dailyPct: todayPct,
        synthetic: true,
      });
    }
    const sigLast = signalPts[signalPts.length - 1] || null;

    const m5 = last ? ma(signalPts, 5) : null;
    const m10 = last ? ma(signalPts, 10) : null;
    const m20 = last ? ma(signalPts, 20) : null;

    const lastRealPct = last && Number.isFinite(last.dailyPct) ? Number(last.dailyPct.toFixed(2)) : null;
    const prevDir = dirOf(todayPct != null ? todayPct : lastRealPct);
    const cum2 = sumPctRange(signalPts, 2);
    const cum3 = sumPctRange(signalPts, 3);
    const cum5 = sumPctRange(signalPts, 5);
    const cum10 = sumPctRange(signalPts, 10);
    const distMa5Pct =
      sigLast && m5 ? Number((((sigLast.nav / m5) - 1) * 100).toFixed(2)) : null;
    const distMa20Pct =
      sigLast && m20 ? Number((((sigLast.nav / m20) - 1) * 100).toFixed(2)) : null;

    const signals = reversalSignals({
      prevPct: lastRealPct,
      cum3,
      distMa5Pct,
      intradayHigh,
      intradayLow,
      latestPct,
      upCount,
      downCount,
    });

    // 默认方向 = 昨日方向；只有反向触发信号才翻转
    let suggestedDir = prevDir === "flat" ? null : prevDir;
    let reversalHit = null;
    if (suggestedDir) {
      const opposing = signals.filter((s) => s.bias !== suggestedDir && s.strength >= 2);
      if (opposing.length) {
        suggestedDir = opposing[0].bias;
        reversalHit = opposing[0];
      }
    }

    // 置信度：顺势 56 起，趋势/广度一致加成，反转降权
    let conf = 55;
    if (suggestedDir && distMa5Pct != null) {
      const trendAgrees =
        suggestedDir === "up" ? distMa5Pct > 0 && (cum5 || 0) > 0 : distMa5Pct < 0 && (cum5 || 0) < 0;
      if (trendAgrees) conf += 5;
    }
    const total = upCount + downCount;
    if (total > 0 && suggestedDir) {
      const breadth = suggestedDir === "up" ? upCount / total : downCount / total;
      if (breadth > 0.65) conf += 3;
      if (breadth < 0.4) conf -= 4;
    }
    if (reversalHit) conf -= 4;
    if (f.id === "ent") conf -= 3;
    conf = Math.max(50, Math.min(72, Math.round(conf)));

    out.funds.push({
      code: f.code,
      id: f.id,
      name: f.name,
      lastReal: last
        ? {
            date: dayKey(last.ts),
            nav: last.nav,
            pct: lastRealPct,
          }
        : null,
      todayPct: todayPct == null ? null : Number(todayPct.toFixed(2)),
      prevDir,
      ma5: m5 != null ? Number(m5.toFixed(4)) : null,
      ma10: m10 != null ? Number(m10.toFixed(4)) : null,
      ma20: m20 != null ? Number(m20.toFixed(4)) : null,
      aboveMa5: sigLast && m5 != null ? sigLast.nav > m5 : null,
      aboveMa10: sigLast && m10 != null ? sigLast.nav > m10 : null,
      distMa5Pct,
      distMa20Pct,
      cum2,
      cum3,
      cum5,
      cum10,
      sum5: cum5,
      sum10: cum10,
      recent,
      todayEstimate: est
        ? {
            pct: est.pct,
            method: est.method,
            baseNav: est.baseNav,
            baseNavDate: est.baseNavDate,
            updatedAt: estDay.updatedAt,
          }
        : null,
      intraday: series.length
        ? {
            highPct: Number(intradayHigh.toFixed(2)),
            lowPct: Number(intradayLow.toFixed(2)),
            latestPct: Number(latestPct.toFixed(2)),
            fadeFromHigh: Number((intradayHigh - latestPct).toFixed(2)),
            n: series.length,
          }
        : null,
      holdingsLive: block
        ? {
            ts: live.ts,
            coveredWeight: block.coveredWeight,
            contribPct: block.contribPct,
            up: upCount,
            down: downCount,
            top,
          }
        : null,
      reversalSignals: signals,
      suggested: suggestedDir
        ? {
            direction: suggestedDir,
            style: reversalHit ? "reversal" : "continuation",
            confidence: conf,
            trigger: reversalHit ? `${reversalHit.key}: ${reversalHit.text}` : null,
          }
        : null,
    });
  }

  console.log(JSON.stringify(out, null, 2));
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
