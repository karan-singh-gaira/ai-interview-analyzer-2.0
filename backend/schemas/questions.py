"""Schemas for POST /api/generate-questions."""

from __future__ import annotations

import re
from typing import Literal

from pydantic import Field, field_validator

from config import settings
from schemas.common import (
    Concepts,
    Difficulty,
    Question,
    QuestionType,
    RequestModel,
    ResponseModel,
    Source,
    Track,
)


class GenerateQuestionsRequest(RequestModel):
    track: Track
    difficulty: Difficulty
    question_count: Literal[3, 5, 7]
    resume_text: str = ""

    @field_validator("resume_text", mode="before")
    @classmethod
    def _normalize_resume(cls, value):
        """Collapse whitespace and truncate (rather than reject) overly long resumes."""
        if value is None:
            return ""
        if not isinstance(value, str):
            return value
        collapsed = re.sub(r"\s+", " ", value).strip()
        return collapsed[: settings.max_resume_chars]


class GenerateQuestionsResponse(ResponseModel):
    source: Source
    questions: list[Question] = Field(min_length=1)


# --- Strict schema for the raw LLM output -------------------------------
# The LLM does not assign ids; question_service adds "q1", "q2", ... itself.

class LLMQuestionItem(ResponseModel):
    text: str = Field(min_length=5, max_length=1000)
    type: QuestionType
    topic: str = Field(default="", max_length=120)
    expected_concepts: Concepts = Field(default_factory=list)


class LLMQuestionsPayload(ResponseModel):
    questions: list[LLMQuestionItem] = Field(min_length=1)