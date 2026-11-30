"""Flask application factory for the AI Interview Analyzer API.

Local:   python app.py
Render:  gunicorn "app:create_app()" --bind 0.0.0.0:$PORT --workers 2 --timeout 60
"""

from __future__ import annotations

import logging

from flask import Flask, jsonify
from flask_cors import CORS

from config import settings
from routes.evaluate import evaluate_bp
from routes.health import health_bp
from routes.questions import questions_bp
from utils.errors import register_error_handlers

MAX_REQUEST_BYTES = 1 * 1024 * 1024   # 1 MB: plenty for 14 answers + a resume


def create_app() -> Flask:
    logging.basicConfig(
        level=logging.DEBUG if settings.debug else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = MAX_REQUEST_BYTES
    app.json.ensure_ascii = False          # keep non-ASCII text readable in responses
    app.json.sort_keys = False

    origins = "*" if "*" in settings.allowed_origins else settings.allowed_origins
    CORS(
        app,
        resources={r"/api/*": {"origins": origins}},
        methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type"],
        max_age=600,
    )

    register_error_handlers(app)
    app.register_blueprint(health_bp)
    app.register_blueprint(questions_bp)
    app.register_blueprint(evaluate_bp)

    @app.get("/")
    def index():
        return jsonify({"service": "ai-interview-analyzer-api", "version": 2, "health": "/api/health"})

    @app.after_request
    def harden(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    logging.getLogger(__name__).info(
        "Started. LLM: %s",
        f"{settings.llm_provider}/{settings.llm_model}" if settings.llm_configured else "not configured (offline mode)",
    )
    return app


if __name__ == "__main__":
    create_app().run(host="0.0.0.0", port=settings.port, debug=settings.debug)
