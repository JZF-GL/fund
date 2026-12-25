const COUNTDOWN_MS = 500;
const FALLBACK_MS = 3 * 60 * 1000;

const FUNDS = [
  {
    id: "ai",
    name: "易方达人工智能ETF联接C",
    code: "012734",
    refName: "人工智能ETF易方达 159819",
    colorVar: "--line-1",
    lastNav: 2.0737,
    lastNavDate: "2026-09-22",
  },
  {
    id: "nev",
    name: "天弘中证新能源汽车指数C",
    code: "011513",
    refName: "中证新能源汽车指数 930997",
    colorVar: "--line-2",
    lastNav: 1.0172,
    lastNavDate: "2026-09-22",
  },
  {
    id: "mfg",
    name: "中欧制造升级混合发起C",
    code: "024648",
    refName: "主动管理 · 汽车零部件/制造升级",
    colorVar: "--line-3",
    lastNav: 1.0079,
    lastNavDate: "2026-11-16",
  },
  {
    id: "ent",
    name: "富国中证娱乐主题指数增强(LOF)C",
    code: "014256",
    refName: "中证娱乐主题指数增强 · 161036",
    colorVar: "--line-4",
    lastNav: 0.6387,
    lastNavDate: "2026-11-16",
  },
  {
    id: "coal",
    name: "富国中证煤炭指数(LOF)C",
    code: "013275",
    refName: "中证煤炭指数 399998 · 煤炭ETF 515220",
    colorVar: "--line-5",
    lastNav: 2.085,
    lastNavDate: "2026-12-02",
  },
];

function cssVar(name, fallback = "#6b4c9a") {
  const v = getComputedStyle(document.body).getPropertyValue(name).trim();
  return v || fallback;
}

function fundColor(fund) {
  return cssVar(fund.colorVar || "--line-1");
}

const state = {
  points: [],
  updatedAt: null,
  chart: null,
  countdownTimer: null,
  fallbackTimer: null,
  holdingsTimer: null,
  holdingsLive: null,
  nextAt: Date.now() + FALLBACK_MS,
  status: null,
  dayKey: dayKeyOf(Date.now()),
  liveDay: null,
  viewDate: dayKeyOf(Date.now()),
  days: [],
  es: null,
  connected: false,
  lastPushAt: null,
  hist: null,
  histRange: 30,
  histCharts: {},
  activeFundId: FUNDS[0].id,
  dailyEstimates: null,
  compareChart: null,
  compareRange: 30,
  compareMode: "pct",
  guess: null,
  guessMonth: null,
};

function isMarketView() {
  return false;
}

function activeFund() {
  return FUNDS.find((f) => f.id === state.activeFundId) || FUNDS[0];
}

function setActiveFund(id) {
  if (!FUNDS.some((f) => f.id === id) || id === state.activeFundId) return;
  state.activeFundId = id;
  renderFundTabs();
  applyViewVisibility();
  renderLegend();
  renderAll();
  updateHistoryCharts();
  if (state.holdingsLive) renderHoldings(state.holdingsLive);
  updateCompareChart();
  refreshGuess();
  requestAnimationFrame(() => {
    if (state.chart) state.chart.resize();
    Object.values(state.histCharts).forEach((c) => c && c.resize());
    if (state.compareChart) state.compareChart.resize();
  });
}

function applyViewVisibility() {
  // 大盘页已关闭，始终显示基金相关区块
}

function renderFundTabs() {
  const el = $("#fundTabs");
  if (!el) return;
  el.innerHTML = FUNDS.map((f) => {
    const active = f.id === state.activeFundId ? " active" : "";
    return `<button type="button" class="fund-tab${active}" data-fund="${f.id}">
      <span class="ft-name">${f.name}</span>
      <span class="ft-code">${f.code} · ${f.refName}</span>
    </button>`;
  }).join("");
}

function bindFundTabs() {
  const el = $("#fundTabs");
  if (!el) return;
  el.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".fund-tab");
    if (!btn) return;
    setActiveFund(btn.dataset.fund);
  });
}

function $(sel) {
  return document.querySelector(sel);
}

function p2(n) {
  return String(n).padStart(2, "0");
}

function dayKeyOf(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

// 以今天为起点前后平移 n 个工作日（周一~周五），n 为负表示往前
function shiftWorkdays(ts, n) {
  const d = new Date(ts);
  let left = Math.abs(n);
  const step = n < 0 ? -1 : 1;
  while (left > 0) {
    d.setDate(d.getDate() + step);
    const wd = d.getDay();
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return d;
}

function formatTime(ts) {
  const d = new Date(ts);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

function sessionRangeOf(ts) {
  const d = new Date(ts);
  const start = new Date(d);
  start.setHours(9, 30, 0, 0);
  const end = new Date(d);
  end.setHours(15, 0, 0, 0);
  return { start: start.getTime(), end: end.getTime() };
}

function inSession(ts) {
  const { start, end } = sessionRangeOf(ts);
  if (ts < start || ts > end) return false;
  // 午休 11:30–13:00 不交易
  const d = new Date(ts);
  const mins = d.getHours() * 60 + d.getMinutes();
  return mins <= 11 * 60 + 30 || mins >= 13 * 60;
}

function formatPct(v) {
  if (v == null || Number.isNaN(v)) return "--";
  const sign = v > 0 ? "+" : "";
  return `${sign}${Number(v).toFixed(2)}%`;
}

function formatPctAbs(v) {
  if (v == null || Number.isNaN(v)) return "--";
  return `${Math.abs(Number(v)).toFixed(2)}%`;
}

function textClass(v) {
  if (v == null || Number.isNaN(v) || Math.abs(v) < 0.00001) return "";
  return v > 0 ? "up-text" : "down-text";
}

function changeClass(v) {
  if (v == null || Number.isNaN(v) || Math.abs(v) < 0.00001) return "flat";
  return v > 0 ? "up" : "down";
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function lastPoint() {
  // 卡片始终展示「今天」的最新数据，与图表回看的日期解耦
  const today = dayKeyOf(Date.now());
  if (state.liveDay && state.liveDay.date === today) {
    const pts = Array.isArray(state.liveDay.points) ? state.liveDay.points : [];
    return pts[pts.length - 1] || null;
  }
  return state.points[state.points.length - 1] || null;
}

function isReplaying() {
  return state.viewDate !== dayKeyOf(Date.now());
}

function applyDay(day) {
  if (!day) return;
  const today = dayKeyOf(Date.now());
  const key = day.date || dayKeyOf(day.updatedAt || Date.now());
  // 今天的实时数据永远缓存一份，供「回到今天」即时展示
  if (key === today) state.liveDay = day;
  // 只有正在看的日期才覆盖画面，回看历史时不被实时推送打断
  if (state.viewDate === key) {
    state.dayKey = key;
    state.points = Array.isArray(day.points) ? day.points : [];
    if (day.updatedAt) state.updatedAt = day.updatedAt;
  }
}

function applyStatus(status) {
  if (!status) return;
  state.status = status;
  const c = status.collector || {};
  if (c.nextAt) state.nextAt = c.nextAt;

  if (!state.connected) {
    setStatus("实时连接断开，等待重连...", false);
    return;
  }

  if (c.lastOk === true) {
    setStatus(`实时推送 · 后端已采集 ${c.lastAtLabel || "--"}`, true);
  } else if (c.lastError === "非交易时段") {
    setStatus("实时连接正常 · 非交易时段", true);
  } else if (c.lastError) {
    setStatus(`实时连接 · ${c.lastError}`, false);
  } else {
    setStatus("实时连接正常 · 等待首次采集", true);
  }
}

function fmtNav(v) {
  if (v == null || Number.isNaN(Number(v))) return "--";
  return Number(v).toFixed(4);
}

function prevWorkdayActual(fundId) {
  if (!state.hist || !state.hist.funds || !state.hist.funds[fundId]) return null;
  const pts = state.hist.funds[fundId].points || [];
  if (!pts.length) return null;
  const today = dayKeyOf(Date.now());
  // 取严格早于今天的最后一个交易日
  for (let i = pts.length - 1; i >= 0; i--) {
    const key = dayKeyOf(pts[i].ts);
    if (key < today) {
      return { date: key, ...pts[i] };
    }
  }
  return null;
}

function prevWorkdaySystem(fundId, dateKey) {
  if (!dateKey || !state.dailyEstimates || !state.dailyEstimates.days) return null;
  const day = state.dailyEstimates.days[dateKey];
  if (!day || !day.funds) return null;
  return day.funds[fundId] || null;
}

function renderCards() {
  const root = $("#cards");
  const last = lastPoint();
  const fund = activeFund();
  const pct = last ? last.values[fund.id] : null;
  const detail = last && last.detail ? last.detail[fund.id] : null;
  const nav =
    detail && detail.estNav != null
      ? detail.estNav
      : pct != null
        ? Number((fund.lastNav * (1 + pct / 100)).toFixed(4))
        : null;

  const methodLabel =
    (detail && detail.methodLabel) ||
    (detail && detail.method === "holdings" ? "持仓加权主估值" : detail && detail.method === "index" ? "指数/ETF参考" : "估值");
  const hm = detail && detail.holdingsMeta;
  const holdingsLine = hm
    ? `持仓源 ${hm.holdingsCode} · ${hm.matched}/${hm.total} 只 · 覆盖 ${hm.coveredWeight}%（主估值）`
    : "无持仓数据，已回退指数/ETF";
  const compare =
    detail && detail.holdingsPct != null && detail.indexPct != null
      ? `<div class="meta-item">
          <div class="meta-label">持仓(主) / 指数(参考)</div>
          <div class="meta-value">${formatPct(detail.holdingsPct)} / ${formatPct(detail.indexPct)}</div>
        </div>`
      : detail && detail.indexPct != null
        ? `<div class="meta-item">
            <div class="meta-label">指数/ETF涨幅</div>
            <div class="meta-value">${formatPct(detail.indexPct)}</div>
          </div>`
        : "";

  const prevAct = prevWorkdayActual(fund.id);
  const prevSys = prevWorkdaySystem(fund.id, prevAct && prevAct.date);
  const prevActHtml = prevAct
    ? `<div class="meta-item">
        <div class="meta-label">前日真实(${prevAct.date})</div>
        <div class="meta-value">${fmtNav(prevAct.nav)} <span class="${textClass(prevAct.dailyPct)}">${formatPct(prevAct.dailyPct)}</span></div>
      </div>`
    : `<div class="meta-item">
        <div class="meta-label">前日真实</div>
        <div class="meta-value">--</div>
      </div>`;
  const prevSysHtml = prevSys
    ? `<div class="meta-item">
        <div class="meta-label">前日系统(${prevAct ? prevAct.date : ""})</div>
        <div class="meta-value">${fmtNav(prevSys.estNav)} <span class="${textClass(prevSys.pct)}">${formatPct(prevSys.pct)}</span></div>
      </div>`
    : `<div class="meta-item">
        <div class="meta-label">前日系统</div>
        <div class="meta-value">--</div>
      </div>`;

  root.innerHTML = `
    <article class="card">
      <div class="card-top">
        <div>
          <div class="card-name">${fund.name}</div>
          <div class="card-code">${fund.code} · ${fund.refName}</div>
        </div>
        <span class="badge">${methodLabel}${state.connected ? " · SSE" : ""}</span>
      </div>
      <div class="change ${changeClass(pct)}">${formatPct(pct)}</div>
      <div class="meta">
        ${prevActHtml}
        ${prevSysHtml}
        <div class="meta-item">
          <div class="meta-label">当前估算净值</div>
          <div class="meta-value">${nav != null ? nav : "--"}</div>
        </div>
        <div class="meta-item">
          <div class="meta-label">参考最新净值</div>
          <div class="meta-value">${fund.lastNav.toFixed(4)} <span style="color:var(--muted);font-size:12px">(${fund.lastNavDate})</span></div>
        </div>
        ${compare}
        <div class="meta-item">
          <div class="meta-label">记录时间</div>
          <div class="meta-value">${last ? last.timeLabel : "--"}</div>
        </div>
        <div class="meta-item" style="grid-column:1/-1">
          <div class="meta-label">天天基金持仓</div>
          <div class="meta-value" style="font-size:13px;color:var(--muted)">${holdingsLine}</div>
        </div>
      </div>
      </article>`;
}

function renderLegend() {
  if (!$("#legend")) return;
  const fund = activeFund();
  $("#legend").innerHTML = `<span><i style="background:${fundColor(fund)}"></i>${fund.name}</span>`;
}

function sliceHistory(points) {
  if (!Array.isArray(points)) return [];
  const range = state.histRange;
  if (!range) return points;
  const cutoff = Date.now() - range * 24 * 60 * 60 * 1000;
  return points.filter((p) => p.ts >= cutoff);
}

function renderHistoryChart(chart, fund, points) {
  if (!chart) return;
  const sliced = points.length ? sliceHistory(points) : [];
  if (sliced.length < 2) {
    chart.clear();
    return;
  }

  // 以当前区间起点净值为 0%
  const base = sliced[0].nav;
  const dates = sliced.map((p) => {
    const d = new Date(p.ts);
    const p2 = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  });
  const seriesData = sliced.map((p) =>
    base > 0 ? Number((((p.nav / base) - 1) * 100).toFixed(4)) : null
  );

  // MA10 / MA20 用完整历史计算（区间起点前也需要预热），再换算成同一「区间累计」坐标
  const startIdx = Math.max(0, points.indexOf(sliced[0]));
  const prefix = [0];
  for (const p of points) {
    const nav = Number(p.nav);
    prefix.push(prefix[prefix.length - 1] + (Number.isFinite(nav) ? nav : 0));
  }
  const buildMa = (n) =>
    sliced.map((_, i) => {
      const fi = startIdx + i;
      if (fi < n - 1 || !(base > 0)) return null;
      const ma = (prefix[fi + 1] - prefix[fi + 1 - n]) / n;
      return Number((((ma / base) - 1) * 100).toFixed(4));
    });
  const ma10Data = buildMa(10);
  const ma20Data = buildMa(20);

  const ret = seriesData[seriesData.length - 1];
  const titleEl = document.getElementById(`histTitle-${fund.id}`);
  if (titleEl) {
    titleEl.innerHTML =
      `${fund.name} <span class="${textClass(ret)}" style="font-weight:700;margin-left:8px">${formatPct(ret)}</span>` +
      `<span class="ma-legend"><i style="background:${cssVar("--ma-10")}"></i>MA10</span>` +
      `<span class="ma-legend"><i style="background:${cssVar("--ma-20")}"></i>MA20</span>`;
  }

  chart.setOption(
    {
      backgroundColor: "transparent",
      grid: { left: 48, right: 16, top: 24, bottom: 36 },
      tooltip: {
        trigger: "axis",
        backgroundColor: "rgba(23,29,36,0.96)",
        borderColor: "#2a3441",
        textStyle: { color: "#e7edf3" },
        formatter: (params) => {
          if (!params || !params.length) return "";
          const main = params.find((p) => p.seriesName === "区间累计涨幅") || params[0];
          const dateStr = main.axisValue;
          const idx = main.dataIndex;
          const row = sliced[idx];
          const lines = [`<div style="margin-bottom:4px">${dateStr}</div>`];
          if (row) {
            lines.push(`单位净值：${row.nav}`);
            if (row.dailyPct != null) lines.push(`日涨幅：${formatPct(row.dailyPct)}`);
            // 该日收盘买入、持有到最新收盘（通常是昨天）的涨跌幅
            const lastRow = sliced[sliced.length - 1];
            if (lastRow && idx < sliced.length - 1 && row.nav > 0) {
              const hold = (lastRow.nav / row.nav - 1) * 100;
              const lastLabel = dates[dates.length - 1].slice(5);
              lines.push(
                `持有至 ${lastLabel}：<span class="${textClass(hold)}">${formatPct(hold)}</span>`
              );
            }
          }
          lines.push(`区间累计：${formatPct(main.value)}`);
          const ma10 = params.find((p) => p.seriesName === "MA10");
          const ma20 = params.find((p) => p.seriesName === "MA20");
          if (ma10 && ma10.value != null) {
            lines.push(`<span style="color:${cssVar("--ma-10")}">MA10：${formatPct(ma10.value)}</span>`);
          }
          if (ma20 && ma20.value != null) {
            lines.push(`<span style="color:${cssVar("--ma-20")}">MA20：${formatPct(ma20.value)}</span>`);
          }
          return lines.join("<br/>");
        },
      },
      xAxis: {
        type: "category",
        data: dates,
        boundaryGap: false,
        axisLine: { lineStyle: { color: "#2a3441" } },
        axisLabel: {
          color: "#8b98a5",
          formatter: (value) => value.slice(5),
          hideOverlap: true,
        },
        splitLine: { show: false },
      },
      yAxis: {
        type: "value",
        scale: true,
        // 强制包含 0 轴
        min: (value) => Math.min(0, Math.floor(value.min)),
        max: (value) => Math.max(0, Math.ceil(value.max)),
        axisLabel: { color: "#8b98a5", formatter: "{value}%" },
        splitLine: { lineStyle: { color: "#2a3441", type: "dashed" } },
      },
      series: [
        {
          name: "区间累计涨幅",
          type: "line",
          smooth: false,
          showSymbol: false,
          connectNulls: true,
          lineStyle: { width: 2, color: fundColor(fund) },
          itemStyle: { color: fundColor(fund) },
          areaStyle: { color: fundColor(fund), opacity: 0.08 },
          markLine: {
            silent: true,
            symbol: "none",
            data: [{ yAxis: 0 }],
            lineStyle: { color: "#8b98a5", type: "solid", width: 1 },
            label: { show: false },
          },
          data: seriesData,
        },
        {
          name: "MA10",
          type: "line",
          smooth: false,
          showSymbol: false,
          connectNulls: false,
          lineStyle: { width: 1.4, color: cssVar("--ma-10"), opacity: 0.9 },
          itemStyle: { color: cssVar("--ma-10") },
          emphasis: { disabled: true },
          z: 3,
          data: ma10Data,
        },
        {
          name: "MA20",
          type: "line",
          smooth: false,
          showSymbol: false,
          connectNulls: false,
          lineStyle: { width: 1.4, color: cssVar("--ma-20"), opacity: 0.9 },
          itemStyle: { color: cssVar("--ma-20") },
          emphasis: { disabled: true },
          z: 3,
          data: ma20Data,
        },
      ],
    },
    true
  );
}

function renderHistMeta(hist) {
  const el = $("#histMeta");
  if (!el) return;
  if (!hist) {
    el.textContent = "历史净值未加载";
    return;
  }
  const fund = activeFund();
  const h = hist.funds && hist.funds[fund.id];
  if (h && h.points && h.points.length) {
    const first = h.points[0];
    const last = h.points[h.points.length - 1];
    const f = new Date(first.ts);
    const l = new Date(last.ts);
    const p2 = (n) => String(n).padStart(2, "0");
    el.textContent = `天天基金净值 · ${fund.code}: ${f.getFullYear()}-${p2(f.getMonth() + 1)}-${p2(f.getDate())} ~ ${l.getFullYear()}-${p2(l.getMonth() + 1)}-${p2(l.getDate())} · ${h.points.length} 个交易日`;
  } else {
    el.textContent = "历史净值加载失败";
  }
}

function initChart() {
  const safeInit = (el) => {
    if (!el || typeof echarts === "undefined") return null;
    try {
      return echarts.init(el, null, { renderer: "canvas" });
    } catch {
      return null;
    }
  };
  state.chart = safeInit($("#chart"));
  state.compareChart = safeInit($("#compareChart"));

  // 历史走势图按 FUNDS 动态生成，新增基金无需再改 HTML/JS
  const grid = $("#histGrid");
  if (grid) {
    grid.innerHTML = FUNDS.map(
      (f) => `<div class="history-item" data-fund="${f.id}" style="display:none">
        <div class="history-title" id="histTitle-${f.id}">${f.name}</div>
        <div class="history-chart" id="histChart-${f.id}"></div>
      </div>`
    ).join("");
    state.histCharts = {};
    for (const fund of FUNDS) {
      state.histCharts[fund.id] = safeInit(
        document.getElementById(`histChart-${fund.id}`)
      );
    }
  }

  window.addEventListener("resize", () => {
    if (state.chart) state.chart.resize();
    Object.values(state.histCharts).forEach((c) => c && c.resize());
    if (state.compareChart) state.compareChart.resize();
  });
}

function updateHistoryCharts() {
  if (isMarketView()) return;
  if (!state.hist) return;
  const fund = activeFund();
  const chart = state.histCharts[fund.id];

  // 只显示当前基金的历史图
  for (const f of FUNDS) {
    const c = state.histCharts[f.id];
    const wrap = c && c.getDom() ? c.getDom().parentElement : null;
    if (wrap) wrap.style.display = f.id === fund.id ? "" : "none";
  }

  const pts = (state.hist.funds && state.hist.funds[fund.id] && state.hist.funds[fund.id].points) || [];
  renderHistoryChart(chart, fund, pts);
  renderHistMeta(state.hist);
  requestAnimationFrame(() => {
    if (chart) chart.resize();
  });
}

async function refreshHistory() {
  const el = $("#histMeta");
  try {
    if (el && !state.hist) el.textContent = "加载历史净值...";
    const hist = await fetchJson("/api/history");
    state.hist = hist;
    updateHistoryCharts();
    renderCards();
    updateCompareChart();
    if (state.guess) renderGuessCalendar();
  } catch (e) {
    if (el) el.textContent = `历史净值失败: ${e.message || e}`;
  }
}

async function refreshDailyEstimates() {
  try {
    const data = await fetchJson("/api/daily-estimates");
    state.dailyEstimates = data;
    if (!isMarketView()) {
      renderCards();
      updateCompareChart();
    }
  } catch {
    // 静默失败，卡片显示 --
  }
}

function monthStart(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function escAttr(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function refreshGuess() {
  const fund = activeFund();
  try {
    const data = await fetchJson(
      `/api/ai-predictions?code=${encodeURIComponent(fund.code)}`
    );
    if (fund.id !== state.activeFundId) return;
    state.guess = data;
    if (!state.guessMonth) state.guessMonth = monthStart(new Date());
    renderGuessCalendar();
  } catch (e) {
    const stats = $("#guessStats");
    if (stats) stats.textContent = `预测数据读取失败：${e.message || e}`;
  }
}

// 纯惯性基线：预测「明天 = 今天」在同一批已结算记录上的命中率
// 用于对照模型是否真的跑赢了最笨的规则
function momentumBaseline(settled, fundId) {
  const hist = state.hist && state.hist.funds && state.hist.funds[fundId];
  const pts = (hist && hist.points) || [];
  if (!pts.length) return null;
  const idx = new Map();
  pts.forEach((p, i) => idx.set(dayKeyOf(p.ts), i));
  let n = 0;
  let hit = 0;
  for (const p of settled) {
    const i = idx.get(p.targetDate);
    if (i == null || i <= 0) continue;
    const prevPct = pts[i - 1].dailyPct;
    if (!Number.isFinite(prevPct) || prevPct === 0) continue;
    const prevDir = prevPct > 0 ? "up" : "down";
    n += 1;
    if (prevDir === p.actual.direction) hit += 1;
  }
  return n ? { n, hit, rate: (hit / n) * 100 } : null;
}

const STRAT_ORDER = ["classic", "evolved", "rule"];
const STRAT_LABEL = { classic: "旧", evolved: "进", rule: "规" };
const STRAT_TIP = { classic: "旧版策略", evolved: "进化版策略", rule: "规则引擎（14:45 自动）" };

function renderGuessCalendar() {
  const grid = $("#guessCalendar");
  const label = $("#guessMonthLabel");
  const stats = $("#guessStats");
  if (!grid || !label) return;
  const fund = activeFund();

  if (!state.guessMonth) state.guessMonth = monthStart(new Date());
  const m = state.guessMonth;
  label.textContent = `${m.getFullYear()}年${m.getMonth() + 1}月`;

  const preds = (state.guess && state.guess.predictions) || [];
  const byDate = new Map();
  for (const p of preds) {
    if (!p || !p.targetDate) continue;
    if (!byDate.has(p.targetDate)) byDate.set(p.targetDate, []);
    byDate.get(p.targetDate).push(p);
  }
  for (const arr of byDate.values()) {
    arr.sort(
      (a, b) =>
        STRAT_ORDER.indexOf(a.strategy || "classic") -
        STRAT_ORDER.indexOf(b.strategy || "classic")
    );
  }
  const today = dayKeyOf(Date.now());
  const dirText = { up: "涨", down: "跌", flat: "平" };
  const fmtPct = (v) =>
    v == null || !Number.isFinite(Number(v))
      ? ""
      : `${Number(v) > 0 ? "+" : ""}${Number(v).toFixed(2)}%`;

  const firstWeekday =
    (new Date(m.getFullYear(), m.getMonth(), 1).getDay() + 6) % 7; // 周一=0
  const days = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();

  const cells = [];
  for (let i = 0; i < firstWeekday; i++) {
    cells.push(`<div class="guess-cell empty"></div>`);
  }
  for (let d = 1; d <= days; d++) {
    const dt = new Date(m.getFullYear(), m.getMonth(), d);
    const key = dayKeyOf(dt.getTime());
    const recs = byDate.get(key);
    const cls = ["guess-cell"];
    if (dt.getDay() === 0 || dt.getDay() === 6) cls.push("weekend");
    if (key === today) cls.push("today");

    let inner = `<div class="g-date">${d}</div>`;
    let tip = "";
    if (recs && recs.length) {
      const actual = recs[0].actual;
      const settled = !!(actual && actual.hit != null);
      if (settled) {
        const hits = recs.filter((r) => r.actual && r.actual.hit).length;
        if (hits === recs.length) cls.push("hit");
        else if (hits === 0) cls.push("miss");
        else cls.push("mixed");
      } else {
        cls.push("pending");
      }
      for (const r of recs) {
        const st = r.strategy || "classic";
        const hit = r.actual && r.actual.hit;
        inner += `<div class="g-line"><span class="g-k g-s-${st}" title="${escAttr(
          STRAT_TIP[st] || st
        )}">${STRAT_LABEL[st] || "?"}</span><span class="g-dir ${
          r.direction
        }">${dirText[r.direction] || "--"}</span><span class="g-conf">${
          r.confidence != null ? r.confidence : ""
        }</span>${
          settled
            ? `<span class="g-mark ${hit ? "ok" : "no"}">${hit ? "✓" : "✗"}</span>`
            : ""
        }</div>`;
      }
      if (actual && actual.direction) {
        inner += `<div class="g-line g-actual"><span class="g-k">实</span><span class="g-dir ${
          actual.direction
        }">${dirText[actual.direction] || "--"}</span><span class="g-conf">${fmtPct(
          actual.pct
        )}</span></div>`;
      } else {
        inner += `<div class="g-line g-actual"><span class="g-k">实</span><span class="g-muted">待定</span></div>`;
      }
      const tipLines = [];
      for (const r of recs) {
        const st = r.strategy || "classic";
        tipLines.push(`【${STRAT_TIP[st] || st}】${r.summary || ""}`);
        if (r.thesis) tipLines.push(`论点：${r.thesis}`);
        if (r.invalidation) tipLines.push(`认错：${r.invalidation}`);
        for (const x of r.reasons || []) tipLines.push(`· ${x}`);
      }
      if (actual) {
        tipLines.push(
          `实际：${actual.date || key} ${
            actual.direction ? dirText[actual.direction] || "" : ""
          } ${fmtPct(actual.pct)}`
        );
      }
      tip = tipLines.join("\n");
    }
    cells.push(
      `<div class="${cls.join(" ")}"${
        tip ? ` title="${escAttr(tip)}"` : ""
      }>${inner}</div>`
    );
  }
  grid.innerHTML = cells.join("");

  const settled = preds.filter((p) => p.actual && p.actual.hit != null);

  // 近 30 个工作日内的准确率（按目标日、按策略分别统计）
  const accEl = $("#guessAcc30");
  if (accEl) {
    const cutoffKey = dayKeyOf(shiftWorkdays(Date.now(), -30).getTime());
    const recent = settled.filter((p) => String(p.targetDate) >= cutoffKey);
    if (!recent.length) {
      accEl.textContent = "近30个工作日：暂无已结算";
      accEl.title = "统计目标日在最近 30 个工作日内的已结算预测";
    } else {
      const segs = STRAT_ORDER.map((st) => {
        const arr = recent.filter((p) => (p.strategy || "classic") === st);
        if (!arr.length) {
          return `<span class="g-acc-item"><span class="g-k">${STRAT_LABEL[st]}</span> --</span>`;
        }
        const h = arr.filter((p) => p.actual.hit).length;
        const rate = ((h / arr.length) * 100).toFixed(0);
        return `<span class="g-acc-item"><span class="g-k">${STRAT_LABEL[st]}</span> <b>${rate}%</b> (${h}/${arr.length})</span>`;
      });
      accEl.innerHTML = `近30个工作日：${segs.join(" · ")}`;
      accEl.title =
        "近30个工作日命中率：旧=旧版策略，进=进化版策略，规=规则引擎（14:45 自动）";
    }
  }

  // 纯惯性基线：同一目标日只算一次（三策略会共享同一天）
  const settledByDate = new Map();
  for (const p of settled) {
    if (!settledByDate.has(p.targetDate)) settledByDate.set(p.targetDate, p);
  }
  const baselineSet = [...settledByDate.values()];

  const parts = [];
  if (settled.length) {
    const cum = STRAT_ORDER.map((st) => {
      const arr = settled.filter((p) => (p.strategy || "classic") === st);
      if (!arr.length) return null;
      const h = arr.filter((p) => p.actual.hit).length;
      const rate = ((h / arr.length) * 100).toFixed(0);
      return `${STRAT_LABEL[st]} ${rate}%（${h}/${arr.length}）`;
    }).filter(Boolean);
    parts.push(`累计：${cum.join(" · ")}`);
    const base = momentumBaseline(baselineSet, fund.id);
    if (base) {
      parts.push(
        `纯惯性基线 ${base.rate.toFixed(0)}%（${base.hit}/${base.n}）`
      );
    }
  } else {
    parts.push("暂无已结算预测");
  }

  const pendingByDate = new Map();
  for (const p of preds) {
    if (p.actual && p.actual.hit != null) continue;
    if (!pendingByDate.has(p.targetDate)) pendingByDate.set(p.targetDate, []);
    pendingByDate.get(p.targetDate).push(p);
  }
  const nextKey = [...pendingByDate.keys()].sort()[0];
  if (nextKey) {
    const recs = pendingByDate.get(nextKey).sort(
      (a, b) =>
        STRAT_ORDER.indexOf(a.strategy || "classic") -
        STRAT_ORDER.indexOf(b.strategy || "classic")
    );
    const desc = recs
      .map(
        (r) =>
          `${STRAT_LABEL[r.strategy || "classic"]}${
            dirText[r.direction] || "--"
          }${r.confidence != null ? r.confidence : "--"}`
      )
      .join("/");
    parts.push(`下一次：${nextKey} ${desc}`);
  }
  if (stats) stats.textContent = parts.join(" · ");
}

function bindGuessMonthNav() {
  const shift = (n) => {
    const cur = state.guessMonth || monthStart(new Date());
    state.guessMonth = new Date(cur.getFullYear(), cur.getMonth() + n, 1);
    renderGuessCalendar();
  };
  $("#guessPrev")?.addEventListener("click", () => shift(-1));
  $("#guessNext")?.addEventListener("click", () => shift(1));
}

function buildCompareRows(fundId) {
  const hist = state.hist && state.hist.funds && state.hist.funds[fundId];
  const histPts = (hist && hist.points) || [];
  const estDays = (state.dailyEstimates && state.dailyEstimates.days) || {};

  const realByDate = new Map();
  for (const p of histPts) {
    realByDate.set(dayKeyOf(p.ts), p);
  }
  const estByDate = new Map();
  for (const [date, day] of Object.entries(estDays)) {
    const f = day && day.funds && day.funds[fundId];
    if (f && (f.estNav != null || f.pct != null)) estByDate.set(date, f);
  }

  const dates = [...new Set([...realByDate.keys(), ...estByDate.keys()])].sort();

  let absErrSum = 0;
  let signedErrSum = 0;
  let absPctErrSum = 0;
  let matchNav = 0;

  let absDailyPctErrSum = 0;
  let signedDailyPctErrSum = 0;
  let matchPct = 0;

  const rows = dates.map((date) => {
    const real = realByDate.get(date) || null;
    const est = estByDate.get(date) || null;

    const realNav = real && real.nav != null ? real.nav : null;
    const estNav = est && est.estNav != null ? est.estNav : null;
    // 真实日涨幅：优先历史 dailyPct，其次用相邻净值回算
    let realPct = real && real.dailyPct != null ? real.dailyPct : null;
    // 系统日涨幅：系统终值里的 pct
    let estPct = est && est.pct != null ? est.pct : null;

    let err = null;
    let pctErr = null;
    if (realNav != null && estNav != null) {
      err = Number((estNav - realNav).toFixed(6));
      pctErr = realNav > 0 ? Number((((estNav / realNav) - 1) * 100).toFixed(4)) : null;
    }

    let dailyPctErr = null;
    if (realPct != null && estPct != null) {
      dailyPctErr = Number((estPct - realPct).toFixed(4));
    }

    return {
      date,
      realNav,
      estNav,
      realPct,
      estPct,
      err,
      pctErr,
      dailyPctErr,
    };
  });

  const range = state.compareRange;
  const filtered = range
    ? rows.filter((r) => {
        const t = new Date(`${r.date}T00:00:00`).getTime();
        return t >= Date.now() - range * 24 * 60 * 60 * 1000;
      })
    : rows;

  // 统计必须按当前区间重算，不能沿用未过滤的累计值
  for (const r of filtered) {
    if (r.err != null) {
      absErrSum += Math.abs(r.err);
      signedErrSum += r.err;
      if (r.pctErr != null) absPctErrSum += Math.abs(r.pctErr);
      matchNav += 1;
    }
    if (r.dailyPctErr != null) {
      absDailyPctErrSum += Math.abs(r.dailyPctErr);
      signedDailyPctErrSum += r.dailyPctErr;
      matchPct += 1;
    }
  }

  return {
    rows: filtered,
    stats: {
      matchCount: matchNav,
      maeNav: matchNav ? absErrSum / matchNav : null,
      biasNav: matchNav ? signedErrSum / matchNav : null,
      maePct: matchNav ? absPctErrSum / matchNav : null,
      matchPct,
      maeDailyPct: matchPct ? absDailyPctErrSum / matchPct : null,
      biasDailyPct: matchPct ? signedDailyPctErrSum / matchPct : null,
      total: filtered.length,
    },
  };
}

function updateCompareChart() {
  if (!state.compareChart || isMarketView()) return;
  const fund = activeFund();
  const { rows, stats } = buildCompareRows(fund.id);
  const metaEl = $("#compareMeta");
  const isPctMode = state.compareMode === "pct";

  if (rows.length < 1) {
    state.compareChart.clear();
    if (metaEl) metaEl.textContent = "暂无对比数据（需历史净值 + 每日系统终值）";
    return;
  }

  const line1 = fundColor(fund);
  const line2 = cssVar("--line-3", "#8b6a5a");

  let realData;
  let estData;
  let seriesNames;
  let yFormatter;

  if (isPctMode) {
    realData = rows.map((r) => (r.realPct != null ? [r.date, r.realPct] : [r.date, null]));
    estData = rows.map((r) => (r.estPct != null ? [r.date, r.estPct] : [r.date, null]));
    seriesNames = ["真实日涨幅", "系统日涨幅"];
    yFormatter = (v) => `${v}%`;
  } else {
    realData = rows.map((r) => (r.realNav != null ? [r.date, r.realNav] : [r.date, null]));
    estData = rows.map((r) => (r.estNav != null ? [r.date, r.estNav] : [r.date, null]));
    seriesNames = ["真实净值", "系统估值"];
    yFormatter = null;
  }

  if (metaEl) {
    if (isPctMode) {
      if (stats.matchPct > 0) {
        metaEl.textContent =
          `涨幅重叠 ${stats.matchPct}/${rows.length} 日 · 涨幅绝对误差均值 ${formatPctAbs(stats.maeDailyPct)}` +
          ` · 偏差(系-真) ${formatPct(stats.biasDailyPct)}`;
      } else {
        metaEl.textContent = `共 ${rows.length} 个日期 · 暂无日涨幅重叠数据`;
      }
    } else if (stats.matchCount > 0) {
      metaEl.textContent =
        `重叠交易日 ${stats.matchCount}/${rows.length} · 净值绝对误差均值 ${stats.maeNav.toFixed(4)}` +
        ` · 相对误差均值 ${formatPctAbs(stats.maePct)} · 偏差(系统-真实) ${stats.biasNav.toFixed(4)}`;
    } else {
      metaEl.textContent = `共 ${rows.length} 个日期 · 暂无系统估值与真实净值重叠，继续采集后可对比`;
    }
  }

  state.compareChart.setOption(
    {
      backgroundColor: "transparent",
      grid: { left: 56, right: 24, top: 32, bottom: 40 },
      tooltip: {
        trigger: "axis",
        backgroundColor: "rgba(23,29,36,0.96)",
        borderColor: "var(--border)",
        textStyle: { color: "#e7edf3" },
        formatter: (params) => {
          if (!params || !params.length) return "";
          const date = params[0].axisValue;
          const idx = params[0].dataIndex;
          const row = rows[idx];
          const lines = [`<div style="margin-bottom:4px">${date}</div>`];
          if (isPctMode) {
            lines.push(`真实日涨幅：${formatPct(row && row.realPct)}`);
            lines.push(`系统日涨幅：${formatPct(row && row.estPct)}`);
            if (row && row.dailyPctErr != null) {
              lines.push(`涨幅误差(系-真)：${formatPct(row.dailyPctErr)}`);
            }
          } else {
            lines.push(`真实净值：${row && row.realNav != null ? row.realNav : "--"}`);
            lines.push(`系统估值：${row && row.estNav != null ? row.estNav : "--"}`);
            if (row && row.err != null) {
              lines.push(`误差(系-真)：${row.err.toFixed(4)}（${formatPct(row.pctErr)}）`);
            }
          }
          return lines.join("<br/>");
        },
      },
      legend: {
        show: true,
        top: 0,
        right: 8,
        textStyle: { color: "#8b98a5", fontSize: 12 },
        data: seriesNames,
      },
      xAxis: {
        type: "category",
        data: rows.map((r) => r.date),
        boundaryGap: false,
        axisLine: { lineStyle: { color: "#2a3441" } },
        axisLabel: {
          color: "#8b98a5",
          formatter: (value) => value.slice(5),
          hideOverlap: true,
        },
        splitLine: { show: false },
      },
      yAxis: {
        type: "value",
        scale: true,
        axisLabel: { color: "#8b98a5", formatter: yFormatter },
        splitLine: { lineStyle: { color: "#2a3441", type: "dashed" } },
      },
      series: [
        {
          name: seriesNames[0],
          type: "line",
          smooth: false,
          showSymbol: false,
          connectNulls: true,
          lineStyle: { width: 2, color: line1 },
          itemStyle: { color: line1 },
          data: realData,
        },
        {
          name: seriesNames[1],
          type: "line",
          smooth: false,
          showSymbol: false,
          connectNulls: true,
          lineStyle: { width: 2, color: line2, type: "dashed" },
          itemStyle: { color: line2 },
          data: estData,
        },
      ],
    },
    true
  );
}

function bindCompareRangeTabs() {
  const tabs = $("#compareRangeTabs");
  if (!tabs) return;
  tabs.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".range-btn");
    if (!btn) return;
    tabs.querySelectorAll(".range-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.compareRange = Number(btn.dataset.range) || 0;
    updateCompareChart();
  });
}

function bindCompareModeTabs() {
  const tabs = $("#compareModeTabs");
  if (!tabs) return;
  tabs.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".range-btn");
    if (!btn) return;
    tabs.querySelectorAll(".range-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.compareMode = btn.dataset.mode === "pct" ? "pct" : "nav";
    updateCompareChart();
  });
}

function bindHistTabs() {
  const tabs = $("#histTabs");
  if (!tabs) return;
  tabs.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".range-btn");
    if (!btn) return;
    tabs.querySelectorAll(".range-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.histRange = Number(btn.dataset.range) || 0;
    updateHistoryCharts();
  });
}

function updateChart() {
  if (!state.chart || isMarketView()) return;

  updateModeBadge();
  const fund = activeFund();
  const points = state.points.filter((p) => inSession(p.ts));
  const hasData = points.length > 0;
  const chartEl = $("#chart");
  const emptyEl = $("#chartEmpty");
  if (chartEl) chartEl.style.display = hasData ? "block" : "none";
  if (emptyEl) {
    emptyEl.style.display = hasData ? "none" : "block";
    emptyEl.textContent = isReplaying()
      ? `${state.viewDate} 没有采集记录（非交易日或当日未开盘采集）`
      : "暂无后端记录，交易日 9:30 后每 3 分钟写入 data/*.json...";
  }

  const { start, end } = sessionRangeOf(state.updatedAt || Date.now());
  const series = [
    {
      name: fund.name,
      type: "line",
      smooth: false,
      showSymbol: false,
      emphasis: { scale: false },
      connectNulls: true,
      lineStyle: { width: 2, color: fundColor(fund) },
      itemStyle: { color: fundColor(fund) },
      data: points.map((p) => [p.ts, p.values[fund.id]]),
    },
  ];

  state.chart.setOption(
    {
      backgroundColor: "transparent",
      grid: { left: 56, right: 24, top: 40, bottom: 48 },
      tooltip: {
        trigger: "axis",
        formatter: (params) => {
          if (!params || !params.length) return "";
          const ts = params[0].value[0];
          const lines = [`<div style="margin-bottom:4px">${formatTime(ts)}</div>`];
          params.forEach((item) => {
            const v = item.value[1];
            lines.push(
              `${item.marker}${item.seriesName}：${v == null ? "--" : formatPct(v)}`
            );
          });
          return lines.join("<br/>");
        },
        backgroundColor: "rgba(23,29,36,0.96)",
        borderColor: "#2a3441",
        textStyle: { color: "#e7edf3" },
      },
      legend: { show: false },
      xAxis: {
        type: "time",
        min: start,
        max: end,
        axisLine: { lineStyle: { color: "#2a3441" } },
        axisLabel: {
          color: "#8b98a5",
          formatter: (value) => formatTime(value).slice(0, 5),
        },
        splitLine: { show: false },
      },
      yAxis: {
        type: "value",
        scale: true,
        axisLabel: { color: "#8b98a5", formatter: "{value}%" },
        splitLine: { lineStyle: { color: "#2a3441", type: "dashed" } },
      },
      series,
    },
    true
  );
}

function renderHistory() {}

function renderHoldings(live) {
  if (isMarketView()) return;
  const grid = $("#holdingsGrid");
  const meta = $("#liveMeta");
  const fund = activeFund();
  if (!live || !live.byFund) {
    grid.innerHTML = `<div class="muted">暂无持仓数据</div>`;
    meta.textContent = "--";
    return;
  }

  meta.textContent = `行情 ${formatTime(live.ts)} · 腾讯批量 · 持仓来源天天基金`;

  const block = live.byFund[fund.id];
  if (!block) {
    grid.innerHTML = `
      <div class="holdings-block">
        <div class="holdings-title">
          <span>${fund.name}</span>
          <span class="muted">无持仓</span>
        </div>
        <div class="muted">未加载到持仓，请刷新持仓</div>
      </div>`;
    return;
  }

  const rows = block.stocks
    .map((s) => {
      return `<tr>
        <td>${s.rank}</td>
        <td>${s.code}</td>
        <td>${s.name}</td>
        <td class="num">${s.weight.toFixed(2)}%</td>
        <td class="num">${s.price != null ? s.price : "--"}</td>
        <td class="num ${textClass(s.pct)}">${formatPct(s.pct)}</td>
        <td class="num ${textClass(s.contrib)}">${s.contrib != null ? (s.contrib > 0 ? "+" : "") + s.contrib.toFixed(3) : "--"}</td>
      </tr>`;
    })
    .join("");

  grid.innerHTML = `
    <div class="holdings-block">
      <div class="holdings-title">
        <span>${fund.name}</span>
        <span class="muted">源 ${block.source} · ${block.matched}/${block.total} 只 · 覆盖 ${block.coveredWeight}%</span>
      </div>
      <div class="muted" style="margin-bottom:6px">
        贡献合计 <span class="${textClass(block.contribPct)}">${formatPct(block.contribPct)}</span>
        （Σ 权重×涨幅，未含残差/系数；权重&lt;0.01% 的极小仓已剔除）
      </div>
      <div class="holdings-table-wrap">
        <table class="holdings-table">
          <thead>
            <tr>
              <th>#</th>
              <th>代码</th>
              <th>名称</th>
              <th class="num">权重</th>
              <th class="num">现价</th>
              <th class="num">涨跌幅</th>
              <th class="num">贡献%</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>`;
}

async function refreshHoldingsLive() {
  try {
    const live = await fetchJson("/api/holdings/live");
    state.holdingsLive = live;
    renderHoldings(live);
  } catch (e) {
    const meta = $("#liveMeta");
    if (meta) meta.textContent = `持仓行情失败: ${e.message || e}`;
  }
}

function setStatus(text, ok) {
  const el = $("#status");
  el.textContent = text;
  el.classList.remove("ok", "err");
  if (ok === true) el.classList.add("ok");
  if (ok === false) el.classList.add("err");
}

function updateModeBadge() {
  const badge = $("#intradayMode");
  if (!badge) return;
  const replay = isReplaying();
  badge.textContent = replay ? `历史回看 ${state.viewDate}` : "实时";
  badge.classList.toggle("replay", replay);
  const back = $("#backToToday");
  if (back) back.hidden = !replay;
}

function renderDayPicker() {
  const sel = $("#dayPicker");
  const today = dayKeyOf(Date.now());
  const cur = state.viewDate || today;
  if (sel) {
    const days = Array.from(new Set([...(state.days || []), today]))
      .sort()
      .reverse();
    sel.innerHTML = days
      .map((d) => {
        const label = d === today ? `${d}（今天 · 实时）` : d;
        return `<option value="${d}"${d === cur ? " selected" : ""}>${label}</option>`;
      })
      .join("");
  }
  updateModeBadge();
}

async function refreshDayList() {
  try {
    const data = await fetchJson("/api/days");
    state.days = Array.isArray(data.days) ? data.days : [];
  } catch {
    state.days = state.days || [];
  }
  renderDayPicker();
}

async function switchDay(date) {
  if (!date) return;
  const today = dayKeyOf(Date.now());
  state.viewDate = date;
  if (date === today) {
    if (state.liveDay) {
      applyDay(state.liveDay);
    } else {
      state.viewDate = today;
      await refreshData();
      return;
    }
  } else {
    try {
      const day = await fetchJson(`/api/day?date=${encodeURIComponent(date)}`);
      applyDay(day && Array.isArray(day.points) ? day : { date, points: [] });
    } catch (e) {
      state.points = [];
      state.updatedAt = null;
      setStatus(`读取 ${date} 失败：${e.message || e}`, false);
    }
  }
  renderDayPicker();
  renderAll();
  requestAnimationFrame(() => {
    if (state.chart) state.chart.resize();
  });
}

function bindDayPicker() {
  $("#dayPicker")?.addEventListener("change", (ev) => {
    switchDay(ev.target.value);
  });
  $("#backToToday")?.addEventListener("click", () => {
    switchDay(dayKeyOf(Date.now()));
  });
}

function renderAll() {
  renderCards();
  updateChart();
}

function handleStreamMessage(raw) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  state.lastPushAt = Date.now();

  if (payload.type === "snapshot" || payload.type === "update") {
    applyDay(payload.day);
    applyStatus(payload.status);
    renderAll();
    updateCountdown();
    refreshHoldingsLive();
    return;
  }

  if (payload.type === "status" || payload.type === "error") {
    applyStatus(payload.status);
    if (payload.error) setStatus(`推送错误：${payload.error}`, false);
    renderAll();
    updateCountdown();
  }
}

function connectStream() {
  if (state.es) {
    state.es.close();
    state.es = null;
  }

  setStatus("连接后端推送...");
  const es = new EventSource("/api/stream");
  state.es = es;

  es.onopen = () => {
    state.connected = true;
    setStatus("实时连接已建立", true);
    stopFallback();
  };

  es.onmessage = (event) => {
    handleStreamMessage(event.data);
  };

  es.onerror = () => {
    state.connected = false;
    setStatus("实时连接断开，3 秒后重连...", false);
    renderAll();
    startFallback();
    // EventSource 自带重连；这里兜底重建
    es.close();
    state.es = null;
    setTimeout(() => {
      if (!state.connected) connectStream();
    }, 3000);
  };
}

async function refreshData() {
  setStatus("读取服务端...");
  try {
    const targetDate = state.viewDate || dayKeyOf(Date.now());
    const [day, status] = await Promise.all([
      fetchJson(`/api/day?date=${targetDate}`),
      fetchJson("/api/status"),
    ]);
    applyDay(day);
    applyStatus(status);
    renderAll();
    updateCountdown();
    refreshDayList();
    refreshHoldingsLive();
    refreshDailyEstimates();
    refreshGuess();
  } catch (e) {
    setStatus(`读取失败：${e.message || e}`, false);
  }
}

async function triggerCollect() {
  setStatus("触发采集...");
  try {
    await fetchJson("/api/collect", { method: "POST" });
    // 成功时后端会 SSE 推送；再兜底拉一次
    await refreshData();
  } catch (e) {
    setStatus(`采集失败：${e.message || e}`, false);
  }
}

function updateCountdown() {
  const left = Math.max(0, state.nextAt - Date.now());
  const sec = Math.ceil(left / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  const prefix = state.connected ? "推送中 · 后端下次" : "后端下次";
  $("#countdown").textContent = `${prefix} ${m}:${String(s).padStart(2, "0")}`;
}

function startFallback() {
  if (state.fallbackTimer) return;
  state.fallbackTimer = setInterval(refreshData, FALLBACK_MS);
}

function stopFallback() {
  if (state.fallbackTimer) {
    clearInterval(state.fallbackTimer);
    state.fallbackTimer = null;
  }
}

function applyTheme(theme) {
  const t = theme === "slate" ? "slate" : "purple";
  document.body.dataset.theme = t;
  try {
    localStorage.setItem("fund-theme", t);
  } catch {
    // ignore
  }
  document.querySelectorAll(".theme-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.theme === t);
  });
  try {
    updateHistoryCharts();
    updateChart();
    updateCompareChart();
    if (state.holdingsLive) renderHoldings(state.holdingsLive);
  } catch {
    // 图表未就绪时忽略
  }
  renderLegend();
  renderCards();
}

function bindThemeSwitch() {
  let saved = "purple";
  try {
    saved = localStorage.getItem("fund-theme") || "purple";
  } catch {
    // ignore
  }
  applyTheme(saved);
  $("#themeSwitch")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".theme-btn");
    if (!btn) return;
    applyTheme(btn.dataset.theme);
  });
}

function main() {
  try {
    renderFundTabs();
    bindFundTabs();
    bindHistTabs();
    bindCompareRangeTabs();
    bindCompareModeTabs();
    bindGuessMonthNav();
    bindDayPicker();
    renderLegend();
    initChart();
    applyViewVisibility();
    bindThemeSwitch();
    $("#refreshBtn").addEventListener("click", refreshData);
    $("#collectBtn").addEventListener("click", triggerCollect);

    state.countdownTimer = setInterval(updateCountdown, COUNTDOWN_MS);
    state.holdingsTimer = setInterval(refreshHoldingsLive, FALLBACK_MS);
    refreshData();
    refreshHistory();
    refreshDailyEstimates();
    refreshGuess();
    refreshDayList();
    connectStream();
  } catch (e) {
    setStatus(`初始化失败: ${e.message || e}`, false);
    // 兜底：即使图表失败也尝试拉数据和绑定 Tab
    try {
      renderFundTabs();
      bindFundTabs();
      refreshData();
      refreshHistory();
      refreshDailyEstimates();
    } catch {
      // ignore
    }
  }
}

main();
