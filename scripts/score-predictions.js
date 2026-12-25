#!/usr/bin/env node
/**
 * 预测复盘打分：模型 vs 基线
 *
 * 用法：
 *   node scripts/score-predictions.js              # 全量复盘
 *   node scripts/score-predictions.js --last 30    # 只看最近 30 条已结算
 *   node scripts/score-predictions.js --fund ent   # 只看一只
 *   node scripts/score-predictions.js --strategy evolved  # 只看某一策略
 *   node scripts/score-predictions.js --json       # 输出 JSON（便于二次处理）
 *
 * 输出五块：
 *   1. 总体 / 最近 N 条准确率
 *   2. 分基金
 *   3. 顺势单 vs 反转单（这是判断「是不是在赌反转」的核心）
 *   4. 基线对照：纯惯性、全猜涨、全猜跌——模型必须跑赢纯惯性才算有价值
 *   5. 三策略对照（classic / evolved / rule）+ 同日对比 + 进化版裁量类型分组
 *
 * 不依赖 server.js：净值直接取自天天基金 pingzhongdata。
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const PRED_FILE = path.join(ROOT, "data", "ai-predictions.json");
const CODE_BY_ID = { ai: "012734", nev: "011513", mfg: "024648", ent: "014256", coal: "013275" };
const NAME_BY_ID = { ai: "012734 AI", nev: "011513 新能源车", mfg: "024648 制造升级", ent: "014256 娱乐主题", coal: "013275 煤炭" };

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const onlyFund = opt("fund", null);
const onlyStrategy = opt("strategy", null);
const lastN = Number(opt("last", 0)) || 0;
const asJson = args.includes("--json");
const STRATEGY_NAMES = ["classic", "evolved", "rule"];
const STRATEGY_LABEL = {
  classic: "旧版(classic)",
  evolved: "进化(evolved)",
  rule: "规则(rule)",
};
const OVERRIDE_LABEL = {
  event: "事件驱动",
  rotation: "风格切换",
  oversold: "超跌反弹",
  conflict: "规则冲突",
  none: "跟随基线",
};

function shanghaiDay(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

async function loadHistory(code) {
  const url = `https://fund.eastmoney.com/pingzhongdata/${code}.js`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      Referer: "https://fund.eastmoney.com/",
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`${code} 历史净值 HTTP ${res.status}`);
  const text = await res.text();
  const m = text.match(/Data_netWorthTrend\s*=\s*(\[[\s\S]*?\]);/);
  if (!m) throw new Error(`${code} 历史净值解析失败`);
  const arr = JSON.parse(m[1]);
  return arr
    .filter((it) => it && Number.isFinite(it.x) && Number.isFinite(it.y))
    .map((it) => ({
      date: shanghaiDay(it.x),
      nav: it.y,
      pct: Number.isFinite(it.equityReturn) ? Number(it.equityReturn) : null,
    }));
}

function dirOf(v) {
  if (v == null || !Number.isFinite(v)) return null;
  if (v > 0) return "up";
  if (v < 0) return "down";
  return "flat";
}

function pct(hit, n) {
  return n ? Number(((hit / n) * 100).toFixed(1)) : null;
}

async function main() {
  const raw = fs.readFileSync(PRED_FILE, "utf8").replace(/^\uFEFF/, "");
  const store = JSON.parse(raw);
  const predictions = (store.predictions || []).filter(
    (p) =>
      p &&
      (!onlyFund || p.fundId === onlyFund) &&
      (!onlyStrategy || (p.strategy || "classic") === onlyStrategy)
  );
  if (!predictions.length) {
    console.log("没有预测记录");
    return;
  }

  const ids = [...new Set(predictions.map((p) => p.fundId))];
  const hist = {};
  for (const id of ids) {
    const code = CODE_BY_ID[id];
    if (!code) continue;
    hist[id] = await loadHistory(code);
  }

  // 逐条结算
  const rows = [];
  for (const p of predictions) {
    const series = hist[p.fundId];
    if (!series) continue;
    const i = series.findIndex((x) => x.date === p.targetDate);
    if (i < 0) continue;
    const real = Number.isFinite(series[i].pct)
      ? series[i].pct
      : i > 0
        ? (series[i].nav / series[i - 1].nav - 1) * 100
        : null;
    if (real == null || !Number.isFinite(real)) continue;

    const realDir = dirOf(real);
    const prevPct = i > 0 ? series[i - 1].pct : null;
    const prevDir = dirOf(prevPct);
    rows.push({
      fundId: p.fundId,
      targetDate: p.targetDate,
      strategy: p.strategy || "classic",
      overrideType: p.overrideType || null,
      thesis: p.thesis || null,
      invalidation: p.invalidation || null,
      backfill: !!p.backfill,
      pred: p.direction,
      conf: p.confidence,
      real: Number(real.toFixed(2)),
      realDir,
      prevDir,
      style: prevDir && prevDir !== "flat" ? (p.direction === prevDir ? "continuation" : "reversal") : null,
      hit: p.direction === realDir,
    });
  }

  rows.sort((a, b) => a.targetDate.localeCompare(b.targetDate) || a.fundId.localeCompare(b.fundId));

  if (!rows.length) {
    console.log("没有已结算的预测记录（目标日真实净值可能尚未公布）");
    return;
  }

  const pick = (arr) => (lastN && arr.length > lastN ? arr.slice(-lastN) : arr);
  const scope = pick(rows);
  const perFund = ["ai", "nev", "mfg", "ent", "coal"]
    .filter((id) => ids.includes(id))
    .map((id) => {
      const a = scope.filter((r) => r.fundId === id);
      const hit = a.filter((r) => r.hit).length;
      return { id, n: a.length, hit, p: pct(hit, a.length) };
    });

  const cont = scope.filter((r) => r.style === "continuation");
  const rev = scope.filter((r) => r.style === "reversal");
  const contHit = cont.filter((r) => r.hit).length;
  const revHit = rev.filter((r) => r.hit).length;

  const momentumHit = scope.filter((r) => r.prevDir && r.realDir === r.prevDir).length;
  const upHit = scope.filter((r) => r.realDir === "up").length;

  const totalHit = scope.filter((r) => r.hit).length;
  const stat = (arr) => {
    const hit = arr.filter((r) => r.hit).length;
    return { n: arr.length, hit, p: pct(hit, arr.length) };
  };

  const perStrategy = {};
  for (const s of STRATEGY_NAMES) {
    const arr = scope.filter((r) => r.strategy === s);
    if (arr.length) perStrategy[s] = stat(arr);
  }

  // 三策略齐全的目标日：同一天同一批基金上的公平对比
  const datesByStrategy = new Map();
  for (const r of scope) {
    if (!datesByStrategy.has(r.strategy)) datesByStrategy.set(r.strategy, new Set());
    datesByStrategy.get(r.strategy).add(r.targetDate);
  }
  const allStrategies = STRATEGY_NAMES.filter((s) => datesByStrategy.has(s));
  let commonDates = [];
  if (allStrategies.length >= 2) {
    commonDates = [...datesByStrategy.get(allStrategies[0])].filter((d) =>
      allStrategies.every((s) => datesByStrategy.get(s).has(d))
    );
  }
  const commonSet = new Set(commonDates);
  const common = {};
  if (commonDates.length) {
    for (const s of allStrategies) {
      common[s] = stat(scope.filter((r) => r.strategy === s && commonSet.has(r.targetDate)));
    }
  }

  const overrideTypes = {};
  for (const r of scope) {
    if (r.strategy !== "evolved" || !r.overrideType) continue;
    if (!overrideTypes[r.overrideType]) overrideTypes[r.overrideType] = [];
    overrideTypes[r.overrideType].push(r);
  }
  const overrideStats = {};
  for (const [k, arr] of Object.entries(overrideTypes)) overrideStats[k] = stat(arr);

  const summary = {
    n: scope.length,
    hit: totalHit,
    p: pct(totalHit, scope.length),
    perFund,
    continuation: { n: cont.length, hit: contHit, p: pct(contHit, cont.length) },
    reversal: { n: rev.length, hit: revHit, p: pct(revHit, rev.length) },
    reversalShare: scope.length ? Number(((rev.length / scope.length) * 100).toFixed(1)) : null,
    baseline: {
      momentum: { n: scope.length, hit: momentumHit, p: pct(momentumHit, scope.length) },
      alwaysUp: { n: scope.length, hit: upHit, p: pct(upHit, scope.length) },
      alwaysDown: { n: scope.length, hit: scope.length - upHit, p: pct(scope.length - upHit, scope.length) },
    },
    edgeVsMomentum: pct(totalHit, scope.length) != null ? Number((pct(totalHit, scope.length) - pct(momentumHit, scope.length)).toFixed(1)) : null,
    perStrategy,
    commonDates,
    common,
    overrideTypes: overrideStats,
  };

  if (asJson) {
    console.log(JSON.stringify({ ...summary, rows }, null, 2));
    return;
  }

  const bar = (v) => (v == null ? "  --" : `${String(v).padStart(5)}%`);

  console.log(`\n=== 预测复盘  ${scope[0].targetDate} ~ ${scope[scope.length - 1].targetDate}  ${scope.length} 条已结算 ===`);
  console.log(`模型准确率          ${bar(summary.p)}   (${totalHit}/${scope.length})`);
  console.log(`纯惯性基线(跟昨日)  ${bar(summary.baseline.momentum.p)}   (${momentumHit}/${scope.length})`);
  console.log(`全猜涨基线          ${bar(summary.baseline.alwaysUp.p)}   (${upHit}/${scope.length})`);
  console.log(`全猜跌基线          ${bar(summary.baseline.alwaysDown.p)}`);
  console.log(`相对纯惯性          ${summary.edgeVsMomentum >= 0 ? "+" : ""}${summary.edgeVsMomentum}pp`);

  if (Object.keys(summary.perStrategy).length) {
    console.log("\n-- 三策略对照 --");
    for (const s of STRATEGY_NAMES) {
      const v = summary.perStrategy[s];
      if (!v) continue;
      console.log(`${STRATEGY_LABEL[s].padEnd(16)} ${bar(v.p)}  ${v.hit}/${v.n}`);
    }
    if (summary.commonDates.length) {
      console.log(
        `  [同日对比 ${summary.commonDates[0]} ~ ${
          summary.commonDates[summary.commonDates.length - 1]
        }，${summary.commonDates.length} 天]`
      );
      for (const s of STRATEGY_NAMES) {
        const v = summary.common[s];
        if (!v) continue;
        console.log(`  ${STRATEGY_LABEL[s].padEnd(14)} ${bar(v.p)}  ${v.hit}/${v.n}`);
      }
    }
    const ovKeys = Object.keys(summary.overrideTypes);
    if (ovKeys.length) {
      console.log("\n-- 进化版裁量类型 --");
      for (const k of ovKeys) {
        const v = summary.overrideTypes[k];
        const label = `${OVERRIDE_LABEL[k] || k}(${k})`;
        console.log(`${label.padEnd(20)} ${bar(v.p)}  ${v.hit}/${v.n}`);
      }
    }
  }

  console.log("\n-- 顺势 vs 反转 --");
  console.log(`顺势单  ${bar(summary.continuation.p)}  ${summary.continuation.hit}/${summary.continuation.n}`);
  console.log(`反转单  ${bar(summary.reversal.p)}  ${summary.reversal.hit}/${summary.reversal.n}   占全部 ${summary.reversalShare}%`);

  console.log("\n-- 分基金 --");
  for (const f of perFund) {
    console.log(`${(NAME_BY_ID[f.id] || f.id).padEnd(18)} ${bar(f.p)}  ${f.hit}/${f.n}`);
  }

  const tail = scope.slice(-12);
  console.log("\n-- 最近 12 条 --");
  for (const r of tail) {
    const tag = r.hit ? "✓" : "✗";
    const style = r.style === "reversal" ? "反转" : r.style === "continuation" ? "顺势" : "  - ";
    const sLabel = { classic: "旧", evolved: "进", rule: "规" }[r.strategy] || "?";
    console.log(
      `  ${r.targetDate}  ${r.fundId.padEnd(3)} [${sLabel}] 猜${r.pred === "up" ? "涨" : "跌"}(${r.conf}%)  ${style}  实际 ${r.real > 0 ? "+" : ""}${r.real}%  ${tag}${
        r.backfill ? " [补录]" : ""
      }`
    );
  }

  const worst = perFund.filter((f) => f.n >= 5).sort((a, b) => (a.p || 0) - (b.p || 0))[0];
  if (worst && worst.p < 50) {
    console.log(`\n提示：${NAME_BY_ID[worst.id] || worst.id} 只有 ${worst.p}%（${worst.hit}/${worst.n}），低于抛硬币。`);
  }
  if (summary.edgeVsMomentum != null && summary.edgeVsMomentum < 0) {
    console.log("提示：模型跑输纯惯性基线，说明方向判断在拖后腿，优先收紧反转单。");
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
