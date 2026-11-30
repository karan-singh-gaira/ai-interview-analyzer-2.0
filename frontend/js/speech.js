/**
 * speech.js - browser speech: live transcription (SpeechRecognition) and
 * read-aloud (speechSynthesis). Both are optional; callers check getSupport()
 * and fall back to typing.
 *
 * Browser notes
 *  - Recognition works in Chrome, Edge and Safari; Firefox has none. Chrome
 *    streams audio to a Google service, so it needs an internet connection.
 *  - Recognizers often drop "um" and "uh" from transcripts, so filler counts
 *    skew toward words like "like", "you know" and "actually".
 *  - Chrome ends a recognition session after a few seconds of silence; this
 *    module restarts it transparently while the user is still answering.
 */

const win = () => globalThis.window ?? globalThis;
const noop = () => {};

export function getSupport() {
  const w = win();
  return {
    recognition: Boolean(w.SpeechRecognition || w.webkitSpeechRecognition),
    synthesis: Boolean(w.speechSynthesis && w.SpeechSynthesisUtterance),
  };
}

/* ------------------------------------------------------------- Recognition */

const FATAL_ERRORS = {
  "not-allowed": "Microphone access was blocked. Allow it in your browser, or type your answer.",
  "service-not-allowed": "Speech recognition is blocked in this browser. You can type your answer instead.",
  "audio-capture": "No microphone was found. You can type your answer instead.",
  network: "Speech recognition needs an internet connection. You can type your answer instead.",
  "language-not-supported": "This browser can't recognize that language. You can type your answer instead.",
};
const IGNORED_ERRORS = new Set(["no-speech", "aborted"]);

const RESTART_DELAY_MS = 200;
const RESTART_WINDOW_MS = 8000;
const MAX_RESTARTS_IN_WINDOW = 6;
const STOP_TIMEOUT_MS = 2000;

const joinText = (base, addition) => {
  const next = addition.trim();
  return base ? `${base} ${next}`.trim() : next;
};

export class AnswerRecognizer {
  #recognition = null;
  #wantListening = false;
  #active = false;
  #finalText = "";
  #interimText = "";
  #restarts = [];
  #waiters = [];
  #options;

  /**
   * @param {{lang?: string,
   *          onTranscript?: (t: {finalText: string, interimText: string, fullText: string}) => void,
   *          onState?: (state: "starting"|"listening"|"stopped"|"error") => void,
   *          onError?: (code: string, message: string) => void}} [options]
   */
  constructor({ lang = "en-US", onTranscript = noop, onState = noop, onError = noop } = {}) {
    this.#options = { lang, onTranscript, onState, onError };
  }

  get listening() {
    return this.#wantListening;
  }

  getText() {
    return {
      finalText: this.#finalText,
      interimText: this.#interimText,
      fullText: joinText(this.#finalText, this.#interimText),
    };
  }

  clearText() {
    this.#finalText = "";
    this.#interimText = "";
  }

  /** Begin listening. Returns false (and reports an error) if unsupported. */
  start() {
    if (!getSupport().recognition) {
      this.#options.onError("unsupported", "Voice input isn't supported in this browser. Please type your answer.");
      return false;
    }
    if (this.#wantListening) return true;
    this.#wantListening = true;
    this.#restarts = [];
    this.#launch();
    return true;
  }

  /** Stop listening; resolves with the final transcript once the recognizer has flushed. */
  stop() {
    if (!this.#wantListening && !this.#active) return Promise.resolve(this.getText());
    this.#wantListening = false;

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this.getText());
      };
      const timer = setTimeout(() => {
        try { this.#recognition?.abort(); } catch { /* already stopped */ }
        this.#flushInterim();
        this.#active = false;
        this.#options.onState("stopped");
        done();
      }, STOP_TIMEOUT_MS);
      this.#waiters.push(done);
      try {
        this.#recognition?.stop();
      } catch {
        done();
      }
    });
  }

  /** Stop immediately and discard anything pending. */
  abort() {
    this.#wantListening = false;
    try { this.#recognition?.abort(); } catch { /* already stopped */ }
  }

  #setState(state) {
    this.#options.onState(state);
  }

  #emit() {
    this.#options.onTranscript(this.getText());
  }

  #flushInterim() {
    if (this.#interimText) {
      this.#finalText = joinText(this.#finalText, this.#interimText);
      this.#interimText = "";
      this.#emit();
    }
  }

  #fail(code) {
    this.#wantListening = false;
    this.#setState("error");
    this.#options.onError(code, FATAL_ERRORS[code] ?? "Voice input stopped unexpectedly. You can type your answer instead.");
  }

  #launch() {
    const w = win();
    const Recognition = w.SpeechRecognition || w.webkitSpeechRecognition;
    const recognition = new Recognition();
    recognition.lang = this.#options.lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      this.#active = true;
      this.#setState("listening");
    };

    recognition.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const transcript = result[0]?.transcript ?? "";
        if (result.isFinal) this.#finalText = joinText(this.#finalText, transcript);
        else interim += transcript;
      }
      this.#interimText = interim.trim();
      this.#emit();
    };

    recognition.onerror = (event) => {
      if (IGNORED_ERRORS.has(event.error)) return;
      this.#fail(event.error);
    };

    recognition.onend = () => {
      this.#active = false;
      this.#flushInterim();

      if (this.#wantListening) {
        // The browser ended the session on its own (silence, time limit): carry on.
        const now = Date.now();
        this.#restarts = this.#restarts.filter((t) => now - t < RESTART_WINDOW_MS);
        if (this.#restarts.length >= MAX_RESTARTS_IN_WINDOW) {
          this.#fail("restart-loop");
          return;
        }
        this.#restarts.push(now);
        setTimeout(() => {
          if (this.#wantListening) this.#launch();
        }, RESTART_DELAY_MS);
        return;
      }

      this.#setState("stopped");
      for (const resolveWaiter of this.#waiters.splice(0)) resolveWaiter();
    };

    this.#recognition = recognition;
    this.#setState("starting");
    try {
      recognition.start();
    } catch (error) {
      // "InvalidStateError" means it is already running, which is fine.
      if (error?.name !== "InvalidStateError") this.#fail("start-failed");
    }
  }
}

/* --------------------------------------------------------------- Read aloud */

let speakToken = 0;

function pickVoice(lang) {
  const voices = win().speechSynthesis.getVoices?.() ?? [];
  const prefix = lang.split("-")[0].toLowerCase();
  return (
    voices.find((v) => v.lang === lang && v.localService) ||
    voices.find((v) => v.lang === lang) ||
    voices.find((v) => v.lang?.toLowerCase().startsWith(prefix)) ||
    null
  );
}

export function cancelSpeech() {
  speakToken += 1;
  if (getSupport().synthesis) win().speechSynthesis.cancel();
}

export function isSpeaking() {
  return getSupport().synthesis && win().speechSynthesis.speaking;
}

/**
 * Read text aloud. The promise resolves when speech finishes, fails or is
 * cancelled, so callers can simply `await speak(...)` and then enable the mic.
 */
export function speak(text, { lang = "en-US", rate = 1, pitch = 1 } = {}) {
  if (!getSupport().synthesis || !text) return Promise.resolve();
  cancelSpeech();
  const token = speakToken;
  const w = win();

  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(safety);
      resolve();
    };

    const utterance = new w.SpeechSynthesisUtterance(text);
    utterance.lang = lang;
    utterance.rate = rate;
    utterance.pitch = pitch;
    const voice = pickVoice(lang);
    if (voice) utterance.voice = voice;
    utterance.onend = finish;
    utterance.onerror = finish;

    // Never leave the caller hanging if the browser drops the "end" event.
    const safety = setTimeout(finish, Math.min(30000, 3000 + text.length * 110));

    // Chrome can swallow a speak() issued right after cancel(); wait a tick.
    setTimeout(() => {
      if (token !== speakToken) return finish();
      w.speechSynthesis.speak(utterance);
    }, 60);
  });
}
