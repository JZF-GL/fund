/**
 * 诊断：持仓加权估值 vs 真实净值的逐日偏差
 *
 * 用法：
 *   node scripts/diag-holdings-fit.js              # 当前缓存持仓
 *   node scripts/diag-holdings-fit.js --refresh    # 重新拉取持仓后再算
 *   node scripts/diag-holdings-fit.js --fund mfg   # 只看一只
 *
 * 输出：逐日 est / real / diff，以及 MAE、|diff|>1pp 的天数。
 */
const fs = require("fs");
const path = require("path");
const { fetchHoldingsFromEastmoney } = require("../holdings.js");

const DATA_DIR = path.join(__dirname, "..", "data");
const FUNDS = {
  ai: { code: "012734", src: "159819", equity: 1, scale: 0.95 },
  nev: { code: "011513", src: "011513", equity: 0.9156, scale: 1 },
  mfg: { code: "024648", src: "024648", equity: 0.9349, scale: 1 },
  ent: { code: "014256", src: "014256", equity: 0.9388, scale: 1 },
};

function sym(code) {
  if (/^6/.test(code)) return "sh" + code;
  if (/^[03]/.test(code)) return "sz" + code;
  return "bj" + code;
}

async function loadHistory(code) {
  const url = `https://fund.eastmoney.com/pingzhongdata/${code}.js`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: "https://fund.eastmoney.com/" },
  });
  const text = await res.text();
  const m = text.match(/Data_netWorthTrend\s*=\s*(\[[\s\S]*?\]);/);
  const arr = JSON.parse(m[1]);
  return arr.map((it) => ({
    d: new Date(it.x + 8 * 3600 * 1000).toISOString().slice(0, 10),
    nav: it.y,
    pct: it.equityReturn,
  }));
}

async function kline(code) {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym(code)},day,,,160,qfq`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Referer: "https://gu.qq.com/" } });
  const j = JSON.parse(new TextDecoder("utf-8").decode(await res.bytes()));
  const node = j.data[sym(code)];
  const arr = node.qfqday || node.day;
  const out = {};
  for (let i = 1; i < arr.length; i++) out[arr[i][0]] = (arr[i][2] / arr[i - 1][2] - 1) * 100;
  return out;
}

function estimate(holdings, px, date, equity, scale) {
  let covered = 0;
  let contrib = 0;
  for (const it of holdings) {
    const v = px[it.code] && px[it.code][date];
    if (!Number.isFinite(v)) continue;
    covered += it.weight;
    contrib += (it.weight / 100) * v;
  }
  if (covered <= 0) return null;
  const coveredFrac = covered / 100;
  const avg = contrib / coveredFrac;
  const eq = equity != null ? equity : Math.min(1, coveredFrac);
  const residual = Math.max(0, eq - coveredFrac);
  return (contrib + residual * avg) * scale;
}

async function main() {
  const args = process.argv.slice(2);
  const refresh = args.includes("--refresh");
  const onlyFund = args.includes("--fund") ? args[args.indexOf("--fund") + 1] : null;

  const cache = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "holdings.json"), "utf8"));
  const summary = [];

  for (const [id, cfg] of Object.entries(FUNDS)) {
    if (onlyFund && onlyFund !== id) continue;
    let payload = cache.sources[cfg.src];
    if (refresh) payload = await fetchHoldingsFromEastmoney(cfg.src);

    const px = {};
    for (const it of payload.holdings) px[it.code] = await kline(it.code);

    const nav = await loadHistory(cfg.code);
    const rows = [];
    for (let i = 1; i < nav.length; i++) {
      if (nav[i].pct == null) continue;
      const e = estimate(payload.holdings, px, nav[i].d, cfg.equity, cfg.scale);
      if (e == null) continue;
      rows.push({ d: nav[i].d, est: +e.toFixed(2), real: nav[i].pct, diff: +(e - nav[i].pct).toFixed(2) });
    }
    const tail = rows.slice(-22);
    const mae = +(tail.reduce((a, r) => a + Math.abs(r.diff), 0) / tail.length).toFixed(2);
    const over1 = tail.filter((r) => Math.abs(r.diff) > 1).length;
    summary.push({ id, n: payload.holdings.length, sum: payload.sumWeight, mae22: mae, over1, rows: tail });
  }

  for (const s of summary) {
    console.log(`\n== ${s.id}  持仓 ${s.n} 只 / 合计 ${s.sum}%  MAE ${s.mae22}pp  |偏差|>1pp ${s.over1}/${s.rows.length}`);
    for (const r of s.rows) {
      const flag = Math.abs(r.diff) > 1 ? "  <<<" : "";
      console.log(`  ${r.d}  est ${String(r.est).padStart(6)}  real ${String(r.real).padStart(6)}  diff ${String(r.diff).padStart(6)}${flag}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
