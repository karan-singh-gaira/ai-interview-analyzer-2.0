/**
 * face-tracker.js - optional eye-contact and posture tracking (MediaPipe Face Landmarker).
 *
 * Privacy: video frames are analysed in the browser and never sent or stored.
 * MediaPipe is imported lazily, only when the webcam toggle is on, so users who
 * skip tracking never download it.
 *
 *   const tracker = new FaceTracker();
 *   await tracker.start(videoElement);   // asks for the camera, loads the model
 *   tracker.beginAnswer();               // when an answer starts
 *   tracker.getLive();                   // {eyeContactPct, postureStabilityPct} so far
 *   tracker.endAnswer();                 // -> {eyeContactPct, postureStabilityPct} | null
 *   tracker.stop();
 *
 * Definitions (per answer)
 *   Eye contact:       share of sampled frames where the head faces the camera and the
 *                      eyes are not looking clearly sideways, up or down. A frame with
 *                      no face counts as "not looking".
 *   Posture stability: share of frames (with a face) where the head stays near its own
 *                      running average position, size and tilt. Fidgeting and swaying
 *                      lower it; sitting steady keeps it high.
 *   Too little data (camera blocked, face rarely found) returns null, so the backend
 *   redistributes the non-verbal weight instead of scoring noise.
 *
 * The frame thresholds below were chosen from the landmark geometry, not tuned on
 * a large set of real faces. They are exported so they are easy to adjust.
 */

const MEDIAPIPE_VERSION = "0.10.14";
const MEDIAPIPE_MODULE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/vision_bundle.mjs`;
const MEDIAPIPE_WASM = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

export const SAMPLE_INTERVAL_MS = 120;   // ~8 fps is plenty and keeps the CPU cool
export const MIN_SAMPLES = 12;           // fewer frames than this -> not enough data
export const MIN_FACE_SHARE = 0.2;       // face seen in under 20% of frames -> not enough data

export const THRESHOLDS = Object.freeze({
  yawOffset: 0.13,        // nose position across the face, 0.5 = centred
  pitchMin: 0.42,         // nose height between forehead and chin
  pitchMax: 0.74,
  gazeSide: 0.4,          // eyes looking left/right (blendshape difference)
  gazeUp: 0.45,
  gazeDown: 0.6,          // lenient: a webcam below the screen makes "straight" look slightly down
  drift: 0.18,            // head-centre distance from its average, in face widths
  sizeChange: 0.2,        // relative change in face width (leaning in/out)
  rollDeg: 12,            // head tilt from its average
  baselineEma: 0.04,      // how fast the "average" position follows the head
});

// MediaPipe face-mesh landmark indices.
const LM = Object.freeze({
  nose: 1, forehead: 10, chin: 152,
  faceLeft: 234, faceRight: 454,
  leftEyeOuter: 33, rightEyeOuter: 263,
});

export class TrackerError extends Error {
  constructor(message, code = "tracker") {
    super(message);
    this.name = "TrackerError";
    this.code = code;
  }
}

const clamp01 = (n) => Math.max(0, Math.min(1, n));

/* ------------------------------------------------------------ Pure analysis */

/** Blendshape categories -> {name: score}. Accepts MediaPipe's {categories:[...]} or an array. */
function blendshapeMap(blendshapes) {
  const categories = blendshapes?.categories ?? blendshapes;
  const map = {};
  if (Array.isArray(categories)) {
    for (const { categoryName, score } of categories) map[categoryName] = score;
  }
  return map;
}

/**
 * Measure one frame.
 * @param {Array<{x:number,y:number}>|null} landmarks  Normalised (0-1) face landmarks, or null if no face.
 * @param {object|Array|null} [blendshapes]            MediaPipe blendshapes for that face (optional).
 * @returns {{faceFound: boolean, facing?: boolean, gazeOk?: boolean, eyeContact?: boolean,
 *            centerX?: number, centerY?: number, width?: number, rollDeg?: number}}
 */
export function analyzeFrame(landmarks, blendshapes = null) {
  if (!landmarks || landmarks.length <= LM.rightEyeOuter) return { faceFound: false };

  const nose = landmarks[LM.nose];
  const forehead = landmarks[LM.forehead];
  const chin = landmarks[LM.chin];
  const left = landmarks[LM.faceLeft];
  const right = landmarks[LM.faceRight];
  const eyeL = landmarks[LM.leftEyeOuter];
  const eyeR = landmarks[LM.rightEyeOuter];

  const width = Math.abs(right.x - left.x);
  const height = Math.abs(chin.y - forehead.y);
  if (width < 1e-3 || height < 1e-3) return { faceFound: false };

  const yawRatio = (nose.x - Math.min(left.x, right.x)) / width;
  const pitchRatio = (nose.y - forehead.y) / (chin.y - forehead.y);
  const facing =
    Math.abs(yawRatio - 0.5) <= THRESHOLDS.yawOffset &&
    pitchRatio >= THRESHOLDS.pitchMin &&
    pitchRatio <= THRESHOLDS.pitchMax;

  let gazeOk = true;
  const b = blendshapeMap(blendshapes);
  if ("eyeLookInLeft" in b) {
    const toOneSide = ((b.eyeLookOutLeft ?? 0) + (b.eyeLookInRight ?? 0)) / 2;
    const toOtherSide = ((b.eyeLookInLeft ?? 0) + (b.eyeLookOutRight ?? 0)) / 2;
    const up = ((b.eyeLookUpLeft ?? 0) + (b.eyeLookUpRight ?? 0)) / 2;
    const down = ((b.eyeLookDownLeft ?? 0) + (b.eyeLookDownRight ?? 0)) / 2;
    gazeOk =
      Math.abs(toOneSide - toOtherSide) <= THRESHOLDS.gazeSide &&
      up <= THRESHOLDS.gazeUp &&
      down <= THRESHOLDS.gazeDown;
  }

  return {
    faceFound: true,
    facing,
    gazeOk,
    eyeContact: facing && gazeOk,
    centerX: (left.x + right.x) / 2,
    centerY: (forehead.y + chin.y) / 2,
    width,
    rollDeg: (Math.atan2(eyeR.y - eyeL.y, eyeR.x - eyeL.x) * 180) / Math.PI,
  };
}

/**
 * Accumulates frame measurements for one answer.
 * Keeps a slowly-moving average of head position, size and tilt, and calls a
 * frame "steady" when the head stays close to it.
 */
export class FrameStats {
  constructor() {
    this.baseline = null;   // survives across answers: it is the person's resting position
    this.reset();
  }

  reset() {
    this.samples = 0;
    this.faceFrames = 0;
    this.eyeFrames = 0;
    this.steadyFrames = 0;
  }

  /** @param {ReturnType<typeof analyzeFrame>} frame */
  add(frame) {
    this.samples += 1;
    if (!frame.faceFound) return;
    this.faceFrames += 1;
    if (frame.eyeContact) this.eyeFrames += 1;

    if (!this.baseline) {
      this.baseline = { x: frame.centerX, y: frame.centerY, width: frame.width, roll: frame.rollDeg };
      this.steadyFrames += 1;
      return;
    }
    const base = this.baseline;
    const drift = Math.hypot(frame.centerX - base.x, frame.centerY - base.y) / base.width;
    const sizeChange = Math.abs(frame.width - base.width) / base.width;
    const roll = Math.abs(frame.rollDeg - base.roll);
    const steady =
      drift <= THRESHOLDS.drift && sizeChange <= THRESHOLDS.sizeChange && roll <= THRESHOLDS.rollDeg;
    if (steady) this.steadyFrames += 1;

    // Follow the head slowly so a deliberate, lasting change of position is not
    // punished forever, but quick movements still register against the average.
    const k = THRESHOLDS.baselineEma;
    base.x += (frame.centerX - base.x) * k;
    base.y += (frame.centerY - base.y) * k;
    base.width += (frame.width - base.width) * k;
    base.roll += (frame.rollDeg - base.roll) * k;
  }

  /** @returns {{eyeContactPct: number, postureStabilityPct: number}|null} null = not enough data */
  result() {
    if (this.samples < MIN_SAMPLES) return null;
    if (this.faceFrames / this.samples < MIN_FACE_SHARE) return null;
    return {
      eyeContactPct: Math.round(clamp01(this.eyeFrames / this.samples) * 100),
      postureStabilityPct: Math.round(clamp01(this.steadyFrames / this.faceFrames) * 100),
    };
  }
}

/* ------------------------------------------------------------------ Tracker */

const CAMERA_ERRORS = {
  NotAllowedError: "Camera access was blocked. Allow it in your browser to use eye-contact tracking.",
  PermissionDeniedError: "Camera access was blocked. Allow it in your browser to use eye-contact tracking.",
  NotFoundError: "No camera was found.",
  DevicesNotFoundError: "No camera was found.",
  NotReadableError: "The camera is in use by another app.",
  OverconstrainedError: "The camera couldn't start with the requested settings.",
};

export function isSupported() {
  return Boolean(globalThis.navigator?.mediaDevices?.getUserMedia);
}

export class FaceTracker {
  #video = null;
  #stream = null;
  #landmarker = null;
  #timer = null;
  #running = false;
  #stats = new FrameStats();
  #recording = false;
  #lastVideoTime = -1;

  get running() {
    return this.#running;
  }

  /**
   * Start the camera and the model. Rejects with a TrackerError whose message is
   * safe to show to the user.
   * @param {HTMLVideoElement} video
   */
  async start(video) {
    if (this.#running) return;
    if (!isSupported()) throw new TrackerError("This browser can't access a camera.", "unsupported");
    this.#video = video;

    try {
      this.#stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
        audio: false,
      });
    } catch (error) {
      throw new TrackerError(CAMERA_ERRORS[error?.name] ?? "The camera couldn't be started.", "camera");
    }
    video.srcObject = this.#stream;
    try {
      await video.play();
    } catch {
      /* autoplay can reject if the tab is hidden; frames still arrive once visible */
    }

    try {
      const vision = await import(/* @vite-ignore */ MEDIAPIPE_MODULE);
      const fileset = await vision.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM);
      const options = (delegate) => ({
        baseOptions: { modelAssetPath: MODEL_URL, delegate },
        runningMode: "VIDEO",
        numFaces: 1,
        outputFaceBlendshapes: true,
      });
      try {
        this.#landmarker = await vision.FaceLandmarker.createFromOptions(fileset, options("GPU"));
      } catch {
        this.#landmarker = await vision.FaceLandmarker.createFromOptions(fileset, options("CPU"));
      }
    } catch (error) {
      console.warn("[face-tracker] model failed to load:", error);
      this.stop();
      throw new TrackerError(
        "Eye-contact tracking couldn't load (it needs an internet connection). The interview will continue without it.",
        "model",
      );
    }

    this.#running = true;
    this.#loop();
  }

  #loop() {
    if (!this.#running) return;
    this.#sample();
    this.#timer = setTimeout(() => this.#loop(), SAMPLE_INTERVAL_MS);
  }

  #sample() {
    const video = this.#video;
    if (!video || video.readyState < 2 || video.currentTime === this.#lastVideoTime) return;
    this.#lastVideoTime = video.currentTime;
    if (!this.#recording) {
      // Between answers there is nothing to measure, but keep the resting
      // position up to date so the first frame of an answer isn't a "jump".
      return this.#warmBaseline(video);
    }
    this.#stats.add(this.#measure(video));
  }

  #measure(video) {
    try {
      const result = this.#landmarker.detectForVideo(video, performance.now());
      return analyzeFrame(result.faceLandmarks?.[0] ?? null, result.faceBlendshapes?.[0] ?? null);
    } catch {
      return { faceFound: false };
    }
  }

  #warmBaseline(video) {
    const frame = this.#measure(video);
    if (!frame.faceFound) return;
    const stats = this.#stats;
    if (!stats.baseline) {
      stats.baseline = { x: frame.centerX, y: frame.centerY, width: frame.width, roll: frame.rollDeg };
    }
  }

  /** Start measuring a new answer. */
  beginAnswer() {
    this.#stats.reset();
    this.#recording = true;
  }

  /** Progress so far for the live display, or null until there is enough data. */
  getLive() {
    return this.#recording ? this.#stats.result() : null;
  }

  /** Stop measuring and return this answer's result (null if there wasn't enough data). */
  endAnswer() {
    this.#recording = false;
    return this.#stats.result();
  }

  stop() {
    this.#running = false;
    this.#recording = false;
    clearTimeout(this.#timer);
    this.#timer = null;
    try { this.#landmarker?.close(); } catch { /* already closed */ }
    this.#landmarker = null;
    for (const track of this.#stream?.getTracks() ?? []) track.stop();
    this.#stream = null;
    if (this.#video) this.#video.srcObject = null;
    this.#video = null;
    this.#stats = new FrameStats();
  }
}
