"""POST /api/evaluate."""

from flask import Blueprint, jsonify

from schemas.evaluation import EvaluateRequest
from services.evaluation_service import evaluate
from utils.errors import parse_json

evaluate_bp = Blueprint("evaluate", __name__)


@evaluate_bp.post("/api/evaluate")
def evaluate_route():
    req = parse_json(EvaluateRequest)
    return jsonify(evaluate(req).model_dump(mode="json"))
