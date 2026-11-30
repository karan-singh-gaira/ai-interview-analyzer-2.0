/**
 * main.js - application bootstrap. Loaded last (see index.html), after Chart.js,
 * PDF.js and config.js. Wires the feature modules together; contains no
 * feature logic of its own.
 */

import { checkHealth } from "./api.js";
import { renderHistoryCharts, initChartPrinting, resizeCharts } from "./charts.js";
import { initDashboard } from "./dashboard.js";
import { initHistory, loadHistory, onHistoryChange } from "./history.js";
import { initInterview } from "./interview.js";
import { initResumeUpload } from "./resume-parser.js";
import { getState, subscribe, update } from "./state.js";
import { byId, initUI, toast } from "./ui.js";

let healthCheckRunning = false;

/** Ask the backend whether it is up and whether an LLM is configured. Also wakes a sleeping Render dyno. */
async function runHealthCheck() {
  if (healthCheckRunning) return;
  healthCheckRunning = true;
  update("api", { status: "checking", note: "" });
  try {
    const health = await checkHealth({
      onSlow: () => update("api", { note: "Waking up server…" }),
    });
    const llmConfigured = Boolean(health?.llm_configured);
    update("api", { status: llmConfigured ? "ai" : "offline", llmConfigured, note: "" });
  } catch (error) {
    update("api", { status: "error", llmConfigured: false, note: "" });
    console.warn("[main] health check failed:", error);
  } finally {
    healthCheckRunning = false;
  }
}

function init() {
  if (!window.APP_CONFIG?.API_BASE_URL) {
    console.error("[main] config.js did not load; API_BASE_URL is missing.");
    toast("App configuration is missing (config.js). Please reload.", { type: "error", duration: 10000 });
  }

  initUI();
  initHistory();
  initResumeUpload();
  initInterview();
  initDashboard();

  // Charts need the Chart.js global; it is loaded with `defer` before this module.
  initChartPrinting();
  renderHistoryCharts(loadHistory());
  onHistoryChange(renderHistoryCharts);
  // Charts drawn while their view was hidden have no size; fix it when a view appears.
  subscribe(() => requestAnimationFrame(resizeCharts), ["view"]);

  // Clicking the status chip retries a failed connection.
  byId("api-status").addEventListener("click", () => {
    if (getState().api.status === "error") runHealthCheck();
  });

  runHealthCheck();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
