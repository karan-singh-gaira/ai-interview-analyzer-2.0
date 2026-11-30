/**
 * api.js - the only module that talks to the Flask backend.
 *
 * Responsibilities: URL building from config.js, JSON in/out, timeouts,
 * caller cancellation, one automatic retry for transient failures (network
 * blips and 502/503/504 while Render wakes up), and a single ApiError type
 * with a human-readable message.
 */

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Read config.js at call time (not import time), so load order can never bite us. */
function getConfig() {
  const config = window.APP_CONFIG ?? {};
  let baseUrl = String(config.API_BASE_URL ?? "").trim().replace(/\/+$/, "");
  // Local development convenience: if config.js is missing or blank, assume the
  // backend runs on its default local port. Never applied on a deployed site.
  if (!baseUrl && LOCAL_HOSTS.has(window.location.hostname)) baseUrl = "http://localhost:5000";
  return { baseUrl, timeoutMs: Number(config.REQUEST_TIMEOUT_MS) || 60000 };
}

/** After this long with no response, `onSlow` fires (used to show "waking up the server"). */
export const SLOW_NOTICE_MS = 6000;
/** Mirrors backend MAX_RESUME_CHARS / resume_summary limits. */
export const MAX_RESUME_CHARS = 12000;
const MAX_SUMMARY_CHARS = 2000;

const RETRY_STATUSES = new Set([502, 503, 504]);
const RETRY_DELAY_MS = 1500;

/* ------------------------------------------------------------------- Errors */

export class ApiError extends Error {
  /**
   * @param {string} message  Human-readable, safe to show in a toast.
   * @param {{kind?: "config"|"network"|"timeout"|"aborted"|"http"|"parse",
   *          status?: number, code?: string, details?: object[]}} [info]
   */
  constructor(message, { kind = "http", status = 0, code = "", details = [] } = {}) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Friendly text for any thrown value. */
export function describeError(error) {
  if (!(error instanceof ApiError)) return "Something went wrong. Please try again.";
  switch (error.kind) {
    case "network":
      return "Can't reach the server. Check your connection, or the API URL in config.js.";
    case "timeout":
      return "The server is taking too long. If it was asleep, try again in a moment.";
    case "aborted":
      return "Request cancelled.";
    default:
      if (error.status === 413) return "That request was too large for the server.";
      return error.message;
  }
}

/* ---------------------------------------------------------------- Transport */

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ApiError("Request cancelled.", { kind: "aborted" }));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ApiError("Request cancelled.", { kind: "aborted" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function attempt(url, { method, body, timeoutMs, signal }) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onCallerAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    const response = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        /* non-JSON body (e.g. an HTML 502 page from the host) */
      }
    }

    if (!response.ok) {
      const envelope = data?.error;
      throw new ApiError(envelope?.message || `Server error (${response.status}).`, {
        kind: "http",
        status: response.status,
        code: envelope?.code ?? "",
        details: envelope?.details ?? [],
      });
    }
    if (data === null || typeof data !== "object") {
      throw new ApiError("The server sent an unexpected response.", {
        kind: "parse",
        status: response.status,
      });
    }
    return data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error?.name === "AbortError") {
      if (timedOut) throw new ApiError("The request timed out.", { kind: "timeout" });
      throw new ApiError("Request cancelled.", { kind: "aborted" });
    }
    throw new ApiError("Network error.", { kind: "network" });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

/**
 * @param {string} path
 * @param {{method?: string, body?: object, timeoutMs?: number, retries?: number,
 *          signal?: AbortSignal, onSlow?: () => void, slowMs?: number}} [options]
 */
async function request(path, options = {}) {
  const {
    method = "POST",
    body,
    timeoutMs = getConfig().timeoutMs,
    retries = 1,
    signal,
    onSlow,
    slowMs = SLOW_NOTICE_MS,
  } = options;

  const { baseUrl: BASE_URL } = getConfig();
  if (!BASE_URL) {
    throw new ApiError("API_BASE_URL is not set in config.js.", { kind: "config" });
  }

  const url = `${BASE_URL}${path}`;
  const slowTimer = onSlow ? setTimeout(onSlow, slowMs) : null;
  try {
    for (let tries = 0; ; tries += 1) {
      try {
        return await attempt(url, { method, body, timeoutMs, signal });
      } catch (error) {
        const transient =
          error instanceof ApiError &&
          (error.kind === "network" || RETRY_STATUSES.has(error.status));
        if (!transient || tries >= retries) throw error;
        await sleep(RETRY_DELAY_MS, signal);
      }
    }
  } finally {
    clearTimeout(slowTimer);
  }
}

/* ---------------------------------------------------------------- Endpoints */

/** GET /api/health -> {status, llm_configured}. Also wakes a sleeping Render dyno. */
export function checkHealth(options = {}) {
  return request("/api/health", { method: "GET", retries: 0, timeoutMs: 25000, ...options });
}

/** POST /api/generate-questions -> {source, questions[]} */
export function generateQuestions(
  { track, difficulty, questionCount, resumeText = "" },
  options = {},
) {
  return request("/api/generate-questions", {
    body: {
      track,
      difficulty,
      question_count: questionCount,
      resume_text: resumeText.slice(0, MAX_RESUME_CHARS),
    },
    ...options,
  });
}

/**
 * POST /api/follow-up -> {source, needs_follow_up, reason, follow_up}
 * Live and optional, so: no retry and a shorter timeout. Callers should treat
 * any failure as "no follow-up" and move on.
 */
export function requestFollowUp(
  { track, difficulty, question, answer, durationSec },
  options = {},
) {
  return request("/api/follow-up", {
    body: { track, difficulty, question, answer, duration_sec: durationSec },
    retries: 0,
    timeoutMs: 20000,
    ...options,
  });
}

/** POST /api/evaluate -> EvaluateResponse (see backend/schemas/evaluation.py) */
export function evaluateInterview(
  { track, difficulty, resumeSummary = "", items },
  options = {},
) {
  return request("/api/evaluate", {
    body: {
      track,
      difficulty,
      resume_summary: resumeSummary.slice(0, MAX_SUMMARY_CHARS),
      items,
    },
    timeoutMs: getConfig().timeoutMs * 1.5,
    ...options,
  });
}
