/**
 * resume-parser.js - PDF resume upload, parsed entirely in the browser.
 *
 * Uses PDF.js (global `pdfjsLib`, loaded from the CDN in index.html). Only the
 * extracted text ever leaves the device, and only when questions are generated.
 */

import { getState, subscribe, update } from "./state.js";
import { byId, pluralize, toast } from "./ui.js";

const PDFJS_WORKER_SRC =
  "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js"; // keep in step with the <script> version

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PAGES = 8;
const MAX_TEXT_CHARS = 20000;
const MIN_TEXT_CHARS = 100; // less than this almost always means a scanned image

const DEFAULT_HINT = "No resume? You'll get standard questions for the track you pick.";
const LOADED_HINT = "Resume loaded. Your questions will be tailored to it.";

/** Error whose message is safe to show to the user. */
export class ResumeError extends Error {
  constructor(message) {
    super(message);
    this.name = "ResumeError";
  }
}

/* -------------------------------------------------------------- Extraction */

/**
 * Join PDF.js text runs into readable text using their positions: a new line
 * when the baseline moves, a space only when there is a real horizontal gap
 * (so words split across runs are not broken apart).
 */
export function assembleText(items) {
  let text = "";
  let prev = null;

  for (const item of items) {
    if (typeof item.str !== "string") continue;
    const t = item.transform;
    const x = t?.[4];
    const y = t?.[5];
    const size = Math.abs(t?.[3]) || item.height || 10;

    if (prev) {
      if (x === undefined || y === undefined) {
        if (!/\s$/.test(text)) text += " ";
      } else if (Math.abs(y - prev.y) > size * 0.5) {
        if (!text.endsWith("\n")) text += "\n";
      } else if (x - prev.endX > size * 0.15 && !/\s$/.test(text)) {
        text += " ";
      }
    }

    text += item.str;
    if (item.hasEOL && !text.endsWith("\n")) text += "\n";
    prev = { y, endX: (x ?? 0) + (item.width ?? 0) };
  }
  return text;
}

/** Tidy extracted text: whitespace, line-wrap hyphens, runaway blank lines. */
export function normalizeResumeText(raw) {
  return String(raw)
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/-\n(?=[a-z])/g, "") // "develop-\nment" -> "development"
    .replace(/[ \t ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function mapPdfError(error) {
  switch (error?.name) {
    case "PasswordException":
      return new ResumeError("This PDF is password-protected. Remove the password and try again.");
    case "InvalidPDFException":
      return new ResumeError("That file doesn't look like a valid PDF.");
    default:
      return new ResumeError("Couldn't read that PDF. Try exporting it again.");
  }
}

/**
 * Extract text from a PDF File.
 * @param {File} file
 * @param {{pdfjs?: object, onProgress?: (page: number, total: number) => void}} [options]
 * @returns {Promise<{text: string, pageCount: number, charCount: number, truncated: boolean}>}
 */
export async function parseResumePdf(file, { pdfjs = globalThis.pdfjsLib, onProgress } = {}) {
  const looksLikePdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (!looksLikePdf) throw new ResumeError("Please choose a PDF file.");
  if (file.size > MAX_FILE_BYTES) {
    throw new ResumeError(`That PDF is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  }
  if (!pdfjs) {
    throw new ResumeError("The PDF reader didn't load. Check your connection and refresh the page.");
  }
  if (!pdfjs.GlobalWorkerOptions.workerSrc) pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;

  let pdf;
  try {
    pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  } catch (error) {
    throw mapPdfError(error);
  }

  try {
    const pagesToRead = Math.min(pdf.numPages, MAX_PAGES);
    const pages = [];
    for (let number = 1; number <= pagesToRead; number += 1) {
      onProgress?.(number, pagesToRead);
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      pages.push(assembleText(content.items));
    }

    const text = normalizeResumeText(pages.join("\n\n")).slice(0, MAX_TEXT_CHARS);
    if (text.length < MIN_TEXT_CHARS) {
      throw new ResumeError(
        "Almost no text could be read. This looks like a scanned PDF; try a text-based export.",
      );
    }
    return {
      text,
      pageCount: pdf.numPages,
      charCount: text.length,
      truncated: pdf.numPages > MAX_PAGES,
    };
  } catch (error) {
    throw error instanceof ResumeError ? error : mapPdfError(error);
  } finally {
    await pdf.destroy?.();
  }
}

/* ---------------------------------------------------------------------- UI */

function renderResume(resume) {
  const hasFile = Boolean(resume.fileName);
  byId("dropzone").hidden = hasFile;
  byId("resume-file-info").hidden = !hasFile;
  byId("resume-file-name").textContent = resume.fileName;
  byId("resume-file-meta").textContent = hasFile
    ? `${pluralize(resume.pageCount, "page")} · ${resume.charCount.toLocaleString()} characters`
    : "";
  byId("setup-hint").textContent = hasFile ? LOADED_HINT : DEFAULT_HINT;
}

function showError(message) {
  const el = byId("resume-error");
  el.textContent = message;
  el.hidden = !message;
}

const hasFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes("Files");

/** Wire the drop zone, file input and remove button. Call once at startup. */
export function initResumeUpload() {
  const dropzone = byId("dropzone");
  const input = byId("resume-input");
  let parseToken = 0; // lets a newer upload (or Remove) cancel a slower earlier one

  const clearResume = () =>
    update("resume", { fileName: "", pageCount: 0, charCount: 0, text: "" });

  async function handleFile(file) {
    if (!file) return;
    const token = ++parseToken;
    showError("");

    // Show the file chip immediately with a "reading" status.
    byId("dropzone").hidden = true;
    byId("resume-file-info").hidden = false;
    byId("resume-file-name").textContent = file.name;
    byId("resume-file-meta").textContent = "Reading PDF…";

    try {
      const result = await parseResumePdf(file);
      if (token !== parseToken) return;
      update("resume", {
        fileName: file.name,
        pageCount: result.pageCount,
        charCount: result.charCount,
        text: result.text,
      });
      if (result.truncated) toast(`Only the first ${MAX_PAGES} pages were read.`);
    } catch (error) {
      if (token !== parseToken) return;
      if (!(error instanceof ResumeError)) console.error("[resume] unexpected error:", error);
      clearResume();
      showError(error instanceof ResumeError ? error.message : "Couldn't read that PDF.");
    } finally {
      input.value = ""; // allow choosing the same file again
    }
  }

  input.addEventListener("change", () => handleFile(input.files?.[0]));

  dropzone.addEventListener("dragenter", (event) => {
    if (hasFiles(event)) dropzone.classList.add("is-dragover");
  });
  dropzone.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    dropzone.classList.add("is-dragover");
  });
  dropzone.addEventListener("dragleave", (event) => {
    if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove("is-dragover");
  });
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("is-dragover");
    handleFile(event.dataTransfer?.files?.[0]);
  });

  // A PDF dropped outside the zone would make the browser navigate away from the app.
  for (const type of ["dragover", "drop"]) {
    document.addEventListener(type, (event) => {
      if (hasFiles(event)) event.preventDefault();
    });
  }

  byId("btn-remove-resume").addEventListener("click", () => {
    parseToken += 1; // cancel any parse still running
    showError("");
    clearResume();
    input.value = "";
  });

  renderResume(getState().resume);
  subscribe((state) => renderResume(state.resume), ["resume"]);
}
