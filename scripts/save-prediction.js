#!/usr/bin/env node
/**
 * 写入一条「猜次日涨跌」预测记录到 data/ai-predictions.json
 *
 * 用法：
 *   node scripts/save-prediction.js --fund 012734 --dir up --conf 62 \
 *     --summary "算力板块放量，趋势向上" \
 *     --reason "收盘站上5/10日均线" --reason "隔夜纳指涨1.8%" \
 *     --source "https://example.com/news"
 *
 * 参数：
 *   --fund       基金代码（012734 / 011513 / 024648 / 014256 / 013275）或 id（ai / nev / mfg / ent / coal），必填
 *   --target     目标交易日 YYYY-MM-DD，缺省自动取下一个工作日
 *   --dir        up / down / flat（也接受 涨 / 跌 / 平）
 *   --conf       置信度 0-100，缺省 55
 *   --summary    一句话结论
 *   --reason    依据（可重复）
 *   --source    信息来源 URL/标题（可重复）
 *   --model     记录模型名，缺省 "opencode"
 *   --strategy  classic（旧版）/ evolved（进化版）/ rule（规则引擎），缺省 classic
 *   --thesis    一句话论点（进化版建议必填）
 *   --invalidation 认错条件：出现什么信号就承认判断错误（进化版建议必填）
 *   --override  裁量类型 event / rotation / oversold / conflict / none（进化版建议必填）
 *
 * 唯一键 = (fundCode, targetDate, strategy)，三套策略各自独立、互不覆盖。
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const FILE = path.join(DATA_DIR, "ai-predictions.json");

const FUND_ID_BY_CODE = {
  "012734": "ai",
  "011513": "nev",
  "024648": "mfg",
  "014256": "ent",
  "013275": "coal",
};
const CODE_BY_FUND_ID = {
  ai: "012734",
  nev: "011513",
  mfg: "024648",
  ent: "014256",
  coal: "013275",
};

function parseArgs(argv) {
  const out = { reasons: [], sources: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "";
    if (key === "reason") out.reasons.push(val);
    else if (key === "source") out.sources.push(val);
    else out[key] = val;
  }
  return out;
}

/** 上海时区的今天 */
function shanghaiToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function nextWeekday(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  do {
    d.setDate(d.getDate() + 1);
  } while (d.getDay() === 0 || d.getDay() === 6);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function normalizeDir(v) {
  const s = String(v || "").toLowerCase();
  if (["up", "涨", "+", "1"].includes(s)) return "up";
  if (["down", "跌", "-", "-1"].includes(s)) return "down";
  if (["flat", "平", "0"].includes(s)) return "flat";
  return null;
}

const STRATEGIES = ["classic", "evolved", "rule"];
const STRATEGY_LABEL = { classic: "旧版", evolved: "进化", rule: "规则" };
const OVERRIDE_TYPES = ["event", "rotation", "oversold", "conflict", "none"];

function normalizeStrategy(v) {
  const s = String(v || "").toLowerCase();
  if (!s) return "classic";
  if (STRATEGIES.includes(s)) return s;
  return null;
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

/** 读「今天」的方向：优先用今日估值（净值未出），否则回退到最近真实净值（取不到返回 null） */
async function prevDirOf(fundId) {
  try {
    const res = await fetch("http://127.0.0.1:5173/api/daily-estimates", {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const j = await res.json();
      const days = (j && j.days) || {};
      const todayKey = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
      const est = days[todayKey] && days[todayKey].funds && days[todayKey].funds[fundId];
      if (est && Number.isFinite(est.pct) && est.pct !== 0) {
        return est.pct > 0 ? "up" : "down";
      }
    }
  } catch {
    // 继续回退
  }
  try {
    const res = await fetch("http://127.0.0.1:5173/api/history", {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const pts = (j.funds && j.funds[fundId] && j.funds[fundId].points) || [];
    const last = pts[pts.length - 1];
    if (!last || !Number.isFinite(last.dailyPct)) return null;
    return last.dailyPct > 0 ? "up" : last.dailyPct < 0 ? "down" : null;
  } catch {
    return null;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawFund = String(args.fund || "").trim();
  const fundCode = CODE_BY_FUND_ID[rawFund] || rawFund;
  const fundId = FUND_ID_BY_CODE[fundCode];
  if (!fundId) {
    console.error(`未知基金：${rawFund}（支持 012734 / 011513 / 024648 / 014256 / 013275）`);
    process.exit(1);
  }

  const direction = normalizeDir(args.dir);
  if (!direction) {
    console.error("--dir 需要 up/down/flat（或 涨/跌/平）");
    process.exit(1);
  }

  const strategy = normalizeStrategy(args.strategy);
  if (!strategy) {
    console.error(`--strategy 需要 classic / evolved / rule（收到 ${args.strategy}）`);
    process.exit(1);
  }

  const overrideType = args.override ? String(args.override).trim().toLowerCase() : null;
  if (overrideType && !OVERRIDE_TYPES.includes(overrideType)) {
    console.error(`--override 需要 ${OVERRIDE_TYPES.join(" / ")}（收到 ${args.override}）`);
    process.exit(1);
  }

  const today = shanghaiToday();
  const targetDate = args.target || nextWeekday(today);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    console.error(`--target 格式应为 YYYY-MM-DD：${targetDate}`);
    process.exit(1);
  }
  if (targetDate <= today) {
    console.error(`目标日 ${targetDate} 必须晚于今天 ${today}`);
    process.exit(1);
  }

  const confidence = Math.max(
    0,
    Math.min(100, Number(args.conf) || 55)
  );

  const record = {
    fundId,
    fundCode,
    predictDate: today,
    targetDate,
    strategy,
    direction,
    confidence,
    summary: String(args.summary || "").trim(),
    reasons: args.reasons.filter(Boolean),
    sources: args.sources.filter(Boolean),
    model: args.model || (strategy === "rule" ? "rule-engine" : "opencode"),
    createdAt: Date.now(),
  };
  const thesis = String(args.thesis || "").trim();
  const invalidation = String(args.invalidation || "").trim();
  if (thesis) record.thesis = thesis;
  if (invalidation) record.invalidation = invalidation;
  if (strategy === "evolved") record.overrideType = overrideType || "none";
  else if (overrideType) record.overrideType = overrideType;

  const store = readStore();
  const before = store.predictions.length;
  store.predictions = store.predictions.filter(
    (p) =>
      !(
        p &&
        p.fundCode === fundCode &&
        p.targetDate === targetDate &&
        (p.strategy || "classic") === strategy
      )
  );
  store.predictions.push(record);
  store.predictions.sort((a, b) =>
    String(a.targetDate).localeCompare(String(b.targetDate))
  );
  store.version = 1;
  store.updatedAt = Date.now();

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
  fs.renameSync(tmp, FILE);

  const action = before === store.predictions.length ? "更新" : "新增";
  console.log(
    `${action} [${STRATEGY_LABEL[strategy]}] ${fundCode} 目标 ${targetDate} -> ${
      { up: "涨", down: "跌", flat: "平" }[direction]
    }（置信 ${confidence}%）`
  );
  console.log(`已写入 ${path.relative(ROOT, FILE)}`);
  return {
    direction,
    confidence,
    fundId,
    reasons: record.reasons,
    strategy,
    targetDate,
    thesis,
    invalidation,
  };
}

async function run() {
  const res = main();
  if (!res) return;
  const { direction, confidence, fundId, reasons, strategy, thesis, invalidation } = res;

  if (strategy === "evolved") {
    if (!thesis) {
      console.warn("⚠ 进化版缺少 --thesis：四问的结论应写成一句话论点。");
    }
    if (!invalidation) {
      console.warn("⚠ 进化版缺少 --invalidation：没有认错条件的判断无法复盘。");
    }
  }

  const prevDir = strategy === "classic" ? await prevDirOf(fundId) : null;
  if (prevDir && direction !== "flat" && direction !== prevDir) {
    const hasTrigger = reasons.some((r) => /反转触发/.test(r));
    if (!hasTrigger) {
      console.warn(
        "⚠ 反转单缺少触发依据：昨天是" +
          (prevDir === "up" ? "涨" : "跌") +
          "，今天要猜" +
          (direction === "up" ? "涨" : "跌") +
          "。方法论要求至少一条 reason 以「反转触发：」开头并写明阈值，否则应改为顺势。"
      );
    } else {
      console.log(
        `反转单已记录触发依据（昨日 ${prevDir === "up" ? "涨" : "跌"} → 猜 ${
          direction === "up" ? "涨" : "跌"
        }）`
      );
    }
  }

  if (confidence > 75) {
    console.warn(`⚠ 置信度 ${confidence}% 超过方法论上限 75%，建议压到 52-68 区间。`);
  }
}

run().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
