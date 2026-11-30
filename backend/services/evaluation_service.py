"""Hybrid evaluation pipeline.

  content grades (accuracy, clarity, completeness, STAR, feedback)
      <- LLM when available, else the offline TF-IDF scorer
  vocal and non-verbal scores
      <- always deterministic (scoring/metrics_scorer.py)
  category + overall scores
      <- always deterministic (scoring/aggregator.py)

If the LLM fails, times out, returns invalid JSON, or grades fewer than half
the answers, the whole report falls back to the offline scorer.
"""

from __future__ import annotations

import logging

from config import settings
from schemas.common import QuestionType
from schemas.evaluation import (
    EvaluateRequest,
    EvaluateResponse,
    EvaluationItem,
    LLMEvaluationPayload,
    LLMQuestionGrade,
    QuestionEvaluation,
    QuestionScores,
)
from scoring.aggregator import category_scores, overall_score, star_alignment
from scoring.metrics_scorer import WPM_OPTIMAL_MAX, WPM_OPTIMAL_MIN, MetricsSummary, summarize
from scoring.semantic_scorer import MIN_WORDS, detect_star, grade_item
from services.llm_client import LLMError, generate, is_available
from services.prompts import evaluation_prompt

log = logging.getLogger(__name__)

MAX_BULLETS = 4
_CATEGORY_NAMES = {
    "technical_depth": "technical depth",
    "communication_clarity": "communication clarity",
    "vocal_pacing": "vocal pacing",
    "non_verbal_presence": "non-verbal presence",
}


# ------------------------------------------------------------------- LLM

def _word_count(text: str) -> int:
    return len(text.split())


def _try_llm(req: EvaluateRequest) -> tuple[dict[str, LLMQuestionGrade], LLMEvaluationPayload] | None:
    """Return (grades by question_id, payload) or None to trigger the full fallback."""
    if not is_available():
        return None

    system, user = evaluation_prompt(req.track, req.difficulty, req.resume_summary, req.items)
    try:
        payload = generate(
            LLMEvaluationPayload,
            system,
            user,
            max_tokens=min(8000, 1500 + 700 * len(req.items)),
            temperature=0.3,
            timeout_sec=settings.llm_timeout_sec * 2,   # grading many answers takes longer
        )
    except LLMError as exc:
        log.warning("Evaluation fell back to offline scoring: %s", exc)
        return None

    valid_ids = {item.question_id for item in req.items}
    grades: dict[str, LLMQuestionGrade] = {}
    for grade in payload.questions:
        if grade.question_id in valid_ids:
            grades.setdefault(grade.question_id, grade)

    missing = [i for i in req.items if i.question_id not in grades]
    if len(missing) > len(req.items) / 2:
        log.warning("LLM graded only %d/%d answers; using offline scoring", len(grades), len(req.items))
        return None

    for item in missing:  # patch small gaps locally
        grades[item.question_id] = grade_item(item)

    # Never let the LLM reward a blank answer.
    for item in req.items:
        if _word_count(item.answer) < MIN_WORDS:
            grades[item.question_id] = grade_item(item)

    return grades, payload


# ------------------------------------------------------------ Assembly

def _to_evaluation(item: EvaluationItem, grade: LLMQuestionGrade) -> QuestionEvaluation:
    star = None
    if item.type == QuestionType.behavioral:
        star = grade.star if grade.star is not None else detect_star(item.answer)
    return QuestionEvaluation(
        question_id=item.question_id,
        parent_id=item.parent_id,
        scores=QuestionScores(
            technical_accuracy=grade.technical_accuracy,
            clarity=grade.clarity,
            completeness=grade.completeness,
            star_alignment=star_alignment(star) if star is not None else None,
        ),
        star=star,
        matched_concepts=grade.matched_concepts,
        missing_concepts=grade.missing_concepts,
        feedback=grade.feedback,
        ideal_answer=grade.ideal_answer,
    )


# ------------------------------------------------------ Offline narrative

def _offline_narrative(
    req: EvaluateRequest, metrics: MetricsSummary, categories, overall: int
) -> tuple[str, list[str], list[str]]:
    scores = {k: v for k, v in categories.model_dump().items() if v is not None}
    best = max(scores, key=scores.get)
    worst = min(scores, key=scores.get)
    summary = (
        f"Your overall interview readiness is {overall}/100. Your strongest area was "
        f"{_CATEGORY_NAMES[best]} ({scores[best]}) and the biggest opportunity is "
        f"{_CATEGORY_NAMES[worst]} ({scores[worst]}). This report used offline scoring "
        "(keyword and structure analysis), so treat it as a guide to coverage and delivery "
        "rather than a judgement of factual correctness."
    )

    agg = metrics.aggregate
    words = sum(i.metrics.word_count for i in req.items)
    fillers_per_100 = agg.total_fillers / words * 100 if words else 0
    top_fillers = ", ".join(f"'{w}'" for w in list(agg.filler_breakdown)[:2])

    strengths: list[str] = []
    if categories.technical_depth >= 75:
        strengths.append("You covered most of the key concepts in your answers.")
    if categories.communication_clarity >= 75:
        strengths.append("Your answers were well structured and easy to follow.")
    if agg.wpm_in_optimal_zone_pct >= 60:
        strengths.append(f"Your pace stayed in the {WPM_OPTIMAL_MIN}-{WPM_OPTIMAL_MAX} WPM sweet spot for most answers.")
    if words and fillers_per_100 <= 2:
        strengths.append("You used very few filler words.")
    if (categories.non_verbal_presence or 0) >= 75:
        strengths.append("You held steady eye contact and posture.")
    if not strengths:
        strengths.append("You completed the full interview, which is the first step to improving.")

    improvements: list[str] = []
    if categories.technical_depth < 60:
        improvements.append("Cover more key concepts per question: start with a direct answer, then explain how it works.")
    if categories.communication_clarity < 60:
        improvements.append("Signpost your structure ('first', 'because', 'as a result'); for behavioral answers use STAR.")
    if agg.avg_wpm > 160:
        improvements.append(f"You averaged {agg.avg_wpm:.0f} WPM; slow down toward {WPM_OPTIMAL_MIN}-{WPM_OPTIMAL_MAX}.")
    elif 0 < agg.avg_wpm < 110:
        improvements.append(f"You averaged {agg.avg_wpm:.0f} WPM; speak a little faster, toward {WPM_OPTIMAL_MIN}-{WPM_OPTIMAL_MAX}.")
    if fillers_per_100 > 4:
        improvements.append(f"Reduce filler words ({top_fillers or 'um, uh'}); pause silently instead.")
    if agg.total_long_pauses >= 3:
        improvements.append(f"You had {agg.total_long_pauses} long pauses; jot a one-line outline in your head before answering.")
    if categories.non_verbal_presence is not None and categories.non_verbal_presence < 60:
        improvements.append("Look at the camera more consistently and keep your head steady while answering.")
    if not improvements:
        improvements.append("Keep practicing with harder questions to stay sharp.")

    return summary, strengths[:MAX_BULLETS], improvements[:MAX_BULLETS]


# ------------------------------------------------------------------ Public

def evaluate(req: EvaluateRequest) -> EvaluateResponse:
    metrics = summarize([item.metrics for item in req.items])

    llm_result = _try_llm(req)
    if llm_result is not None:
        grades, payload = llm_result
        source = "llm"
    else:
        grades = {item.question_id: grade_item(item) for item in req.items}
        payload = None
        source = "fallback"

    evaluations = [_to_evaluation(item, grades[item.question_id]) for item in req.items]
    categories = category_scores(evaluations, metrics.vocal_pacing, metrics.non_verbal_presence)
    overall = overall_score(categories)

    if payload is not None:
        summary = payload.summary
        strengths, improvements = payload.strengths, payload.improvements
    else:
        summary, strengths, improvements = _offline_narrative(req, metrics, categories, overall)

    return EvaluateResponse(
        source=source,
        overall_score=overall,
        category_scores=categories,
        summary=summary,
        strengths=strengths,
        improvements=improvements,
        aggregate_metrics=metrics.aggregate,
        questions=evaluations,
    )
