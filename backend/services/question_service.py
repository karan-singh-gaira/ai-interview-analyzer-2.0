"""Question generation: LLM first, built-in bank when the LLM is unavailable."""

from __future__ import annotations

import json
import logging
import random
from functools import lru_cache
from pathlib import Path

from schemas.common import Difficulty, Question, QuestionType, Track
from schemas.questions import (
    GenerateQuestionsRequest,
    GenerateQuestionsResponse,
    LLMQuestionsPayload,
)
from services.llm_client import LLMError, generate, is_available
from services.prompts import question_mix, questions_prompt

log = logging.getLogger(__name__)

_BANK_PATH = Path(__file__).resolve().parent.parent / "data" / "fallback_questions.json"
_ADJACENT = {
    Difficulty.easy: [Difficulty.medium, Difficulty.hard],
    Difficulty.medium: [Difficulty.easy, Difficulty.hard],
    Difficulty.hard: [Difficulty.medium, Difficulty.easy],
}


# ---------------------------------------------------------------- Fallback

@lru_cache(maxsize=1)
def _load_bank() -> dict:
    return json.loads(_BANK_PATH.read_text(encoding="utf-8"))


def _resume_hits(entry: dict, resume_lower: str) -> int:
    """How many of a question's concepts the resume mentions (cheap tailoring)."""
    if not resume_lower:
        return 0
    return sum(1 for c in entry["expected_concepts"] if c.lower() in resume_lower)


def _pick(
    pools: dict[str, list[dict]],
    difficulty: Difficulty,
    n: int,
    resume_lower: str,
    rng: random.Random,
) -> list[dict]:
    """Take n questions at `difficulty`, topping up from adjacent levels if short.

    Within a level, questions matching the resume come first; ties are random.
    """
    chosen: list[dict] = []
    for level in [difficulty, *_ADJACENT[difficulty]]:
        candidates = list(pools.get(level.value, []))
        candidates.sort(key=lambda q: (-_resume_hits(q, resume_lower), rng.random()))
        chosen.extend(candidates[: n - len(chosen)])
        if len(chosen) >= n:
            break
    return chosen


def _order(technical: list[Question], behavioral: list[Question]) -> list[Question]:
    """Warm up with a behavioral question, then alternate technical / behavioral."""
    if not technical or not behavioral:
        return technical + behavioral
    ordered = [behavioral[0]]
    tech, beh = list(technical), list(behavioral[1:])
    while tech or beh:
        if tech:
            ordered.append(tech.pop(0))
        if beh:
            ordered.append(beh.pop(0))
    return ordered


def fallback_questions(
    track: Track,
    difficulty: Difficulty,
    count: int,
    resume_text: str = "",
    rng: random.Random | None = None,
) -> list[Question]:
    """Role-specific questions from the offline bank (ids q1..qN)."""
    rng = rng or random.Random()
    bank = _load_bank()
    resume_lower = resume_text.lower()
    n_technical, n_behavioral = question_mix(track, count)

    def build(entries: list[dict], qtype: QuestionType) -> list[Question]:
        return [
            Question(
                id="tmp",
                text=e["text"],
                type=qtype,
                topic=e.get("topic", ""),
                expected_concepts=e["expected_concepts"],
            )
            for e in entries
        ]

    technical: list[Question] = []
    if n_technical:
        technical = build(
            _pick(bank["tracks"][track.value], difficulty, n_technical, resume_lower, rng),
            QuestionType.technical,
        )
    behavioral = build(
        _pick(bank["behavioral"], difficulty, n_behavioral, resume_lower, rng),
        QuestionType.behavioral,
    )

    ordered = _order(technical, behavioral)
    return [q.model_copy(update={"id": f"q{i}"}) for i, q in enumerate(ordered, start=1)]


# ------------------------------------------------------------------ Public

def generate_questions(req: GenerateQuestionsRequest) -> GenerateQuestionsResponse:
    """LLM-tailored questions, or the offline bank if the LLM is off or fails."""
    if is_available():
        try:
            system, user = questions_prompt(
                req.track, req.difficulty, req.question_count, req.resume_text
            )
            payload = generate(
                LLMQuestionsPayload, system, user, max_tokens=2500, temperature=0.6
            )
            return GenerateQuestionsResponse(
                source="llm", questions=_finalize_llm(payload, req)
            )
        except LLMError as exc:
            log.warning("Question generation fell back to the offline bank: %s", exc)

    return GenerateQuestionsResponse(
        source="fallback",
        questions=fallback_questions(
            req.track, req.difficulty, req.question_count, req.resume_text
        ),
    )


def _finalize_llm(payload: LLMQuestionsPayload, req: GenerateQuestionsRequest) -> list[Question]:
    """De-duplicate, trim to the requested count, top up from the bank if short."""
    seen: set[str] = set()
    questions: list[Question] = []
    for item in payload.questions:
        key = item.text.casefold()
        if key in seen:
            continue
        seen.add(key)
        questions.append(
            Question(
                id="tmp",
                text=item.text,
                type=item.type,
                topic=item.topic,
                expected_concepts=item.expected_concepts,
            )
        )
    questions = questions[: req.question_count]

    if len(questions) < req.question_count:
        log.warning(
            "LLM returned %d/%d usable questions; topping up from the bank",
            len(questions),
            req.question_count,
        )
        spare = fallback_questions(
            req.track, req.difficulty, req.question_count, req.resume_text
        )
        for q in spare:
            if len(questions) >= req.question_count:
                break
            if q.text.casefold() not in seen:
                seen.add(q.text.casefold())
                questions.append(q)

    return [q.model_copy(update={"id": f"q{i}"}) for i, q in enumerate(questions, start=1)]
