/**
 * metrics.js - live speech metrics for one answer. DOM-free and clock-injectable,
 * so it is fully unit-testable.
 *
 *   const tracker = new SpeechMetricsTracker();
 *   tracker.start();                 // when recording begins
 *   tracker.update(fullTranscript);  // every time the transcript text changes
 *   tracker.tick();                  // ~4x/second, detects pauses as they happen
 *   const snap = tracker.finish();   // when the answer is submitted
 *   toApiMetrics(snap, visual)       // -> the `metrics` object for POST /api/evaluate
 *
 * Definitions
 *   Speaking window: first speech -> last speech (leading thinking time and
 *                    trailing silence before you press stop are not counted).
 *   WPM:             words / speaking window.
 *   Long pause:      silence > 2.5 s between two bursts of speech. A silence
 *                    still open when the answer ends is discarded.
 *   Fillers:         um, uh, like, you know, actually, basically (heuristic).
 */

export const PAUSE_THRESHOLD_SEC = 2.5;
export const WPM_ZONE = Object.freeze({ min: 120, max: 150 });
export const FILLER_LABELS = Object.freeze(["um", "uh", "like", "you know", "actually", "basically"]);

const MIN_WORDS_FOR_WPM = 3;
const MIN_WINDOW_SEC = 2;   // avoids absurd WPM from a single, instant burst of text
const MAX_WPM = 400;

/* ------------------------------------------------------------------ Text */

const SINGLE_FILLERS = new Map([
  ["um", "um"], ["umm", "um"], ["uhm", "um"],
  ["uh", "uh"], ["uhh", "uh"],
  ["actually", "actually"], ["basically", "basically"],
]);

// "like" is only a filler when it is not doing real work ("I like Python", "looks like").
const LIKE_IS_REAL_AFTER = new Set([
  "i", "i'd", "i'll", "you", "you'd", "we", "we'd", "they", "they'd", "he", "she", "people",
  "would", "wouldn't", "to", "do", "don't", "dont", "did", "didn't", "does", "doesn't",
  "can", "could", "will", "really", "looks", "look", "looked", "feels", "feel", "felt",
  "sounds", "sound", "something", "anything", "nothing", "just", "much", "more", "exactly",
]);
// "you know" is a real question/statement after these ("do you know", "as you know").
const YOU_KNOW_IS_REAL_AFTER = new Set([
  "do", "did", "would", "could", "can", "will", "if", "as", "how", "what", "that", "because",
]);

export function tokenize(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

export function countWords(text) {
  return String(text ?? "").split(/\s+/).filter((word) => /[a-z0-9]/i.test(word)).length;
}

/** @returns {{total: number, breakdown: Record<string, number>}} */
export function countFillers(text) {
  const tokens = tokenize(text);
  const breakdown = {};
  const add = (label) => { breakdown[label] = (breakdown[label] ?? 0) + 1; };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (SINGLE_FILLERS.has(token)) {
      add(SINGLE_FILLERS.get(token));
    } else if (token === "you" && tokens[i + 1] === "know") {
      if (i === 0 || !YOU_KNOW_IS_REAL_AFTER.has(tokens[i - 1])) add("you know");
      i += 1;
    } else if (token === "like") {
      if (i === 0 || !LIKE_IS_REAL_AFTER.has(tokens[i - 1])) add("like");
    }
  }
  const total = Object.values(breakdown).reduce((sum, n) => sum + n, 0);
  return { total, breakdown };
}

/* ------------------------------------------------------------- Pace helpers */

/** "good" inside 120-150, "warn" a little outside, "bad" far outside, "none" before any speech. */
export function paceState(wpm) {
  if (!wpm) return "none";
  if (wpm >= WPM_ZONE.min && wpm <= WPM_ZONE.max) return "good";
  if ((wpm >= 100 && wpm < WPM_ZONE.min) || (wpm > WPM_ZONE.max && wpm <= 170)) return "warn";
  return "bad";
}

export function paceHint(wpm) {
  if (!wpm) return "Aim for 120–150";
  if (wpm < 100) return "Quite slow. Pick up the pace";
  if (wpm < WPM_ZONE.min) return "A little slow";
  if (wpm <= WPM_ZONE.max) return "In the sweet spot";
  if (wpm <= 170) return "A little fast";
  return "Too fast. Slow down";
}

/** One-sentence caption for the results gauge. */
export function describePace(avgWpm) {
  if (!avgWpm) return "No speech was measured.";
  if (avgWpm >= WPM_ZONE.min && avgWpm <= WPM_ZONE.max) {
    return `Right in the ${WPM_ZONE.min}–${WPM_ZONE.max} WPM sweet spot.`;
  }
  if (avgWpm < 100) return `Quite slow. Aim for ${WPM_ZONE.min}–${WPM_ZONE.max} WPM.`;
  if (avgWpm < WPM_ZONE.min) return `Slightly slow. Aim for ${WPM_ZONE.min}–${WPM_ZONE.max} WPM.`;
  if (avgWpm <= 170) return `Slightly fast. Aim for ${WPM_ZONE.min}–${WPM_ZONE.max} WPM.`;
  return `Quite fast. Slow down toward ${WPM_ZONE.min}–${WPM_ZONE.max} WPM.`;
}

/* ----------------------------------------------------------------- Tracker */

export class SpeechMetricsTracker {
  /** @param {{clock?: () => number, pauseThresholdSec?: number}} [options]  clock returns milliseconds. */
  constructor({ clock = () => Date.now(), pauseThresholdSec = PAUSE_THRESHOLD_SEC } = {}) {
    this.clock = clock;
    this.pauseThresholdSec = pauseThresholdSec;
    this.reset();
  }

  reset() {
    this.text = "";
    this.startedAt = null;
    this.finishedAt = null;
    this.firstSpeechAt = null;
    this.lastSpeechAt = null;
    this.pauseOpen = false;
    this.openPauseSec = 0;
    this.pauseCount = 0;
    this.closedLongestSec = 0;
    this.finished = false;
  }

  start() {
    this.reset();
    this.startedAt = this.clock();
  }

  /** Call whenever the transcript text (final + interim) changes. */
  update(text) {
    if (this.finished || this.startedAt === null || text === this.text) return;
    this.text = text;
    if (countWords(text) === 0) return;

    const now = this.clock();
    if (this.firstSpeechAt === null) {
      this.firstSpeechAt = now;
    } else {
      const gap = (now - this.lastSpeechAt) / 1000;
      if (this.pauseOpen) {
        this.closedLongestSec = Math.max(this.closedLongestSec, gap);
        this.pauseOpen = false;
        this.openPauseSec = 0;
      } else if (gap > this.pauseThresholdSec) {
        // The silence ended before a tick noticed it.
        this.pauseCount += 1;
        this.closedLongestSec = Math.max(this.closedLongestSec, gap);
      }
    }
    this.lastSpeechAt = now;
  }

  /** Call a few times per second while recording so pauses show up live. */
  tick() {
    if (this.finished || this.lastSpeechAt === null) return;
    const silence = (this.clock() - this.lastSpeechAt) / 1000;
    if (silence > this.pauseThresholdSec) {
      if (!this.pauseOpen) {
        this.pauseOpen = true;
        this.pauseCount += 1;
      }
      this.openPauseSec = silence;
    }
  }

  /** Close the answer. A pause still open (you paused, then pressed stop) is discarded. */
  finish() {
    if (this.finished) return this.snapshot();
    if (this.pauseOpen) {
      this.pauseCount -= 1;
      this.pauseOpen = false;
      this.openPauseSec = 0;
    }
    this.finishedAt = this.clock();
    this.finished = true;
    return this.snapshot();
  }

  snapshot() {
    const now = this.finished ? this.finishedAt : this.clock();
    const speechEnd = this.finished ? this.lastSpeechAt : now;
    const words = countWords(this.text);
    const fillers = countFillers(this.text);

    const speakingSec =
      this.firstSpeechAt === null ? 0 : Math.max(0, (speechEnd - this.firstSpeechAt) / 1000);
    const window = Math.max(speakingSec, words > 0 ? MIN_WINDOW_SEC : 0);
    const wpm =
      words >= MIN_WORDS_FOR_WPM && window > 0
        ? Math.min(MAX_WPM, Math.round(words / (window / 60)))
        : 0;

    return {
      text: this.text,
      wordCount: words,
      wpm,
      durationSec: window,
      elapsedSec: this.startedAt === null ? 0 : Math.max(0, (now - this.startedAt) / 1000),
      fillerCount: fillers.total,
      fillerBreakdown: fillers.breakdown,
      longPauseCount: this.pauseCount,
      longestPauseSec: Math.max(this.closedLongestSec, this.pauseOpen ? this.openPauseSec : 0),
      pauseOpen: this.pauseOpen,
    };
  }
}

/* ------------------------------------------------------------- API mapping */

const round1 = (value) => Math.round(value * 10) / 10;

/**
 * Metrics for a typed answer: there is no speaking time, so duration and pace are 0.
 * The backend then skips fluency and pacing for it instead of penalizing typing speed.
 */
export function typedSnapshot(text, elapsedSec = 0) {
  const fillers = countFillers(text);
  return {
    text,
    wordCount: countWords(text),
    wpm: 0,
    durationSec: 0,
    elapsedSec,
    fillerCount: fillers.total,
    fillerBreakdown: fillers.breakdown,
    longPauseCount: 0,
    longestPauseSec: 0,
    pauseOpen: false,
  };
}

/**
 * Convert a snapshot into the `metrics` object expected by POST /api/evaluate.
 * @param {ReturnType<SpeechMetricsTracker["snapshot"]>} snapshot
 * @param {{eyeContactPct?: number|null, postureStabilityPct?: number|null}|null} [visual]
 */
export function toApiMetrics(snapshot, visual = null) {
  return {
    duration_sec: round1(snapshot.durationSec),
    word_count: snapshot.wordCount,
    wpm: snapshot.wpm,
    filler_count: snapshot.fillerCount,
    filler_breakdown: snapshot.fillerBreakdown,
    long_pause_count: snapshot.longPauseCount,
    longest_pause_sec: round1(snapshot.longestPauseSec),
    eye_contact_pct: visual?.eyeContactPct ?? null,
    posture_stability_pct: visual?.postureStabilityPct ?? null,
  };
}
