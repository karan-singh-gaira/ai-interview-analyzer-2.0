/**
 * interview.js - runs the live interview.
 *
 * Flow: setup form -> generate questions -> [ask -> answer -> (optional single
 * follow-up) -> next] x N -> evaluate -> results view + history record.
 *
 * Pure helpers (buildTurn, buildEvaluationItems, ...) are exported for tests;
 * everything that touches the DOM lives behind initInterview().
 */

import { ApiError, describeError, evaluateInterview, generateQuestions, requestFollowUp } from "./api.js";
import { FaceTracker, TrackerError, isSupported as cameraSupported } from "./face-tracker.js";
import { buildRecord, saveSession } from "./history.js";
import {
  SpeechMetricsTracker, countFillers, countWords, paceHint, paceState, toApiMetrics, typedSnapshot,
} from "./metrics.js";
import { AnswerRecognizer, cancelSpeech, getSupport, speak } from "./speech.js";
import { getState, setState, subscribe, update } from "./state.js";
import { $, byId, clearBusy, formatTime, setBusy, toast } from "./ui.js";

const FOLLOW_UP_TIMEOUT_MS = 12000;
const LIVE_INTERVAL_MS = 250;
const TYPE_LABELS = { technical: "Technical", behavioral: "Behavioral" };

/* ------------------------------------------------------------- Pure helpers */

/** One answered question in the shape POST /api/evaluate expects. */
export function buildTurn(question, snapshot, visual = null) {
  return {
    question_id: question.id,
    parent_id: question.parent_id ?? null,
    question: question.text,
    type: question.type,
    expected_concepts: question.expected_concepts ?? [],
    answer: (snapshot.text ?? "").trim(),
    metrics: toApiMetrics(snapshot, visual),
  };
}

/** The evaluate `items` array (turns are already in request shape). */
export const buildEvaluationItems = (turns) => turns.map((turn) => ({ ...turn }));

/** Main questions answered so far (follow-ups are not counted). */
export const countMainTurns = (turns) => turns.filter((t) => !t.parent_id).length;

/** Whole seconds between two timestamps (ms). */
export const secondsBetween = (from, to) => Math.max(0, Math.round((to - from) / 1000));

/** Reject after `ms` so a slow follow-up check never stalls the interview. */
export function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/* ----------------------------------------------------------- Module session */

/** Everything that is per-run and not worth putting in the shared store. */
const session = {
  recognizer: null,
  metrics: new SpeechMetricsTracker(),
  face: null,
  mode: "voice",            // "voice" | "typing"
  recording: false,
  hasTake: false,           // a recording exists for the current question
  questionShownAt: 0,
  typingFaceStarted: false,
  busy: false,              // submitting / checking follow-up / scoring
  awaitingScore: false,     // every question answered but scoring failed; retry via End & score
  liveTimer: null,
  clockTimer: null,
};

const support = () => getSupport();

/* ----------------------------------------------------------------- UI bits */

function setStatus(text) {
  byId("record-status").textContent = text;
}

function setRecordButton({ recording, disabled }) {
  const button = byId("btn-record");
  button.setAttribute("aria-pressed", String(recording));
  button.setAttribute("aria-label", recording ? "Stop recording" : "Start recording");
  button.disabled = Boolean(disabled);
  const use = $("use", button);
  use?.setAttribute("href", recording ? "#i-stop" : "#i-mic");
}

function renderTranscript(finalText, interimText) {
  byId("transcript-final").textContent = finalText ? `${finalText} ` : "";
  byId("transcript-interim").textContent = interimText;
  byId("transcript-placeholder").hidden = Boolean(finalText || interimText);
}

function currentAnswerText() {
  if (session.mode === "typing") return byId("answer-input").value.trim();
  return session.recognizer?.getText().fullText.trim() ?? "";
}

function refreshControls() {
  const { interview } = getState();
  const asking = interview.phase === "active" && interview.current && !session.awaitingScore;
  const voice = session.mode === "voice";
  const canType = !session.recording;

  setRecordButton({
    recording: session.recording,
    disabled: !asking || session.busy || !voice || !support().recognition,
  });
  byId("btn-submit-answer").disabled =
    !asking || session.busy || session.recording || currentAnswerText().length === 0;
  byId("btn-toggle-typing").disabled = !asking || session.busy || !support().recognition || !canType;
  byId("btn-replay-question").disabled = !asking || session.busy || !support().synthesis;
  byId("btn-end-interview").disabled = session.busy || interview.phase === "evaluating";
  byId("answer-input").disabled = session.busy;
}

function setMode(mode) {
  session.mode = mode;
  const typing = mode === "typing";
  byId("transcript").hidden = typing;
  byId("answer-input").hidden = !typing;
  byId("btn-toggle-typing").textContent = typing ? "Use voice instead" : "Type instead";
  setStatus(typing ? "Type your answer, then submit." : "Ready");
  refreshControls();
}

/* ------------------------------------------------------------ Live metrics */

function setMetric(valueId, text, state = null) {
  const el = byId(valueId);
  el.textContent = text;
  const wrapper = el.closest(".metric");
  if (wrapper) {
    if (state) wrapper.dataset.state = state;
    else delete wrapper.dataset.state;
  }
}

function renderLiveMetrics() {
  if (session.mode === "voice") {
    if (session.recording) session.metrics.tick();
    const snap = session.metrics.snapshot();
    const wpm = session.recording || session.hasTake ? snap.wpm : 0;
    setMetric("metric-wpm", String(wpm), paceState(wpm));
    byId("metric-wpm-hint").textContent = paceHint(wpm);
    setMetric("metric-fillers", String(snap.fillerCount), snap.fillerCount <= 2 ? "good" : snap.fillerCount <= 5 ? "warn" : "bad");
    setMetric("metric-pauses", String(snap.longPauseCount), snap.longPauseCount === 0 ? "good" : snap.longPauseCount <= 2 ? "warn" : "bad");
    byId("answer-timer").textContent = formatTime(session.recording ? snap.elapsedSec : session.hasTake ? snap.elapsedSec : 0);
  } else {
    const fillers = countFillers(currentAnswerText()).total;
    setMetric("metric-wpm", "–");
    byId("metric-wpm-hint").textContent = "Pace is measured for spoken answers";
    setMetric("metric-fillers", String(fillers), fillers <= 2 ? "good" : fillers <= 5 ? "warn" : "bad");
    setMetric("metric-pauses", "–");
    byId("answer-timer").textContent = formatTime((Date.now() - session.questionShownAt) / 1000);
  }

  if (session.face?.running) {
    const live = session.face.getLive();
    setMetric("metric-eye", live ? String(live.eyeContactPct) : "–");
    setMetric("metric-posture", live ? String(live.postureStabilityPct) : "–");
  }
}

function startLiveLoops() {
  stopLiveLoops();
  session.liveTimer = setInterval(renderLiveMetrics, LIVE_INTERVAL_MS);
  session.clockTimer = setInterval(() => {
    const { interview } = getState();
    if (interview.startedAt) byId("interview-timer").textContent = formatTime((Date.now() - interview.startedAt) / 1000);
  }, 1000);
}

function stopLiveLoops() {
  clearInterval(session.liveTimer);
  clearInterval(session.clockTimer);
  session.liveTimer = session.clockTimer = null;
}

/* ----------------------------------------------------------------- Webcam */

async function startFaceTracking() {
  const wrap = byId("webcam-panel");
  const status = byId("webcam-status");
  if (!cameraSupported()) {
    toast("This browser can't access a camera, so eye-contact tracking is off.", { type: "info" });
    update("settings", { webcam: false });
    return;
  }
  wrap.hidden = false;
  status.textContent = "Starting camera…";
  const tracker = new FaceTracker();
  try {
    await tracker.start(byId("webcam-video"));
  } catch (error) {
    wrap.hidden = true;
    update("settings", { webcam: false });
    byId("toggle-webcam").checked = false;
    toast(error instanceof TrackerError ? error.message : "Eye-contact tracking couldn't start.", { type: "info", duration: 7000 });
    return;
  }
  session.face = tracker;
  status.textContent = "Tracking is on. Video stays on your device.";
  byId("metric-eye-wrap").hidden = false;
  byId("metric-posture-wrap").hidden = false;
  if (session.mode === "typing" || session.hasTake) tracker.beginAnswer();
}

function stopFaceTracking() {
  session.face?.stop();
  session.face = null;
  byId("webcam-panel").hidden = true;
  byId("metric-eye-wrap").hidden = true;
  byId("metric-posture-wrap").hidden = true;
  setMetric("metric-eye", "–");
  setMetric("metric-posture", "–");
}

/* ------------------------------------------------------------ Asking a question */

function resetAnswerUi() {
  session.recording = false;
  session.hasTake = false;
  session.metrics.reset();
  session.recognizer?.abort();
  session.recognizer?.clearText();
  byId("answer-input").value = "";
  renderTranscript("", "");
  byId("transcript").classList.remove("is-live");
  setMetric("metric-wpm", "0");
  setMetric("metric-fillers", "0");
  setMetric("metric-pauses", "0");
  byId("metric-wpm-hint").textContent = paceHint(0);
  byId("answer-timer").textContent = "00:00";
}

function presentQuestion(question) {
  const { interview, settings } = getState();
  const isFollowUp = Boolean(question.parent_id);
  const total = interview.questions.length;
  const answeredMain = countMainTurns(interview.turns);

  resetAnswerUi();
  session.questionShownAt = Date.now();
  session.awaitingScore = false;
  if (session.mode === "typing") session.face?.beginAnswer();

  byId("question-text").textContent = question.text;
  const badge = byId("question-badge");
  badge.textContent = isFollowUp ? "Follow-up" : (TYPE_LABELS[question.type] ?? "Question");
  badge.dataset.kind = isFollowUp ? "followup" : question.type;

  const position = isFollowUp ? answeredMain : answeredMain + 1;
  byId("interview-progress-label").textContent = isFollowUp
    ? `Follow-up on question ${position} of ${total}`
    : `Question ${position} of ${total}`;
  const bar = byId("interview-progress-bar");
  bar.max = total;
  bar.value = answeredMain;

  setStatus(session.mode === "typing" ? "Type your answer, then submit." : "Ready. Press the mic when you're ready.");
  refreshControls();

  if (settings.tts && support().synthesis) {
    setStatus("Reading the question…");
    speak(question.text).then(() => {
      if (getState().interview.current?.id === question.id && !session.recording) {
        setStatus(session.mode === "typing" ? "Type your answer, then submit." : "Ready. Press the mic when you're ready.");
      }
    });
  }
}

/* ----------------------------------------------------------------- Recording */

function ensureRecognizer() {
  if (session.recognizer) return session.recognizer;
  session.recognizer = new AnswerRecognizer({
    onTranscript: ({ finalText, interimText, fullText }) => {
      renderTranscript(finalText, interimText);
      session.metrics.update(fullText);
      refreshControls();
    },
    onState: (state) => {
      byId("transcript").classList.toggle("is-live", state === "listening");
      if (state === "listening") setStatus("Listening… speak naturally.");
    },
    onError: (code, message) => {
      if (session.recording) stopRecordingSilently();
      toast(message, { type: "error", duration: 7000 });
      if (code !== "restart-loop") setMode("typing");
    },
  });
  return session.recognizer;
}

function startRecording() {
  cancelSpeech();
  const recognizer = ensureRecognizer();
  // A second press after stopping starts a fresh take.
  recognizer.clearText();
  renderTranscript("", "");
  session.metrics.start();
  session.face?.beginAnswer();
  if (!recognizer.start()) return;
  session.recording = true;
  session.hasTake = true;
  setStatus("Starting the microphone…");
  refreshControls();
}

function stopRecordingSilently() {
  session.recording = false;
  session.recognizer?.abort();
  byId("transcript").classList.remove("is-live");
  refreshControls();
}

async function stopRecording() {
  if (!session.recording) return;
  session.recording = false;
  setStatus("Finishing…");
  const text = await session.recognizer.stop();
  session.metrics.update(text.fullText);
  byId("transcript").classList.remove("is-live");
  renderTranscript(text.fullText, "");
  setStatus(text.fullText ? "Recorded. Submit, or press the mic to re-record." : "Nothing was heard. Press the mic to try again.");
  refreshControls();
}

function onRecordClick() {
  if (session.recording) stopRecording();
  else startRecording();
}

/* ------------------------------------------------------------------- Submit */

async function onSubmit() {
  if (session.busy) return;
  const { interview, settings } = getState();
  const question = interview.current;
  if (!question) return;

  session.busy = true;
  refreshControls();
  try {
    if (session.recording) await stopRecording();

    let snapshot;
    if (session.mode === "typing") {
      snapshot = typedSnapshot(byId("answer-input").value.trim(), (Date.now() - session.questionShownAt) / 1000);
    } else {
      snapshot = session.metrics.finish();
    }
    if (countWords(snapshot.text) === 0 &&
        !window.confirm("Submit without an answer? It will be scored as blank.")) {
      return;
    }

    const visual = session.face?.endAnswer() ?? null;
    const turn = buildTurn(question, snapshot, visual);
    update("interview", { turns: [...interview.turns, turn] });

    const next = await decideNext(question, turn, settings);
    if (next) {
      update("interview", { current: next });
      presentQuestion(next);
    } else {
      await advanceMain();
    }
  } finally {
    session.busy = false;
    refreshControls();
  }
}

/** Returns a follow-up question, or null to move on. Never throws. */
async function decideNext(question, turn, settings) {
  if (question.parent_id) return null;              // at most one probe per question
  if (!turn.answer) return null;
  setStatus("Thinking about a follow-up…");
  try {
    const response = await withTimeout(
      requestFollowUp({
        track: settings.track,
        difficulty: settings.difficulty,
        question: {
          id: question.id,
          text: question.text,
          type: question.type,
          topic: question.topic ?? "",
          expected_concepts: question.expected_concepts ?? [],
        },
        answer: turn.answer,
        durationSec: turn.metrics.duration_sec,
      }),
      FOLLOW_UP_TIMEOUT_MS,
    );
    if (response?.needs_follow_up && response.follow_up) return response.follow_up;
  } catch {
    /* A failed or slow follow-up check just means we move on. */
  }
  return null;
}

async function advanceMain() {
  const { interview } = getState();
  const nextIndex = interview.mainIndex + 1;
  if (nextIndex < interview.questions.length) {
    const next = interview.questions[nextIndex];
    update("interview", { mainIndex: nextIndex, current: next });
    presentQuestion(next);
    return;
  }
  update("interview", { current: null });
  await finishInterview();
}

/* ----------------------------------------------------------------- Scoring */

async function finishInterview() {
  const { interview, settings, resume } = getState();
  if (interview.turns.length === 0) {
    toast("Answer at least one question before scoring.", { type: "info" });
    return;
  }
  cancelSpeech();
  session.recognizer?.abort();
  session.recording = false;
  session.awaitingScore = !interview.current;
  update("interview", { phase: "evaluating" });
  setBusy("Scoring your interview…", "Grading your answers and calculating your scores.");

  try {
    const response = await evaluateInterview({
      track: settings.track,
      difficulty: settings.difficulty,
      resumeSummary: resume.text,
      items: buildEvaluationItems(interview.turns),
    });
    const meta = {
      track: settings.track,
      difficulty: settings.difficulty,
      questionCount: countMainTurns(interview.turns),
      durationSec: secondsBetween(interview.startedAt, Date.now()),
      completedAt: new Date().toISOString(),
    };
    saveSession(buildRecord(response, meta));
    stopLiveLoops();
    stopFaceTracking();
    clearBusy();
    setState({
      results: { ...response, meta, turns: interview.turns },
      interview: { ...getState().interview, phase: "done" },
      view: "results",
    });
  } catch (error) {
    clearBusy();
    update("interview", { phase: "active" });
    const message = error instanceof ApiError ? describeError(error) : "Scoring failed. Please try again.";
    toast(`${message} Your answers are kept. Press “End & score” to retry.`, { type: "error", duration: 9000 });
    setStatus("Scoring failed. Press “End & score” to retry.");
    refreshControls();
  }
}

async function onEndClick() {
  if (session.busy) return;
  const { interview } = getState();
  if (interview.turns.length === 0) {
    toast("Answer at least one question first, then you can end and score.", { type: "info" });
    return;
  }
  const unanswered = interview.questions.length - countMainTurns(interview.turns);
  if (unanswered > 0 && interview.current && !window.confirm(
    `End now? ${unanswered} question${unanswered === 1 ? "" : "s"} will not be scored.`)) {
    return;
  }
  session.busy = true;
  refreshControls();
  try {
    await finishInterview();
  } finally {
    session.busy = false;
    refreshControls();
  }
}

/* ------------------------------------------------------------------- Start */

function readSettingsFromForm() {
  const form = byId("setup-form");
  const value = (name) => form.elements[name]?.value;
  update("settings", {
    track: value("track"),
    difficulty: value("difficulty"),
    questionCount: Number(value("question_count")),
    tts: byId("toggle-tts").checked,
    webcam: byId("toggle-webcam").checked,
  });
}

async function onStart(event) {
  event.preventDefault();
  if (session.busy) return;
  readSettingsFromForm();
  const { settings, resume } = getState();

  session.busy = true;
  update("interview", { phase: "generating" });
  setBusy("Preparing your questions…", resume.text ? "Tailoring them to your resume." : "Picking questions for your track.");
  try {
    const response = await generateQuestions({
      track: settings.track,
      difficulty: settings.difficulty,
      questionCount: settings.questionCount,
      resumeText: resume.text,
    }, {
      onSlow: () => setBusy("Waking up the server…", "The free server sleeps when idle. This can take up to a minute."),
    });
    const questions = response.questions;
    if (!questions?.length) throw new Error("no questions");

    setMode(support().recognition ? "voice" : "typing");
    resetAnswerUi();
    update("interview", {
      phase: "active", source: response.source, questions, mainIndex: 0,
      current: questions[0], turns: [], startedAt: Date.now(),
    });
    session.awaitingScore = false;
    byId("interview-timer").textContent = "00:00";
    clearBusy();
    setState({ view: "interview" });
    startLiveLoops();
    presentQuestion(questions[0]);
    if (response.source === "fallback") {
      toast("Using built-in questions (the AI service isn't available).", { type: "info" });
    }
    if (settings.webcam) startFaceTracking();
  } catch (error) {
    clearBusy();
    update("interview", { phase: "idle" });
    toast(error instanceof ApiError ? describeError(error) : "Couldn't prepare the interview. Please try again.", { type: "error", duration: 8000 });
  } finally {
    session.busy = false;
    refreshControls();
  }
}

/* -------------------------------------------------------------------- Init */

export function initInterview() {
  const form = byId("setup-form");
  form.addEventListener("submit", onStart);
  form.addEventListener("change", readSettingsFromForm);

  const note = byId("speech-support-note");
  note.hidden = support().recognition;
  if (!support().recognition) setMode("typing");
  byId("toggle-tts").disabled = !support().synthesis;
  if (!support().synthesis) byId("toggle-tts").checked = false;
  byId("toggle-webcam").disabled = !cameraSupported();
  readSettingsFromForm();

  byId("btn-record").addEventListener("click", onRecordClick);
  byId("btn-submit-answer").addEventListener("click", onSubmit);
  byId("btn-end-interview").addEventListener("click", onEndClick);
  byId("btn-toggle-typing").addEventListener("click", () => {
    if (session.recording) return;
    if (session.mode === "voice") {
      session.hasTake = false;
      session.face?.beginAnswer();
      setMode("typing");
      byId("answer-input").focus();
    } else {
      setMode("voice");
    }
  });
  byId("answer-input").addEventListener("input", () => {
    renderLiveMetrics();
    refreshControls();
  });
  byId("btn-replay-question").addEventListener("click", () => {
    const question = getState().interview.current;
    if (question) speak(question.text);
  });

  // Stop the mic and camera whenever the interview view is left.
  subscribe((state) => {
    if (state.view !== "interview") {
      cancelSpeech();
      session.recognizer?.abort();
      session.recording = false;
      stopLiveLoops();
      if (state.interview.phase !== "active" && state.interview.phase !== "evaluating") stopFaceTracking();
    }
  }, ["view"]);

  window.addEventListener("beforeunload", (event) => {
    const { view, interview } = getState();
    if (view === "interview" && interview.phase === "active") {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}
