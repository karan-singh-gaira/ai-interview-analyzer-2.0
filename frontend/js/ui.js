/**
 * ui.js - shared DOM helpers and app chrome.
 *
 * Owns: view switching, nav highlighting, the loading overlay, toasts, and the
 * API status chip. Feature modules import the small helpers exported here
 * ($, $$, byId, formatTime, bandFor, ...) instead of redefining them.
 *
 * Nothing touches `document` at import time, so the pure helpers are testable
 * outside a browser.
 */

import { VIEWS, getState, resetInterview, setState, subscribe, update } from "./state.js";

/* ----------------------------------------------------------------- Helpers */

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
export const byId = (id) => document.getElementById(id);

/** 83 -> "01:23" */
export function formatTime(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Score colour band used by css (`data-band`): >=75 high, 50-74 mid, else low. */
export function bandFor(score) {
  if (score >= 75) return "high";
  if (score >= 50) return "mid";
  return "low";
}

export function formatDateTime(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export const pluralize = (count, singular, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;

/* ------------------------------------------------------------------- Views */

const BASE_TITLE = "AI Interview Analyzer";
const VIEW_TITLES = {
  setup: BASE_TITLE,
  interview: `Interview in progress · ${BASE_TITLE}`,
  results: `Your results · ${BASE_TITLE}`,
  history: `Session history · ${BASE_TITLE}`,
};
/** Which top-nav item is "current" for each view. */
const NAV_FOR_VIEW = { setup: "setup", interview: "setup", results: "setup", history: "history" };
const ACTIVE_PHASES = new Set(["generating", "active", "evaluating"]);

function renderView(view, { moveFocus }) {
  for (const section of $$("[data-view]")) {
    section.hidden = section.dataset.view !== view;
  }
  for (const link of $$(".nav-link[data-nav]")) {
    if (link.dataset.nav === NAV_FOR_VIEW[view]) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  document.title = VIEW_TITLES[view] ?? BASE_TITLE;

  if (moveFocus) {
    // Move focus to the new view's heading so keyboard and screen-reader users land at the top.
    const heading = $("h1", $(`[data-view="${view}"]`));
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    window.scrollTo({ top: 0 });
  }
}

/** Switch views, asking first if that would abandon a live interview. */
export function navigate(view) {
  if (!VIEWS.includes(view)) return false;
  const { view: current, interview } = getState();
  if (current === view) return false;

  if (current === "interview" && ACTIVE_PHASES.has(interview.phase)) {
    if (!window.confirm("Leave the interview? Your answers so far will be lost.")) return false;
    resetInterview();
  }
  setState({ view });
  return true;
}

/* ----------------------------------------------------------------- Overlay */

export function setBusy(title, detail = "") {
  update("busy", { active: true, title, detail });
}
export function clearBusy() {
  update("busy", { active: false, title: "", detail: "" });
}

function renderBusy(busy) {
  const overlay = byId("loading-overlay");
  if (!overlay) return;
  overlay.hidden = !busy.active;
  byId("loading-title").textContent = busy.title;
  byId("loading-detail").textContent = busy.detail;
  // Make the page behind the overlay unreachable by keyboard and assistive tech.
  for (const el of [$(".site-header"), byId("main"), $(".site-footer")]) {
    if (el) el.inert = busy.active;
  }
}

/* ------------------------------------------------------------------ Toasts */

const MAX_TOASTS = 3;
const TOAST_EXIT_MS = 260;

function dismissToast(el) {
  if (!el || !el.isConnected || el.classList.contains("is-leaving")) return;
  el.classList.add("is-leaving");
  setTimeout(() => el.remove(), TOAST_EXIT_MS);
}

/**
 * Show a transient message.
 * @param {string} message  Plain text (never HTML).
 * @param {{type?: "info"|"success"|"error", duration?: number}} [options]
 */
export function toast(message, { type = "info", duration } = {}) {
  const region = byId("toast-region");
  if (!region || !message) return;

  // Toasts that are already fading out stay in the DOM briefly, so only count (and
  // dismiss) the live ones; otherwise this loop could never make progress.
  const live = [...region.children].filter((child) => !child.classList.contains("is-leaving"));
  while (live.length >= MAX_TOASTS) dismissToast(live.shift());

  const el = document.createElement("div");
  el.className = "toast";
  el.dataset.type = type;
  el.setAttribute("role", type === "error" ? "alert" : "status");
  el.textContent = message;
  el.addEventListener("click", () => dismissToast(el));
  region.append(el);

  setTimeout(() => dismissToast(el), duration ?? (type === "error" ? 6500 : 4000));
}

/* ------------------------------------------------------------- API status */

const API_LABELS = {
  checking: "Connecting…",
  ai: "AI scoring on",
  offline: "Offline scoring",
  error: "Server unreachable",
};
const API_HINTS = {
  offline: "No LLM key is configured on the server, so the built-in question bank and local scorer are used.",
  error: "The scoring server couldn't be reached. Check API_BASE_URL in config.js.",
};

function renderApiStatus(api) {
  const chip = byId("api-status");
  if (!chip) return;
  chip.dataset.state = api.status;
  byId("api-status-text").textContent = api.note || API_LABELS[api.status] || "";
  if (API_HINTS[api.status]) chip.title = API_HINTS[api.status];
  else chip.removeAttribute("title");
}

/* -------------------------------------------------------------------- Init */

/** Wire navigation and subscribe the chrome to state. Call once at startup. */
export function initUI() {
  document.addEventListener("click", (event) => {
    const trigger = event.target.closest("[data-nav]");
    if (!trigger) return;
    event.preventDefault();
    navigate(trigger.dataset.nav);
  });

  const state = getState();
  renderView(state.view, { moveFocus: false });
  renderBusy(state.busy);
  renderApiStatus(state.api);

  subscribe((s) => renderView(s.view, { moveFocus: true }), ["view"]);
  subscribe((s) => renderBusy(s.busy), ["busy"]);
  subscribe((s) => renderApiStatus(s.api), ["api"]);
}
