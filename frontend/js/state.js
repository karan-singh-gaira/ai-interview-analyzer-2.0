/**
 * state.js - the single source of truth for the app.
 *
 * Tiny store: immutable snapshots, shallow merges, and subscriptions.
 *   - Read:   getState()
 *   - Write:  setState({ view: "results" })  |  update("settings", { tts: false })
 *   - React:  subscribe((state, changedKeys) => ..., ["view"])
 *
 * Never mutate a snapshot in place (nested objects are not frozen, so the
 * rule is convention): always go through setState / update so subscribers fire.
 */

export const VIEWS = Object.freeze(["setup", "interview", "results", "history"]);

export const TRACK_LABELS = Object.freeze({
  software_developer: "Software Developer",
  ai_ml_engineer: "AI / ML Engineer",
  data_analyst: "Data Analyst",
  behavioral_hr: "Behavioral / HR",
});

export const DIFFICULTY_LABELS = Object.freeze({
  easy: "Easy",
  medium: "Medium",
  hard: "Hard",
});

/* ------------------------------------------------------------ Initial state */

function createInterview() {
  return {
    /** idle -> generating -> active -> evaluating -> done */
    phase: "idle",
    /** "llm" | "fallback": where the questions came from */
    source: null,
    /** Main questions from /api/generate-questions: {id, text, type, topic, expected_concepts} */
    questions: [],
    /** Index into `questions` of the main question currently being asked */
    mainIndex: 0,
    /** Question on screen: a main question, or a follow-up probe (has parent_id) */
    current: null,
    /**
     * Answered turns in the order asked, shaped for POST /api/evaluate:
     * {question_id, parent_id, question, type, expected_concepts, answer, metrics}
     */
    turns: [],
    /** Date.now() when the first question appeared */
    startedAt: null,
  };
}

function createInitialState() {
  return {
    view: "setup",
    /** status: checking | ai | offline | error */
    api: { status: "checking", llmConfigured: false },
    resume: { fileName: "", pageCount: 0, charCount: 0, text: "" },
    settings: {
      track: "software_developer",
      difficulty: "medium",
      questionCount: 5,
      webcam: false,
      tts: true,
    },
    interview: createInterview(),
    /** Last EvaluateResponse (plus meta), or null */
    results: null,
    /** Blocking overlay: {active, title, detail} */
    busy: { active: false, title: "", detail: "" },
  };
}

/* -------------------------------------------------------------------- Store */

let state = Object.freeze(createInitialState());
const subscribers = new Set();

export function getState() {
  return state;
}

function notify(changedKeys) {
  for (const { listener, keys } of [...subscribers]) {
    if (keys && !changedKeys.some((key) => keys.includes(key))) continue;
    try {
      listener(state, changedKeys);
    } catch (error) {
      console.error("[state] subscriber failed:", error);
    }
  }
}

/**
 * Shallow-merge top-level keys. `patch` may be an object or `(state) => object`.
 * Subscribers are notified only for keys whose value actually changed.
 */
export function setState(patch) {
  const partial = typeof patch === "function" ? patch(state) : patch;
  if (!partial) return state;

  const changed = Object.keys(partial).filter((key) => !Object.is(state[key], partial[key]));
  if (changed.length === 0) return state;

  state = Object.freeze({ ...state, ...partial });
  notify(changed);
  return state;
}

/**
 * Merge into one nested object: update("settings", { tts: false }).
 * `patch` may be an object or `(currentValue) => object`.
 * For non-object slices (e.g. `results`, which is null or a response) the
 * value is replaced instead.
 */
export function update(key, patch) {
  const current = state[key];
  const next = typeof patch === "function" ? patch(current) : patch;
  const mergeable =
    current !== null && typeof current === "object" && !Array.isArray(current) &&
    next !== null && typeof next === "object" && !Array.isArray(next);
  return setState({ [key]: mergeable ? { ...current, ...next } : next });
}

/**
 * Listen for changes. Pass `keys` (e.g. ["view", "busy"]) to be called only
 * when one of them changes. Returns an unsubscribe function.
 */
export function subscribe(listener, keys = null) {
  const entry = { listener, keys };
  subscribers.add(entry);
  return () => subscribers.delete(entry);
}

/* ------------------------------------------------------------------- Resets */

/** Clear the interview and results but keep resume and settings (for "New interview"). */
export function resetInterview() {
  return setState({
    interview: createInterview(),
    results: null,
    busy: { active: false, title: "", detail: "" },
  });
}

/** Back to a clean slate (used by tests and a future "reset app" action). */
export function resetAll() {
  const fresh = createInitialState();
  return setState({ ...fresh, api: state.api });
}
