const fs = require("fs");
const path = require("path");
const { toTencentSymbol, estimateFromHoldings, fetchBatchTencentQuotes } = require("../holdings");

const ROOT = path.resolve(__dirname, "..");

async function text(url, referer, encoding = "utf-8") {
  const r = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", Referer: referer },
    signal: AbortSignal.timeout(15000),
  });
  return new TextDecoder(encoding).decode(Buffer.from(await r.arrayBuffer()));
}

(async () => {
  const store = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "holdings.json"), "utf8"));
  const h = store.sources["013275"];
  if (!h) throw new Error("holdings.json 里没有 013275");

  const quotes = await fetchBatchTencentQuotes(h.holdings.map((x) => toTencentSymbol(x.code)));
  const est = estimateFromHoldings(h, quotes, { scale: 1, equity: 0.95 });

  const q = await text("https://qt.gtimg.cn/q=sh515220,sz399998", "https://gu.qq.com/", "gbk");
  const etf = q.split("\n").find((l) => l.includes("v_sh515220"));
  const p = (etf.match(/="([^"]*)"/) || [])[1].split("~");
  const iopv = Number(p[78]);
  const nav = Number(p[81]);
  const etfPct = Number(p[32]);
  const iopvPct = iopv > 0 && nav > 0 ? (iopv / nav - 1) * 100 : null;
  const beta = 0.95;
  const indexPct = (iopvPct != null ? iopvPct : etfPct) * beta;
  const blend = 0.9;
  const primary = (1 - blend) * est.pct + blend * indexPct;

  const gz = await text("https://fundgz.1234567.com.cn/js/013275.js?rt=" + Date.now(), "https://fund.eastmoney.com/");
  const m = gz.match(/jsonpgz\((.*)\)/);
  const em = m ? JSON.parse(m[1]) : null;

  const out = {
    holdings: {
      n: h.holdings.length,
      sumWeight: h.sumWeight,
      coveredWeight: est.coveredWeight,
      matched: est.matched,
      holdingsPct: est.pct,
    },
    etf: { price: Number(p[3]), etfPct, iopv, nav, iopvPct: iopvPct != null ? +iopvPct.toFixed(4) : null },
    indexPctWithBeta: +indexPct.toFixed(4),
    blendPct: +primary.toFixed(4),
    eastmoneyGz: em ? { gsz: em.gsz, gszzl: em.gszzl, gztime: em.gztime, dwjz: em.dwjz, jzrq: em.jzrq } : null,
    diffVsEastmoney: em && em.gszzl ? +(primary - Number(em.gszzl)).toFixed(4) : null,
    top3: est.top,
  };
  console.log(JSON.stringify(out, null, 2));
})();
