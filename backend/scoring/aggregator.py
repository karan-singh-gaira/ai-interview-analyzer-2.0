"""Combine per-question grades and vocal metrics into category and overall scores.

Overall = 40% Technical Depth + 25% Communication Clarity
        + 20% Vocal Pacing   + 15% Non-Verbal Presence
(weights live in config.py; Non-Verbal's weight is redistributed
proportionally across the others when webcam tracking was off).
"""

from __future__ import annotations

from typing import Sequence

from config import settings
from schemas.evaluation import CategoryScores, QuestionEvaluation, StarCoverage

FOLLOW_UP_WEIGHT = 0.5   # a follow-up probe counts half as much as a main question
STAR_WEIGHTS = {"situation": 20, "task": 15, "action": 35, "result": 30}


def star_alignment(star: StarCoverage) -> int:
    """0-100: how much of Situation / Task / Action / Result the answer covered."""
    flags = star.model_dump()
    return sum(weight for part, weight in STAR_WEIGHTS.items() if flags[part])


def _weighted_mean(pairs: list[tuple[float, float]]) -> float:
    total = sum(w for _, w in pairs)
    return sum(v * w for v, w in pairs) / total if total else 0.0


def _clamp(value: float) -> int:
    return max(0, min(100, round(value)))


def category_scores(
    evaluations: Sequence[QuestionEvaluation],
    vocal_pacing: int,
    non_verbal_presence: int | None,
) -> CategoryScores:
    """Technical Depth and Communication Clarity from the per-question grades."""
    technical: list[tuple[float, float]] = []
    communication: list[tuple[float, float]] = []

    for q in evaluations:
        weight = FOLLOW_UP_WEIGHT if q.parent_id else 1.0
        s = q.scores
        technical.append((0.6 * s.technical_accuracy + 0.4 * s.completeness, weight))
        clarity = s.clarity
        if s.star_alignment is not None:  # behavioral: story structure counts toward clarity
            clarity = 0.7 * s.clarity + 0.3 * s.star_alignment
        communication.append((clarity, weight))

    return CategoryScores(
        technical_depth=_clamp(_weighted_mean(technical)),
        communication_clarity=_clamp(_weighted_mean(communication)),
        vocal_pacing=vocal_pacing,
        non_verbal_presence=non_verbal_presence,
    )


def overall_score(categories: CategoryScores) -> int:
    parts = [
        (categories.technical_depth, settings.weight_technical),
        (categories.communication_clarity, settings.weight_communication),
        (categories.vocal_pacing, settings.weight_pacing),
    ]
    if categories.non_verbal_presence is not None:
        parts.append((categories.non_verbal_presence, settings.weight_non_verbal))
    return _clamp(_weighted_mean(parts))
