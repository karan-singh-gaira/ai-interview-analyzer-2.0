/**
 * dashboard.js - the results view and the printable scorecard.
 *
 * Reads state.results = {...EvaluateResponse, meta, turns} and renders the
 * score ring, category bars, strengths/improvements, pace gauge, fluency
 * stats, charts and the expandable per-question review cards.
 *
 * Everything is written with textContent (never innerHTML): answers and
 * LLM feedback are untrusted text.
 */

import { renderResultCharts, renderWpmGauge, resizeCharts, CATEGORY_LABELS } from "./charts.js";
import { describePace } from "./metrics.js";
import { DIFFICULTY_LABELS, TRACK_LABELS, getState, resetInterview, subscribe } from "./state.js";
import { $, $$, bandFor, byId, formatDateTime, formatTime, navigate, pluralize } from "./ui.js";

/* ------------------------------------------------------------- Pure helpers */

/** Headline score for one question: mean of its content scores (STAR included when graded). */
export function cardScore(scores) {
  const values = [scores.technical_accuracy, scores.clarity, scores.completeness, scores.star_alignment]
    .filter((v) => typeof v === "number");
  return values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : 0;
}

/** "132 WPM · 2 fillers · 1 long pause · 0:45" or a typed-answer line. */
export function describeDelivery(metrics) {
  if (!metrics) return "";
  const words = pluralize(metrics.word_count ?? 0, "word");
  if (!metrics.duration_sec) {
    const fillers = metrics.filler_count ? ` · ${pluralize(metrics.filler_count, "filler")}` : "";
    return `Typed answer · ${words}${fillers}`;
  }
  const parts = [
    `${Math.round(metrics.wpm)} WPM`,
    pluralize(metrics.filler_count, "filler"),
    pluralize(metrics.long_pause_count, "long pause"),
    formatTime(metrics.duration_sec),
  ];
  if (typeof metrics.eye_contact_pct === "number") parts.push(`${Math.round(metrics.eye_contact_pct)}% eye contact`);
  return parts.join(" · ");
}

/** "Software Developer · Medium · 5 questions · 06:12 · Nov 29, 2026, 3:10 PM" */
export function describeMeta(meta) {
  if (!meta) return "";
  return [
    TRACK_LABELS[meta.track] ?? meta.track,
    DIFFICULTY_LABELS[meta.difficulty] ?? meta.difficulty,
    pluralize(meta.questionCount, "question"),
    formatTime(meta.durationSec),
    formatDateTime(meta.completedAt),
  ].filter(Boolean).join(" · ");
}

const SUMMARY_FALLBACK = {
  strengths: "No standout strengths this time. Keep practising and they'll show up.",
  improvements: "Nothing major to flag. Try a harder difficulty next.",
};

/* --------------------------------------------------------------- DOM helpers */

function setScoreBand(el, score) {
  el.dataset.band = bandFor(score);
}

function fillMeter(meter, score) {
  const hasScore = typeof score === "number";
  meter.style.setProperty("--value", hasScore ? `${score}%` : "0%");
  if (hasScore) setScoreBand(meter, score);
  else delete meter.dataset.band;
  $(".meter__value", meter).textContent = hasScore ? String(score) : "n/a";
}

function fillList(list, items, fallback) {
  list.replaceChildren(
    ...(items.length ? items : [fallback]).map((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }),
  );
}

function chipItems(list, concepts) {
  list.replaceChildren(
    ...concepts.map((concept) => {
      const li = document.createElement("li");
      li.textContent = concept;
      return li;
    }),
  );
}

/* ---------------------------------------------------------------- Sections */

function renderOverall(results) {
  const score = results.overall_score;
  const ring = byId("overall-ring");
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  byId("overall-score-value").textContent = String(score);
  ring.setAttribute("stroke-dasharray", reduced ? `${score} 100` : "0 100");
  if (!reduced) requestAnimationFrame(() => requestAnimationFrame(() => ring.setAttribute("stroke-dasharray", `${score} 100`)));
  $(".score-ring").setAttribute("aria-label", `Overall score ${score} out of 100`);
  setScoreBand($(".score-ring"), score);

  const badge = byId("result-source-badge");
  const offline = results.source === "fallback";
  badge.textContent = offline ? "Offline scoring" : "AI-graded";
  badge.dataset.kind = offline ? "fallback" : "llm";
  badge.title = offline
    ? "The AI service wasn't available, so answers were scored with the built-in keyword and similarity checker."
    : "Answer content was graded by the AI model; pacing and presence are measured directly.";

  byId("result-summary").textContent = results.summary;
}

function renderCategories(results) {
  const bars = byId("category-bars");
  bars.replaceChildren(
    ...Object.entries(CATEGORY_LABELS).map(([key, label]) => {
      const score = results.category_scores[key];
      const meter = document.createElement("div");
      meter.className = "meter";
      meter.innerHTML = '<span class="meter__label"></span><span class="meter__track"><span class="meter__fill"></span></span><span class="meter__value tnum"></span>';
      $(".meter__label", meter).textContent = score == null ? `${label} (camera off)` : label;
      fillMeter(meter, score);
      return meter;
    }),
  );
}

function renderPaceAndFluency(results) {
  const agg = results.aggregate_metrics;
  const spoke = agg.avg_wpm > 0;

  renderWpmGauge(byId("wpm-gauge"), agg.avg_wpm);
  byId("wpm-gauge-caption").textContent = spoke ? describePace(agg.avg_wpm) : "All answers were typed, so pace wasn't measured.";
  byId("stat-avg-wpm").textContent = spoke ? String(Math.round(agg.avg_wpm)) : "–";
  byId("stat-optimal-zone").textContent = spoke ? `${agg.wpm_in_optimal_zone_pct}%` : "–";

  byId("stat-total-fillers").textContent = String(agg.total_fillers);
  byId("stat-long-pauses").textContent = String(agg.total_long_pauses);

  const showEye = agg.avg_eye_contact_pct != null;
  byId("stat-eye-wrap").hidden = !showEye;
  if (showEye) byId("stat-eye").textContent = `${Math.round(agg.avg_eye_contact_pct)}%`;
  const showPosture = agg.avg_posture_stability_pct != null;
  byId("stat-posture-wrap").hidden = !showPosture;
  if (showPosture) byId("stat-posture").textContent = `${Math.round(agg.avg_posture_stability_pct)}%`;
}

function renderCharts(results) {
  const hasFillers = renderResultCharts(results);
  byId("fillers-empty").hidden = hasFillers;
  const box = byId("chart-fillers").closest(".chart-box");
  if (box) box.hidden = !hasFillers;
}

/* ------------------------------------------------------------ Review cards */

function buildReviewCard(evaluation, turn, label) {
  const card = byId("tpl-review-card").content.firstElementChild.cloneNode(true);
  const isFollowUp = Boolean(evaluation.parent_id);
  const score = cardScore(evaluation.scores);

  card.classList.toggle("review-card--followup", isFollowUp);
  $(".review-card__index", card).textContent = label;
  const badge = $(".review-card__badge", card);
  badge.textContent = isFollowUp ? "Follow-up" : (turn?.type === "behavioral" ? "Behavioral" : "Technical");
  badge.dataset.kind = isFollowUp ? "followup" : (turn?.type ?? "technical");
  $(".review-card__question", card).textContent = turn?.question ?? "Question";

  const pill = $(".review-card__score", card);
  pill.textContent = String(score);
  pill.setAttribute("aria-label", `Score ${score} out of 100`);
  setScoreBand(pill, score);

  // Collapsible body.
  const toggle = $(".review-card__toggle", card);
  const body = $(".review-card__body", card);
  const bodyId = `review-body-${evaluation.question_id}`;
  body.id = bodyId;
  toggle.setAttribute("aria-controls", bodyId);
  toggle.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    toggle.setAttribute("aria-expanded", String(open));
    body.hidden = !open;
  });

  // Answer + delivery.
  const answer = $(".review-card__answer", card);
  if (turn?.answer) {
    answer.textContent = turn.answer;
  } else {
    answer.textContent = "No answer was given.";
    answer.classList.add("muted");
  }
  $(".review-card__delivery", card).textContent = turn?.answer ? describeDelivery(turn.metrics) : "";

  // STAR (behavioral only).
  const starBlock = $(".review-card__star", card);
  starBlock.hidden = !evaluation.star;
  if (evaluation.star) {
    for (const tag of $$(".star-tag", card)) {
      tag.dataset.covered = String(Boolean(evaluation.star[tag.dataset.star]));
    }
  }

  // Scores.
  for (const meter of $$(".meter[data-score]", card)) {
    const value = evaluation.scores[meter.dataset.score];
    if (value == null) {
      meter.hidden = true;
      continue;
    }
    fillMeter(meter, value);
  }

  $(".review-card__feedback", card).textContent = evaluation.feedback;

  const matched = evaluation.matched_concepts ?? [];
  const missing = evaluation.missing_concepts ?? [];
  $(".review-card__concepts", card).hidden = matched.length === 0 && missing.length === 0;
  chipItems($(".review-card__matched", card), matched);
  chipItems($(".review-card__missing", card), missing);

  $(".review-card__ideal", card).textContent = evaluation.ideal_answer;
  return card;
}

function renderReviews(results) {
  const turnsById = new Map((results.turns ?? []).map((turn) => [turn.question_id, turn]));
  let mainNumber = 0;
  const cards = results.questions.map((evaluation) => {
    const isFollowUp = Boolean(evaluation.parent_id);
    if (!isFollowUp) mainNumber += 1;
    return buildReviewCard(evaluation, turnsById.get(evaluation.question_id), isFollowUp ? "↳" : `Q${mainNumber}`);
  });
  byId("question-reviews").replaceChildren(...cards);
  // Open the first card so the layout of a review is obvious.
  $(".review-card__toggle", byId("question-reviews"))?.click();
}

/* ------------------------------------------------------------------- Render */

export function renderResults(results) {
  if (!results) return;
  const meta = describeMeta(results.meta);
  byId("result-meta").textContent = meta;
  byId("print-meta").textContent = meta;

  renderOverall(results);
  renderCategories(results);
  fillList(byId("list-strengths"), results.strengths ?? [], SUMMARY_FALLBACK.strengths);
  fillList(byId("list-improvements"), results.improvements ?? [], SUMMARY_FALLBACK.improvements);
  renderPaceAndFluency(results);
  renderCharts(results);
  renderReviews(results);
}

/* ------------------------------------------------------------------ Printing */

let restoreAfterPrint = null;

function prepareForPrint() {
  if (restoreAfterPrint) return;
  const previousTitle = document.title;
  const stamp = new Date().toISOString().slice(0, 10);
  document.title = `Interview Scorecard ${stamp}`;
  restoreAfterPrint = () => {
    document.title = previousTitle;
    restoreAfterPrint = null;
  };
}

function exportScorecard() {
  prepareForPrint();
  window.print();
  // Some browsers don't fire afterprint reliably; restore the title either way.
  setTimeout(() => restoreAfterPrint?.(), 1000);
}

/* --------------------------------------------------------------------- Init */

export function initDashboard() {
  byId("btn-export").addEventListener("click", exportScorecard);
  window.addEventListener("beforeprint", prepareForPrint);
  window.addEventListener("afterprint", () => restoreAfterPrint?.());

  byId("btn-new-interview").addEventListener("click", () => {
    if (navigate("setup")) resetInterview();
  });

  subscribe((state) => renderResults(state.results), ["results"]);
  subscribe((state) => {
    if (state.view === "results") requestAnimationFrame(resizeCharts);
  }, ["view"]);

  if (getState().results) renderResults(getState().results);
}
