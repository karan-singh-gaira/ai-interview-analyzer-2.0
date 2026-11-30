/**
 * history.js - past attempts, stored only in this browser (localStorage).
 *
 * Storage and the history view's table live here. Chart drawing lives in
 * charts.js; main.js connects the two via onHistoryChange().
 */

import { DIFFICULTY_LABELS, TRACK_LABELS } from "./state.js";
import { bandFor, byId, formatDateTime, toast } from "./ui.js";

const STORAGE_KEY = "aia.history.v2";
export const MAX_SESSIONS = 20;

const listeners = new Set();

/* ---------------------------------------------------------------- Storage */

const num = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
const nullableNum = (value) => (value === null || value === undefined ? null : num(value, null));

/** Validate/repair one stored entry; returns null if it is unusable. */
function normalize(entry) {
  if (!entry || typeof entry !== "object") return null;
  const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : "";
  if (!timestamp || Number.isNaN(new Date(timestamp).getTime())) return null;
  if (!Number.isFinite(Number(entry.overall))) return null;

  const categories = entry.categories ?? {};
  return {
    id: String(entry.id ?? timestamp),
    timestamp,
    track: String(entry.track ?? ""),
    difficulty: String(entry.difficulty ?? ""),
    questionCount: num(entry.questionCount),
    overall: num(entry.overall),
    categories: {
      technical_depth: num(categories.technical_depth),
      communication_clarity: num(categories.communication_clarity),
      vocal_pacing: num(categories.vocal_pacing),
      non_verbal_presence: nullableNum(categories.non_verbal_presence),
    },
    avgWpm: num(entry.avgWpm),
    totalFillers: num(entry.totalFillers),
    longPauses: num(entry.longPauses),
    source: entry.source === "llm" ? "llm" : "fallback",
    durationSec: num(entry.durationSec),
  };
}

/** Oldest first. Corrupt or foreign data yields an empty list, never an exception. */
export function loadHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalize)
      .filter(Boolean)
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  } catch {
    return [];
  }
}

function persist(records) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    return true;
  } catch {
    return false; // storage full, disabled, or private mode
  }
}

function emit(records) {
  for (const listener of [...listeners]) {
    try {
      listener(records);
    } catch (error) {
      console.error("[history] listener failed:", error);
    }
  }
}

/** Subscribe to history changes (save, clear, or another tab). Returns an unsubscribe. */
export function onHistoryChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const newId = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Turn an /api/evaluate response into a compact history record.
 * @param {object} response  EvaluateResponse from the backend.
 * @param {{track: string, difficulty: string, questionCount: number, durationSec: number}} meta
 */
export function buildRecord(response, meta) {
  const aggregate = response.aggregate_metrics ?? {};
  return {
    id: newId(),
    timestamp: new Date().toISOString(),
    track: meta.track,
    difficulty: meta.difficulty,
    questionCount: meta.questionCount,
    overall: response.overall_score,
    categories: { ...response.category_scores },
    avgWpm: Math.round(num(aggregate.avg_wpm)),
    totalFillers: num(aggregate.total_fillers),
    longPauses: num(aggregate.total_long_pauses),
    source: response.source,
    durationSec: Math.round(num(meta.durationSec)),
  };
}

/** Append a record (keeping the newest MAX_SESSIONS). Returns false if storage failed. */
export function saveSession(record) {
  const entry = normalize(record);
  if (!entry) return false;
  const records = [...loadHistory(), entry].slice(-MAX_SESSIONS);
  if (!persist(records)) return false;
  emit(records);
  return true;
}

export function clearHistory() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* nothing to clear */
  }
  emit([]);
}

/* -------------------------------------------------------------- Rendering */

function cell(text, { num: isNum = false, band } = {}) {
  const td = document.createElement("td");
  td.textContent = text;
  if (isNum) td.className = "num";
  if (band) td.dataset.band = band;
  return td;
}

/** Update the history table and the show/hide state of every history-related block. */
export function renderHistory(records = loadHistory()) {
  const hasRecords = records.length > 0;

  const rows = byId("history-rows");
  rows.replaceChildren(
    ...[...records].reverse().map((record) => {
      const tr = document.createElement("tr");
      tr.append(
        cell(formatDateTime(record.timestamp)),
        cell(TRACK_LABELS[record.track] ?? record.track),
        cell(DIFFICULTY_LABELS[record.difficulty] ?? record.difficulty),
        cell(String(record.overall), { num: true, band: bandFor(record.overall) }),
        cell(record.avgWpm ? String(record.avgWpm) : "–", { num: true }),
        cell(String(record.totalFillers), { num: true }),
      );
      return tr;
    }),
  );

  byId("history-empty").hidden = hasRecords;
  byId("history-rows").closest(".table-wrap").hidden = !hasRecords;
  byId("btn-clear-history").disabled = !hasRecords;

  // Charts: hide the canvases (and show the empty message) until there is data.
  for (const canvasId of ["chart-history-mini", "chart-history-full"]) {
    const box = byId(canvasId)?.closest(".chart-box");
    if (box) box.hidden = !hasRecords;
  }
  byId("history-mini-empty").hidden = hasRecords;
  byId("btn-view-history").hidden = !hasRecords;
}

/* ------------------------------------------------------------------- Init */

export function initHistory() {
  renderHistory();
  onHistoryChange(renderHistory);

  byId("btn-clear-history").addEventListener("click", () => {
    if (!loadHistory().length) return;
    if (!window.confirm("Delete all saved attempts from this browser?")) return;
    clearHistory();
    toast("History cleared.");
  });

  // Keep several open tabs in sync.
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY || event.key === null) emit(loadHistory());
  });
}
