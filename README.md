# AI Interview Analyzer (v2)

A multi-modal mock-interview platform. Upload a resume, answer adaptive questions out loud, and get a scored breakdown of technical depth, communication, vocal pacing and (optionally) eye contact and posture.

- **Frontend:** static HTML/CSS/vanilla JS (ES modules). Deploy to Netlify.
- **Backend:** Flask API. Deploy to Render.
- **Scoring:** a hybrid. An LLM grades answer *content*; pacing and presence are measured directly. With no LLM key, a local TF-IDF/cosine scorer and a built-in question bank take over, so the app always works.

```
ai-interview-analyzer/
├── backend/                 Flask API (deploy to Render)
│   ├── app.py               app factory (gunicorn "app:create_app()")
│   ├── config.py            settings from environment / .env
│   ├── Procfile             Render/Heroku-style start command
│   ├── requirements.txt
│   ├── .env.example
│   ├── routes/              /api/health, /api/generate-questions, /api/follow-up, /api/evaluate
│   ├── services/            llm_client, prompts, question/follow-up/evaluation services
│   ├── scoring/             metrics_scorer, semantic_scorer (TF-IDF), aggregator
│   ├── schemas/             Pydantic request/response/LLM-payload models
│   ├── utils/errors.py      uniform {"error": {...}} envelope
│   └── data/fallback_questions.json
└── frontend/                static site (deploy to Netlify)
    ├── index.html
    ├── config.js            API_BASE_URL lives here (and only here)
    ├── css/                 tokens, base, glass, components, print
    └── js/                  main, state, api, ui, history, resume-parser,
                             interview, speech, metrics, face-tracker,
                             dashboard, charts
```

---

## Run it locally

You need Python 3.11+ (developed on 3.13) and any static file server.

**Backend**

```bash
cd backend
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env               # then edit .env (see below)
python app.py                      # http://localhost:5000
```

Check it: `curl http://localhost:5000/api/health` returns `{"status":"ok","llm_configured":false}` until you add a key.

**Frontend**

```bash
cd frontend
python -m http.server 8080         # http://localhost:8080
```

`config.js` already points at `http://localhost:5000`, and the default `ALLOWED_ORIGINS` includes `http://localhost:8080`, `http://localhost:5500` (VS Code Live Server) and `http://127.0.0.1:5500`.

Use **Chrome or Edge** for voice input. Microphone and camera need `localhost` or HTTPS.

---

## Configuration (backend `.env`)

| Variable | Purpose | Default |
|---|---|---|
| `LLM_PROVIDER` | `openai` (any OpenAI-compatible API) or `anthropic` | `openai` |
| `LLM_API_KEY` | Provider key. **Empty = fully offline mode.** | empty |
| `LLM_BASE_URL` | API base URL | Gemini's OpenAI-compatible endpoint |
| `LLM_MODEL` | Model name | `gemini-2.5-flash` |
| `LLM_TIMEOUT_SEC` | Wait this long before falling back to local scoring | `20` |
| `ALLOWED_ORIGINS` | Comma-separated **frontend** origins allowed by CORS | local dev + placeholder |
| `PORT` | Local port (Render sets its own) | `5000` |
| `MAX_RESUME_CHARS`, `MAX_ANSWER_CHARS` | Input limits | `12000`, `6000` |

Provider presets (Groq, OpenRouter, Anthropic) are commented in `.env.example`. Get a free Gemini key at <https://aistudio.google.com/apikey>.

---

## Deploy

Deploy the backend first (you need its URL for the frontend), then the frontend (you need its URL for CORS).

### 1. Backend on Render

1. Push this repo to GitHub.
2. Render → **New → Web Service** → pick the repo.
3. Settings:
   - **Root Directory:** `backend`
   - **Runtime:** Python 3
   - **Build Command:** `pip install -r requirements.txt`
   - **Start Command:**
     ```
     gunicorn "app:create_app()" --bind 0.0.0.0:$PORT --workers 2 --timeout 60
     ```
     (This is the same command as `backend/Procfile`; Render uses the Start Command field, so the Procfile is there for Heroku-style platforms.)
4. **Environment** → add `LLM_API_KEY`, `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_MODEL`, and `ALLOWED_ORIGINS` (set in step 3 below once you know the Netlify URL). Optionally set `PYTHON_VERSION` (for example `3.12.7`) to pin the Python version.
5. Deploy and note the URL, e.g. `https://your-api.onrender.com`. Check `https://your-api.onrender.com/api/health`.

Notes:
- **Free tier cold starts:** the service sleeps when idle and takes up to about a minute to wake. The app shows "Waking up server…" and the frontend waits up to 60 s (`REQUEST_TIMEOUT_MS`).
- **Memory:** scikit-learn plus two workers can be tight on a 512 MB instance. If the service restarts with out-of-memory errors, use `--workers 1`.
- `--timeout 60` covers the slowest path (LLM grading with a retry). The LLM call itself is capped by `LLM_TIMEOUT_SEC`.

### 2. Frontend on Netlify

1. Edit `frontend/config.js`:
   ```js
   API_BASE_URL: "https://your-api.onrender.com",   // no trailing slash
   ```
2. Netlify → **Add new site → Import from Git** (or drag-and-drop the `frontend/` folder in the Deploy tab).
   - **Base directory:** `frontend` · **Build command:** none · **Publish directory:** `frontend`
3. Note the site URL, e.g. `https://your-site.netlify.app`.

### 3. Connect them (CORS)

Set `ALLOWED_ORIGINS` on Render to the **frontend's** origin, with no trailing slash and no path:

```
ALLOWED_ORIGINS=https://your-site.netlify.app
```

Keep the local origins too if you still develop locally (comma-separated). Redeploy the backend after changing it.

> `API_BASE_URL` (frontend) is where the API is. `ALLOWED_ORIGINS` (backend) is where the browser app is served from. They are different URLs and both must be right.

**Verify CORS** (replace both URLs):

```bash
curl -i -X OPTIONS https://your-api.onrender.com/api/evaluate \
  -H "Origin: https://your-site.netlify.app" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: content-type"
```

You should see `Access-Control-Allow-Origin: https://your-site.netlify.app` in the response. If it is missing, the origin does not match `ALLOWED_ORIGINS` exactly (check `http` vs `https` and trailing slashes).

---

## API

All errors use one envelope: `{"error": {"code", "message", "details"}}`. Scores are integers 0–100.

| Method & path | Purpose |
|---|---|
| `GET /api/health` | `{status, llm_configured}`; also wakes a sleeping server |
| `POST /api/generate-questions` | `{track, difficulty, question_count, resume_text}` → `{source, questions[]}` |
| `POST /api/follow-up` | one optional probe for a weak answer → `{source, needs_follow_up, reason, follow_up}` |
| `POST /api/evaluate` | `{track, difficulty, resume_summary, items[]}` → overall and category scores, strengths, improvements, aggregate metrics, per-question feedback |

`source` is `llm` or `fallback`/`heuristic`; the UI shows an "Offline scoring" badge for the latter.

### How scoring works

| Category | Weight | Computed from |
|---|---|---|
| Technical depth | 40% | LLM (or TF-IDF fallback): accuracy, completeness, concept coverage |
| Communication | 25% | LLM (or fallback): clarity, STAR structure for behavioral questions |
| Vocal pacing | 20% | measured: 50% WPM (ideal 120–150), 30% filler words, 20% long pauses (> 2.5 s) |
| Non-verbal | 15% | measured: 65% eye contact, 35% posture steadiness |

If the webcam is off, the 15% is redistributed proportionally across the other categories. Typed answers have no speaking time, so they are excluded from pacing instead of being penalised. A follow-up question counts half as much as a main question. Blank answers are always scored offline.

---

## Privacy

- The resume PDF is parsed **in the browser**; only the extracted text (capped at 12,000 characters) is sent for question generation.
- Answer transcripts are sent to the backend, and from there to your configured LLM provider, for grading. The backend stores nothing.
- Webcam frames are analysed **on-device** by MediaPipe and are never uploaded or recorded.
- Session history is kept in this browser's `localStorage` (last 20 attempts).

## Browser notes

- **Voice input:** Chrome, Edge and Safari. Firefox has no speech recognition, so the app falls back to typing. Chrome sends audio to Google's speech service, so it needs a connection. Recognisers often drop "um" and "uh", so filler counts lean toward "like", "you know" and "actually".
- **Eye contact and posture:** loads MediaPipe from a CDN only when you switch the toggle on, so it needs a connection and a camera. The thresholds in `frontend/js/face-tracker.js` (`THRESHOLDS`) are geometry-based estimates. Adjust them if your setup is scored too harshly or too leniently.
- **Printing:** "Export scorecard" opens the browser print dialog; choose "Save as PDF". Charts are redrawn in a light theme for paper.

## Third-party scripts and integrity (SRI)

`index.html` loads Chart.js 4.4.7 (jsDelivr) and PDF.js 3.11.174 (cdnjs) from CDNs, plus the Inter font from Google Fonts. No Subresource Integrity hashes are included. To add them, generate a hash for each file and add it to the tag:

```bash
curl -s https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.js \
  | openssl dgst -sha384 -binary | openssl base64 -A
# <script ... integrity="sha384-<hash>" crossorigin="anonymous">
```

Do the same for the PDF.js script. The PDF.js worker (`pdf.worker.min.js`) is fetched by PDF.js itself and cannot carry an SRI attribute; if you need a strict setup, self-host both PDF.js files in `frontend/` and point `GlobalWorkerOptions.workerSrc` at the local copy.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Status chip says "Server unreachable" | Wrong `API_BASE_URL`, backend asleep or down. Click the chip to retry. |
| Browser console shows a CORS error | `ALLOWED_ORIGINS` does not match the site's exact origin. Use the curl check above. |
| Chip says "Offline scoring" | The backend has no `LLM_API_KEY`, or the key is empty. Questions come from the built-in bank. |
| Results badge says "Offline scoring" though a key is set | The LLM call failed or timed out; check the Render logs. The fallback is deliberate. |
| Mic button does nothing | Page is not on `localhost`/HTTPS, mic permission is blocked, or the browser lacks speech recognition (use the "Type instead" option). |
| Camera toggle turns itself off | Camera permission denied, camera in use, or MediaPipe could not be downloaded. The interview continues without it. |
