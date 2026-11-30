"""POST /api/generate-questions and POST /api/follow-up."""

from flask import Blueprint, jsonify

from schemas.followup import FollowUpRequest
from schemas.questions import GenerateQuestionsRequest
from services.followup_service import decide_follow_up
from services.question_service import generate_questions
from utils.errors import parse_json

questions_bp = Blueprint("questions", __name__)


@questions_bp.post("/api/generate-questions")
def generate_questions_route():
    req = parse_json(GenerateQuestionsRequest)
    return jsonify(generate_questions(req).model_dump(mode="json"))


@questions_bp.post("/api/follow-up")
def follow_up_route():
    req = parse_json(FollowUpRequest)
    return jsonify(decide_follow_up(req).model_dump(mode="json"))
