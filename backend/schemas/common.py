"""Shared enums and models used by several endpoints."""

from __future__ import annotations

from enum import Enum
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field

MAX_CONCEPTS = 12
ID_PATTERN = r"^[A-Za-z0-9_-]{1,32}$"


class Track(str, Enum):
    software_developer = "software_developer"
    ai_ml_engineer = "ai_ml_engineer"
    data_analyst = "data_analyst"
    behavioral_hr = "behavioral_hr"


class Difficulty(str, Enum):
    easy = "easy"
    medium = "medium"
    hard = "hard"


class QuestionType(str, Enum):
    technical = "technical"
    behavioral = "behavioral"


# Where a result came from; the UI shows an "offline scoring" badge for fallback.
Source = Literal["llm", "fallback"]


class RequestModel(BaseModel):
    """Base for request bodies: trim strings, ignore unknown keys (frontend can evolve)."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="ignore")


class ResponseModel(BaseModel):
    """Base for response bodies and LLM payloads."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="ignore")


def _clean_concepts(value):
    """Trim, drop blanks, de-duplicate (case-insensitive) and cap the list."""
    if not isinstance(value, list):
        return value
    seen: set[str] = set()
    cleaned: list[str] = []
    for item in value:
        text = str(item).strip()
        key = text.lower()
        if text and key not in seen:
            seen.add(key)
            cleaned.append(text)
    return cleaned[:MAX_CONCEPTS]


Concepts = Annotated[list[str], BeforeValidator(_clean_concepts)]


class Question(ResponseModel):
    """A single interview question. Also accepted back from the client as input."""

    id: str = Field(pattern=ID_PATTERN)
    text: str = Field(min_length=5, max_length=1000)
    type: QuestionType
    topic: str = Field(default="", max_length=120)
    expected_concepts: Concepts = Field(default_factory=list)


class SpeechMetrics(RequestModel):
    """Per-answer vocal and non-verbal metrics measured in the browser."""

    duration_sec: float = Field(default=0, ge=0, le=3600)
    word_count: int = Field(default=0, ge=0, le=20000)
    wpm: float = Field(default=0, ge=0, le=600)
    filler_count: int = Field(default=0, ge=0, le=5000)
    filler_breakdown: dict[str, Annotated[int, Field(ge=0, le=5000)]] = Field(
        default_factory=dict
    )
    long_pause_count: int = Field(default=0, ge=0, le=500)  # silences > 2.5s
    longest_pause_sec: float = Field(default=0, ge=0, le=3600)
    eye_contact_pct: float | None = Field(default=None, ge=0, le=100)
    posture_stability_pct: float | None = Field(default=None, ge=0, le=100)


class ErrorDetail(BaseModel):
    field: str
    message: str


class ErrorBody(BaseModel):
    code: str
    message: str
    details: list[ErrorDetail] = Field(default_factory=list)


class ErrorResponse(BaseModel):
    error: ErrorBody