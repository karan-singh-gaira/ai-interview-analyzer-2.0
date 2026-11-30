/**
 * charts.js - every chart in the app.
 *
 *   Chart.js (global `Chart`): history trend (mini + full), category radar, filler bars.
 *   Hand-built SVG:            the WPM pacing gauge.
 *
 * Config builders (build*Config) are pure functions of (data, theme) so they
 * are testable without a browser. Mounted charts remember how to rebuild
 * themselves, which is how printing works: Chart.js paints to <canvas> with
 * fixed colours, so on `beforeprint` every chart is re-created with a light
 * theme and put back on `afterprint`.
 */

import { WPM_ZONE } from "./metrics.js";

export const CATEGORY_LABELS = Object.freeze({
  technical_depth: "Technical depth",
  communication_clarity: "Communication",
  vocal_pacing: "Vocal pacing",
  non_verbal_presence: "Non-verbal",
});

/* ------------------------------------------------------------------ Theme */

/** Light palette for paper. Mirrors the overrides in css/print.css. */
export const PRINT_THEME = Object.freeze({
  c1: "#0369a1", c2: "#4f46e5", c3: "#047857", c4: "#b45309",
  grid: "rgba(15, 23, 42, 0.14)", axis: "#475569", text: "#0f172a", muted: "#475569",
  font: "Inter, system-ui, sans-serif",
});

/** Read the live design tokens so charts always match the CSS. */
export function themeFromCss() {
  const css = getComputedStyle(document.documentElement);
  const read = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  return {
    c1: read("--chart-1", "#38bdf8"),
    c2: read("--chart-2", "#818cf8"),
    c3: read("--chart-3", "#34d399"),
    c4: read("--chart-4", "#fbbf24"),
    grid: read("--chart-grid", "rgba(255,255,255,0.08)"),
    axis: read("--chart-axis", "#9aa6bd"),
    text: read("--text", "#e8edf7"),
    muted: read("--text-muted", "#9aa6bd"),
    font: read("--font-sans", "Inter, system-ui, sans-serif"),
  };
}

/** "#38bdf8" + 0.2 -> "rgba(56,189,248,0.2)"; other formats are returned unchanged. */
export function withAlpha(color, alpha) {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return color;
  const n = parseInt(match[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/* ----------------------------------------------------------- Config builders */

const baseOptions = (theme, animate) => ({
  responsive: true,
  maintainAspectRatio: false,
  animation: animate ? { duration: 600 } : false,
  font: { family: theme.font },
  color: theme.muted,
});

const shortDate = (iso) =>
  new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const fullDate = (iso) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * Overall score (left axis, 0-100), WPM (right axis) as lines; filler count as
 * faint bars on a hidden axis (exact values are in the tooltip).
 * @param {object[]} records  Oldest first, as returned by history.loadHistory().
 */
export function buildTrendConfig(records, theme, { compact = false, animate = true } = {}) {
  const maxFillers = Math.max(0, ...records.map((r) => r.totalFillers));
  const tick = { color: theme.axis, font: { size: compact ? 10 : 12 } };

  return {
    type: "line",
    data: {
      labels: records.map((r) => shortDate(r.timestamp)),
      datasets: [
        {
          type: "bar",
          label: "Filler words",
          data: records.map((r) => r.totalFillers),
          yAxisID: "y2",
          backgroundColor: withAlpha(theme.c4, 0.35),
          borderColor: theme.c4,
          borderWidth: 1,
          borderRadius: 4,
          order: 3,
        },
        {
          type: "line",
          label: "Overall score",
          data: records.map((r) => r.overall),
          yAxisID: "y",
          borderColor: theme.c1,
          backgroundColor: withAlpha(theme.c1, 0.15),
          pointBackgroundColor: theme.c1,
          pointRadius: 4,
          tension: 0.3,
          order: 1,
        },
        {
          type: "line",
          label: "Words per minute",
          data: records.map((r) => r.avgWpm || null),
          yAxisID: "y1",
          borderColor: theme.c2,
          pointBackgroundColor: theme.c2,
          pointStyle: "rectRot",
          pointRadius: 5,
          borderDash: [6, 4],
          spanGaps: true,
          tension: 0.3,
          order: 2,
        },
      ],
    },
    options: {
      ...baseOptions(theme, animate),
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: {
          position: compact ? "bottom" : "top",
          labels: { color: theme.text, usePointStyle: true, boxWidth: 8, font: { size: compact ? 10 : 12 } },
        },
        tooltip: {
          callbacks: { title: (items) => fullDate(records[items[0].dataIndex].timestamp) },
        },
      },
      scales: {
        x: { offset: true, grid: { color: theme.grid }, ticks: tick },
        y: { position: "left", min: 0, max: 100, grid: { color: theme.grid }, ticks: { ...tick, stepSize: 25 } },
        y1: { position: "right", min: 0, max: 240, display: !compact, grid: { drawOnChartArea: false }, ticks: tick },
        y2: { display: false, min: 0, max: Math.max(6, maxFillers * 3) },
      },
    },
  };
}

/** Radar of the category scores; a category with no data (null) is left out. */
export function buildRadarConfig(categories, theme, { animate = true } = {}) {
  const entries = Object.entries(CATEGORY_LABELS).filter(([key]) => categories[key] != null);
  return {
    type: "radar",
    data: {
      labels: entries.map(([, label]) => label),
      datasets: [
        {
          label: "Score",
          data: entries.map(([key]) => categories[key]),
          backgroundColor: withAlpha(theme.c1, 0.2),
          borderColor: theme.c1,
          borderWidth: 2,
          pointBackgroundColor: theme.c1,
          pointRadius: 3,
        },
      ],
    },
    options: {
      ...baseOptions(theme, animate),
      plugins: { legend: { display: false } },
      scales: {
        r: {
          min: 0,
          max: 100,
          ticks: { stepSize: 25, color: theme.axis, showLabelBackdrop: false },
          grid: { color: theme.grid },
          angleLines: { color: theme.grid },
          pointLabels: { color: theme.text, font: { size: 12 } },
        },
      },
    },
  };
}

/** Horizontal bars of filler-word counts, most frequent first. */
export function buildFillerConfig(breakdown, theme, { animate = true } = {}) {
  const entries = Object.entries(breakdown).sort((a, b) => b[1] - a[1]);
  return {
    type: "bar",
    data: {
      labels: entries.map(([word]) => word),
      datasets: [
        {
          label: "Times used",
          data: entries.map(([, count]) => count),
          backgroundColor: withAlpha(theme.c4, 0.55),
          borderColor: theme.c4,
          borderWidth: 1,
          borderRadius: 6,
        },
      ],
    },
    options: {
      ...baseOptions(theme, animate),
      indexAxis: "y",
      plugins: { legend: { display: false } },
      scales: {
        x: { beginAtZero: true, grid: { color: theme.grid }, ticks: { precision: 0, color: theme.axis } },
        y: { grid: { display: false }, ticks: { color: theme.text } },
      },
    },
  };
}

/* ------------------------------------------------------ Mounting & printing */

/** key -> {canvas, build(theme, {animate}) -> config, chart} */
const mounted = new Map();
let printMode = false;

const chartsAvailable = () => typeof globalThis.Chart === "function";
const currentTheme = () => (printMode ? PRINT_THEME : themeFromCss());

function create(entry, { animate }) {
  entry.chart?.destroy();
  entry.chart = new globalThis.Chart(entry.canvas, entry.build(currentTheme(), { animate }));
}

function mount(key, canvas, build, ariaLabel) {
  if (!canvas) return false;
  if (!chartsAvailable()) {
    console.warn("[charts] Chart.js is not loaded; skipping", key);
    return false;
  }
  const entry = mounted.get(key) ?? { canvas, build, chart: null };
  entry.canvas = canvas;
  entry.build = build;
  mounted.set(key, entry);
  create(entry, { animate: !printMode });
  if (ariaLabel) canvas.setAttribute("aria-label", ariaLabel);
  return true;
}

export function destroyChart(key) {
  const entry = mounted.get(key);
  entry?.chart?.destroy();
  mounted.delete(key);
}

/** Charts created while their view was hidden have no size; call when a view is shown. */
export function resizeCharts() {
  for (const { chart } of mounted.values()) chart?.resize();
}

/** Re-create all charts with the print (light) or screen theme. Called on print events. */
export function setPrintMode(on) {
  if (printMode === on) return;
  printMode = on;
  for (const entry of mounted.values()) create(entry, { animate: false });
}

/** Hook print events so charts are legible on paper. Call once at startup. */
export function initChartPrinting() {
  window.addEventListener("beforeprint", () => setPrintMode(true));
  window.addEventListener("afterprint", () => setPrintMode(false));
  // Some browsers only signal printing through the media query.
  window.matchMedia?.("print").addEventListener?.("change", (event) => setPrintMode(event.matches));
}

/* ---------------------------------------------------------------- Renderers */

const trendLabel = (records) => {
  const last = records[records.length - 1];
  return `Trend over ${records.length} attempts. Latest overall score ${last.overall}, ${last.avgWpm} words per minute, ${last.totalFillers} filler words.`;
};

/** Mini chart on the setup view and the full chart on the history view. */
export function renderHistoryCharts(records) {
  if (records.length === 0) {
    destroyChart("history-mini");
    destroyChart("history-full");
    return;
  }
  const label = trendLabel(records);
  mount("history-mini", document.getElementById("chart-history-mini"),
    (theme, o) => buildTrendConfig(records, theme, { compact: true, ...o }), label);
  mount("history-full", document.getElementById("chart-history-full"),
    (theme, o) => buildTrendConfig(records, theme, o), label);
}

/** Radar and filler charts for a results view. Returns whether any fillers were found. */
export function renderResultCharts(response) {
  const categories = response.category_scores;
  const radarLabel = Object.entries(CATEGORY_LABELS)
    .filter(([key]) => categories[key] != null)
    .map(([key, name]) => `${name} ${categories[key]}`)
    .join(", ");
  mount("radar", document.getElementById("chart-radar"),
    (theme, o) => buildRadarConfig(categories, theme, o), `Radar chart of category scores: ${radarLabel}.`);

  const breakdown = response.aggregate_metrics.filler_breakdown ?? {};
  const hasFillers = Object.keys(breakdown).length > 0;
  if (hasFillers) {
    const summary = Object.entries(breakdown).map(([word, n]) => `${word} ${n}`).join(", ");
    mount("fillers", document.getElementById("chart-fillers"),
      (theme, o) => buildFillerConfig(breakdown, theme, o), `Filler words used: ${summary}.`);
  } else {
    destroyChart("fillers");
  }
  return hasFillers;
}

/* ---------------------------------------------------------------- WPM gauge */

const GAUGE = { min: 60, max: 220, cx: 110, cy: 105, r: 80, ticks: [60, 90, 120, 150, 180, 220] };
const SVG_NS = "http://www.w3.org/2000/svg";

const clampWpm = (wpm) => Math.max(GAUGE.min, Math.min(GAUGE.max, wpm));
/** WPM -> angle in radians along the top semicircle, left (PI) to right (2*PI). */
const angleFor = (wpm) => Math.PI + ((clampWpm(wpm) - GAUGE.min) / (GAUGE.max - GAUGE.min)) * Math.PI;
const pointAt = (wpm, radius) => {
  const angle = angleFor(wpm);
  return [GAUGE.cx + radius * Math.cos(angle), GAUGE.cy + radius * Math.sin(angle)];
};
const fmt = (n) => n.toFixed(2);

/** SVG arc between two WPM values on the gauge track. */
export function gaugeArcPath(fromWpm, toWpm) {
  const [x0, y0] = pointAt(fromWpm, GAUGE.r);
  const [x1, y1] = pointAt(toWpm, GAUGE.r);
  return `M ${fmt(x0)} ${fmt(y0)} A ${GAUGE.r} ${GAUGE.r} 0 0 1 ${fmt(x1)} ${fmt(y1)}`;
}

function svgEl(name, attributes = {}, text) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, value);
  if (text !== undefined) el.textContent = text;
  return el;
}

/**
 * Draw the semicircular pace gauge into `container`, with the optimal zone
 * (120-150 WPM) highlighted. Styled by the .gauge__* classes in components.css.
 */
export function renderWpmGauge(container, avgWpm) {
  const svg = svgEl("svg", { viewBox: "0 0 220 150", "aria-hidden": "true" });
  svg.append(svgEl("path", { class: "gauge__track", d: gaugeArcPath(GAUGE.min, GAUGE.max) }));
  svg.append(svgEl("path", { class: "gauge__zone", d: gaugeArcPath(WPM_ZONE.min, WPM_ZONE.max) }));

  const hasValue = avgWpm > 0;
  if (hasValue) {
    svg.append(svgEl("path", { class: "gauge__value", d: gaugeArcPath(GAUGE.min, avgWpm) }));
  }

  for (const tick of GAUGE.ticks) {
    const [x, y] = pointAt(tick, GAUGE.r + 17);
    svg.append(svgEl("text", { class: "gauge__tick-label", x: fmt(x), y: fmt(y + 3) }, String(tick)));
  }

  if (hasValue) {
    const [nx, ny] = pointAt(avgWpm, GAUGE.r - 22);
    svg.append(svgEl("line", { class: "gauge__needle", x1: GAUGE.cx, y1: GAUGE.cy, x2: fmt(nx), y2: fmt(ny) }));
  }
  svg.append(svgEl("circle", { class: "gauge__hub", cx: GAUGE.cx, cy: GAUGE.cy, r: 6 }));
  svg.append(svgEl("text", { class: "gauge__value-text", x: GAUGE.cx, y: 136 }, hasValue ? String(Math.round(avgWpm)) : "–"));
  svg.append(svgEl("text", { class: "gauge__unit", x: GAUGE.cx, y: 148 }, "words per minute"));

  container.replaceChildren(svg);
  container.setAttribute(
    "aria-label",
    hasValue
      ? `Speaking pace ${Math.round(avgWpm)} words per minute. The optimal zone is ${WPM_ZONE.min} to ${WPM_ZONE.max}.`
      : "Speaking pace: no speech measured.",
  );
}
