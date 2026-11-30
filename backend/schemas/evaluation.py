"""Schemas for POST /api/evaluate."""

from __future__ import annotations

from typing import Annotated

from pydantic import BeforeValidator, Field, field_validator, model_validator

from config import settings
from schemas.common import (
    ID_PATTERN,
    Concepts,
    Difficulty,
    QuestionType,
    RequestModel,
    ResponseModel,
    SpeechMetrics,
    Source,
    Track,
)

MAX_ITEMS = 14          # up to 7 main questions + 7 follow-ups
MAX_BULLETS = 6
MAX_SUMMARY_CHARS = 2000

# Strict 0-100 integer used in every response we send.
Score = Annotated[int, Field(ge=0, le=100)]


# ---------------------------------------------------------------- Request

class EvaluationItem(RequestModel):
    question_id: str = Field(pattern=ID_PATTERN)
    parent_id: str | None = Field(default=None, pattern=ID_PATTERN)
    question: str = Field(min_length=5, max_length=1000)
    type: QuestionType
    expected_concepts: Concepts = Field(default_factory=list)
    answer: str = ""
    metrics: SpeechMetrics = Field(default_factory=SpeechMetrics)

    @field_validator("answer", mode="before")
    @classmethod
    def _trim_answer(cls, value):
        if value is None:
            return ""
        if isinstance(value, str):
            return value.strip()[: settings.max_answer_chars]
        return value


class EvaluateRequest(RequestModel):
    track: Track
    difficulty: Difficulty
    resume_summary: str = ""
    items: list[EvaluationItem] = Field(min_length=1, max_length=MAX_ITEMS)

    @field_validator("resume_summary", mode="before")
    @classmethod
    def _trim_summary(cls, value):
        if value is None:
            return ""
        if isinstance(value, str):
            return value.strip()[:2000]
        return value

    @model_validator(mode="after")
    def _unique_ids(self):
        ids = [item.question_id for item in self.items]
        if len(ids) != len(set(ids)):
            raise ValueError("items must have unique question_id values")
        return self


# --------------------------------------------------------------- Response

class CategoryScores(ResponseModel):
    technical_depth: Score
    communication_clarity: Score
    vocal_pacing: Score
    non_verbal_presence: Score | None = None  # null when webcam tracking was off


class AggregateMetrics(ResponseModel):
    avg_wpm: float = Field(ge=0)
    wpm_in_optimal_zone_pct: Score  # share of answers within 120-150 WPM
    total_fillers: int = Field(ge=0)
    filler_breakdown: dict[str, int] = Field(default_factory=dict)
    total_long_pauses: int = Field(ge=0)
    avg_eye_contact_pct: float | None = Field(default=None, ge=0, le=100)
    avg_posture_stability_pct: float | None = Field(default=None, ge=0, le=100)


class QuestionScores(ResponseModel):
    technical_accuracy: Score
    clarity: Score
    completeness: Score
    star_alignment: Score | None = None  # null for technical questions


class StarCoverage(ResponseModel):
    situation: bool = False
    task: bool = False
    action: bool = False
    result: bool = False


class QuestionEvaluation(ResponseModel):
    question_id: str = Field(pattern=ID_PATTERN)
    parent_id: str | None = Field(default=None, pattern=ID_PATTERN)
    scores: QuestionScores
    star: StarCoverage | None = None  # null for technical questions
    matched_concepts: Concepts = Field(default_factory=list)
    missing_concepts: Concepts = Field(default_factory=list)
    feedback: str = Field(min_length=1)
    ideal_answer: str = Field(min_length=1)

    @model_validator(mode="after")
    def _star_consistent(self):
        if (self.star is None) != (self.scores.star_alignment is None):
            raise ValueError("star and scores.star_alignment must both be set or both be null")
        return self


class EvaluateResponse(ResponseModel):
    source: Source
    overall_score: Score
    category_scores: CategoryScores
    summary: str = Field(min_length=1)
    strengths: list[str] = Field(default_factory=list)
    improvements: list[str] = Field(default_factory=list)
    aggregate_metrics: AggregateMetrics
    questions: list[QuestionEvaluation] = Field(min_length=1)


# ------------------------------------------- Strict schema for LLM output
# The LLM grades content only. Pacing, filler, pause and eye-contact scores
# are computed deterministically in scoring/metrics_scorer.py.

def _coerce_score(value):
    """LLMs return 78.5, "78" or "78%"; round, clamp to 0-100, keep junk invalid."""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return max(0, min(100, round(value)))
    if isinstance(value, str):
        try:
            return max(0, min(100, round(float(value.strip().rstrip("%")))))
        except ValueError:
            return value
    return value


def _clean_bullets(value):
    if not isinstance(value, list):
        return value
    cleaned = [str(item).strip() for item in value if str(item).strip()]
    return cleaned[:MAX_BULLETS]


LLMScore = Annotated[int, BeforeValidator(_coerce_score)]
Bullets = Annotated[list[str], BeforeValidator(_clean_bullets)]


class LLMQuestionGrade(ResponseModel):
    question_id: str = Field(pattern=ID_PATTERN)
    technical_accuracy: LLMScore
    clarity: LLMScore
    completeness: LLMScore
    star: StarCoverage | None = None  # only for behavioral questions
    matched_concepts: Concepts = Field(default_factory=list)
    missing_concepts: Concepts = Field(default_factory=list)
    feedback: str = Field(min_length=1)
    ideal_answer: str = Field(min_length=1)


class LLMEvaluationPayload(ResponseModel):
    summary: str = Field(min_length=1)
    strengths: Bullets = Field(default_factory=list)
    improvements: Bullets = Field(default_factory=list)
    questions: list[LLMQuestionGrade] = Field(min_length=1)
