#!/usr/bin/env node
/**
 * 规则策略自动预测（不依赖模型）
 *
 * 每天 14:45 由 Windows 计划任务触发，复用 guess-context.js 的 suggested
 * （方向 / 置信度 / 信号）写入 data/ai-predictions.json，strategy = "rule"。
 *
 * 用法：
 *   node scripts/rule-predict.js           # 正常执行（交易日 14:30 后，幂等）
 *   node scripts/rule-predict.js --force   # 允许 14:30 前手动执行，并刷新当日已有规则预测
 *   node scripts/rule-predict.js --dry     # 只打印，不写文件
 *
 * 守卫：
 *   1. 周末跳过（--force 也不覆盖）
 *   2. 今日无任何行情/估值数据视为休市，跳过（--force 也不覆盖）
 *   3. 上海时间 14:30 前跳过（--force 可跳过）
 *   4. 同一目标日已有 rule 记录时跳过（--force 可覆盖）
 */
const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const FILE = path.join(ROOT, "data", "ai-predictions.json");
const CONTEXT_SCRIPT = path.join(__dirname, "guess-context.js");

const argv = process.argv.slice(2);
const FORCE = argv.includes("--force");
const DRY = argv.includes("--dry");

const FUND_NAME = {
  ai: "012734 AI",
  nev: "011513 新能源车",
  mfg: "024648 制造升级",
  ent: "014256 娱乐主题",
  coal: "013275 煤炭",
};
const DIR_TEXT = { up: "涨", down: "跌", flat: "平" };

function shanghaiParts() {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date())) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

function readStore() {
  try {
    if (!fs.existsSync(FILE)) return { version: 1, predictions: [] };
    const raw = fs.readFileSync(FILE, "utf8").replace(/^\uFEFF/, "");
    const d = JSON.parse(raw);
    if (!d || !Array.isArray(d.predictions)) return { version: 1, predictions: [] };
    return d;
  } catch {
    return { version: 1, predictions: [] };
  }
}

function writeStore(store) {
  store.version = 1;
  store.updatedAt = Date.now();
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, FILE);
}

function loadContext() {
  try {
    return JSON.parse(
      execFileSync(process.execPath, [CONTEXT_SCRIPT], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 180000,
      })
    );
  } catch (e) {
    return { error: e.message || String(e) };
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadContextWithRetry() {
  let ctx = loadContext();
  if (ctx && !ctx.error) return ctx;
  // 服务可能没启动：尝试拉起 server.js 后重试一次
  try {
    const child = spawn(process.execPath, ["server.js"], {
      cwd: ROOT,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    await sleep(3500);
  } catch {
    // 忽略，下面重试会给出真实错误
  }
  ctx = loadContext();
  if (ctx && !ctx.error) return ctx;
  throw new Error(`guess-context 执行失败：${(ctx && ctx.error) || "unknown"}`);
}

function fmtPct(v) {
  if (v == null || !Number.isFinite(Number(v))) return "--";
  const n = Number(v);
  return `${n > 0 ? "+" : ""}${n.toFixed(2)}%`;
}

function buildRecord(fund, today, targetDate) {
  const s = fund.suggested;
  const dir = s && s.direction ? s.direction : fund.prevDir;
  if (!dir) return null;
  const style = s ? s.style : "continuation";
  const confidence = s && Number.isFinite(s.confidence) ? s.confidence : 50;

  const hl = fund.holdingsLive;
  const intra = fund.intraday;
  const reasons = [];

  if (style === "reversal" && s && s.trigger) {
    reasons.push(`反转触发：${s.trigger}`);
  } else {
    reasons.push(
      `默认顺势：${fund.prevDir === "up" ? "涨" : fund.prevDir === "down" ? "跌" : "平"}方向未命中强度≥2的反转信号`
    );
  }
  reasons.push(
    `规则读数：今日估值 ${fmtPct(fund.todayPct)}，持仓 ${
      hl ? `${hl.up} 涨 / ${hl.down} 跌（加权 ${fmtPct(hl.contribPct)}）` : "不可用"
    }`
  );
  reasons.push(
    `趋势读数：偏离 MA5 ${fmtPct(fund.distMa5Pct)}、MA20 ${fmtPct(
      fund.distMa20Pct
    )}；近3日 ${fmtPct(fund.cum3)}、近5日 ${fmtPct(fund.cum5)}${
      intra
        ? `；日内自高点回撤 ${intra.fadeFromHigh != null ? intra.fadeFromHigh.toFixed(2) : "--"}pp`
        : ""
    }`
  );
  const sigs = (fund.reversalSignals || []).map((x) => `${x.key}(${x.bias})`);
  if (sigs.length) reasons.push(`命中信号：${sigs.join("、")}`);

  const triggerKey = style === "reversal" && s && s.trigger ? String(s.trigger).split(":")[0] : null;
  const summary =
    style === "reversal"
      ? `规则引擎：反转（${triggerKey || "信号"}）`
      : "规则引擎：顺势（无强反转信号）";

  return {
    fundId: fund.id,
    fundCode: fund.code,
    predictDate: today,
    targetDate,
    strategy: "rule",
    direction: dir,
    confidence,
    summary,
    reasons,
    sources: ["rule-engine:scripts/guess-context.js"],
    model: "rule-engine",
    overrideType: "none",
    ruleStyle: style,
    ruleTrigger: (s && s.trigger) || null,
    createdAt: Date.now(),
  };
}

async function main() {
  const { date: today, time } = shanghaiParts();
  const weekday = new Date(`${today}T12:00:00+08:00`).getUTCDay();

  if (weekday === 0 || weekday === 6) {
    console.log(`[rule-predict] ${today} 是周末，跳过。`);
    return;
  }
  if (!FORCE && time < "14:30") {
    console.log(`[rule-predict] 当前 ${today} ${time}，未到 14:30 盘中窗口，跳过（--force 可强制执行）。`);
    return;
  }

  const ctx = await loadContextWithRetry();
  const funds = ctx.funds || [];
  const targetDate = ctx.targetDate;
  if (!targetDate) throw new Error("guess-context 未返回 targetDate");

  const hasData = funds.filter(
    (f) => f.todayPct != null || (f.intraday && f.intraday.n > 0)
  ).length;
  if (hasData < 2) {
    console.log(`[rule-predict] ${today} 仅有 ${hasData} 只基金有行情，疑似休市，跳过。`);
    return;
  }

  const store = readStore();
  const existing = store.predictions.filter(
    (p) => p && p.strategy === "rule" && p.targetDate === targetDate
  );
  if (!FORCE && existing.length) {
    console.log(
      `[rule-predict] 目标 ${targetDate} 已有 ${existing.length} 条规则预测（${today}），跳过（--force 可刷新）。`
    );
    return;
  }

  const records = [];
  for (const f of funds) {
    const rec = buildRecord(f, today, targetDate);
    if (!rec) {
      console.warn(`[rule-predict] ${f.code} 无 suggested / prevDir，跳过`);
      continue;
    }
    records.push(rec);
  }
  if (!records.length) {
    console.log("[rule-predict] 没有可写入的记录。");
    return;
  }

  console.log(
    `[rule-predict] ${DRY ? "DRY-RUN" : "写入"} 目标 ${targetDate}（预测日 ${today} ${time}）`
  );
  for (const r of records) {
    console.log(
      `  ${(FUND_NAME[r.fundId] || r.fundCode).padEnd(16)} ${DIR_TEXT[r.direction]} ${
        r.confidence
      }%  ${r.summary}`
    );
  }

  if (DRY) return;

  store.predictions = store.predictions.filter(
    (p) => !(p && p.strategy === "rule" && p.targetDate === targetDate)
  );
  store.predictions.push(...records);
  store.predictions.sort((a, b) =>
    String(a.targetDate).localeCompare(String(b.targetDate))
  );
  writeStore(store);
  console.log(`[rule-predict] 已写入 ${path.relative(ROOT, FILE)}，共 ${records.length} 条。`);
}

main().catch((e) => {
  console.error(`[rule-predict] 失败：${e.message || e}`);
  process.exit(1);
});
