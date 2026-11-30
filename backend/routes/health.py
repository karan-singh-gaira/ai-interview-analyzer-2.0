"""GET /api/health - liveness check (also used by Render) and LLM status."""

from flask import Blueprint, jsonify

from services.llm_client import is_available

health_bp = Blueprint("health", __name__)


@health_bp.get("/api/health")
def health():
    return jsonify({"status": "ok", "llm_configured": is_available()})
