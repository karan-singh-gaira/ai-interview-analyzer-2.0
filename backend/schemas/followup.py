"""Schemas for POST /api/follow-up."""

from __future__ import annotations

from enum import Enum
from typing import Literal

from pydantic import Field, field_validator, model_validator

from config import settings
from schemas.common import (
    ID_PATTERN,
    Concepts,
    Difficulty,
    Question,
    QuestionType,
    RequestModel,
    ResponseModel,
    Track,
)

# "heuristic" = decided locally (no LLM call, or the LLM failed).
FollowUpSource = Literal["llm", "heuristic"]


class FollowUpReason(str, Enum):
    too_brief = "too_brief"
    vague = "vague"
    missed_concept = "missed_concept"
    none = "none"


class FollowUpRequest(RequestModel):
    track: Track
    difficulty: Difficulty
    question: Question
    answer: str = ""
    duration_sec: float = Field(default=0, ge=0, le=3600)

    @field_validator("answer", mode="before")
    @classmethod
    def _trim_answer(cls, value):
        if value is None:
            return ""
        if isinstance(value, str):
            return value.strip()[: settings.max_answer_chars]
        return value


class FollowUpQuestion(ResponseModel):
    id: str = Field(pattern=ID_PATTERN)  # e.g. "q1-f1"
    parent_id: str = Field(pattern=ID_PATTERN)
    text: str = Field(min_length=5, max_length=600)
    type: QuestionType
    expected_concepts: Concepts = Field(default_factory=list)


class FollowUpResponse(ResponseModel):
    source: FollowUpSource
    needs_follow_up: bool
    reason: FollowUpReason
    follow_up: FollowUpQuestion | None = None

    @model_validator(mode="after")
    def _consistent(self):
        if self.needs_follow_up:
            if self.follow_up is None:
                raise ValueError("follow_up is required when needs_follow_up is true")
            if self.reason == FollowUpReason.none:
                raise ValueError("reason must not be 'none' when a follow-up is needed")
        else:
            if self.follow_up is not None:
                raise ValueError("follow_up must be null when needs_follow_up is false")
            if self.reason != FollowUpReason.none:
                raise ValueError("reason must be 'none' when no follow-up is needed")
        return self


# --- Strict schema for the raw LLM output ---------------------------------
# The service adds id / parent_id / type itself.

class LLMFollowUpPayload(ResponseModel):
    needs_follow_up: bool
    reason: FollowUpReason = FollowUpReason.none
    follow_up_text: str | None = None
    expected_concepts: Concepts = Field(default_factory=list)

    @model_validator(mode="after")
    def _text_present(self):
        if self.needs_follow_up and not (self.follow_up_text and len(self.follow_up_text) >= 5):
            raise ValueError("follow_up_text is required when needs_follow_up is true")
        return self
