/**
 * Frontend runtime configuration - the only file you edit per environment.
 *
 * API_BASE_URL  Where the Flask backend lives (no trailing slash).
 *                 Local:       http://localhost:5000
 *                 Production:  https://your-api.onrender.com
 *               Whatever you put here must also be listed in the backend's
 *               ALLOWED_ORIGINS (that is the *frontend's* origin, e.g. your
 *               Netlify URL, not this API URL).
 *
 * REQUEST_TIMEOUT_MS  How long the browser waits for an API response.
 *               Generous on purpose: Render's free tier can take ~30-60s to
 *               wake from sleep, and grading a full interview takes a while.
 */
window.APP_CONFIG = Object.freeze({
  API_BASE_URL: "http://localhost:5000",
  REQUEST_TIMEOUT_MS: 60000,
});
