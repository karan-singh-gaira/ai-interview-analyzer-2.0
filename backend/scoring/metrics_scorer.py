"""Deterministic scoring of vocal and non-verbal metrics (0-100).

Used in BOTH LLM and fallback modes, so pacing / filler / pause / eye-contact
numbers are identical and explainable regardless of whether the LLM was up.

Vocal Pacing = 50% speaking pace + 30% filler words + 20% hesitation pauses.
Non-Verbal   = 65% eye contact + 35% head/posture stability (null if no webcam).
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from typing import Sequence

from schemas.common import SpeechMetrics
from schemas.evaluation import AggregateMetrics

WPM_OPTIMAL_MIN = 120
WPM_OPTIMAL_MAX = 150
MIN_WORDS_FOR_SPEECH = 5      # below this, pace/filler stats are meaningless

_W_PACE, _W_FILLER, _W_PAUSE = 0.50, 0.30, 0.20
_W_EYE, _W_POSTURE = 0.65, 0.35

# (x, score) breakpoints, linearly interpolated between points.
_WPM_CURVE = [(60, 0), (90, 50), (110, 85), (120, 100), (150, 100),
              (165, 85), (190, 55), (230, 10), (260, 0)]
_FILLER_CURVE = [(0, 100), (1, 100), (3, 80), (6, 50), (10, 20), (14, 0)]       # per 100 words
_PAUSE_CURVE = [(0, 100), (1, 90), (3, 65), (6, 30), (9, 0)]                     # per minute
_EYE_CURVE = [(0, 0), (30, 20), (50, 50), (70, 85), (85, 100), (100, 100)]
_POSTURE_CURVE = [(0, 0), (40, 30), (60, 60), (80, 90), (90, 100), (100, 100)]


def _interp(x: float, points: list[tuple[float, float]]) -> float:
    if x <= points[0][0]:
        return points[0][1]
    if x >= points[-1][0]:
        return points[-1][1]
    for (x0, y0), (x1, y1) in zip(points, points[1:]):
        if x0 <= x <= x1:
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return points[-1][1]


def _clamp(value: float) -> int:
    return max(0, min(100, round(value)))


def has_speech(m: SpeechMetrics) -> bool:
    return m.word_count >= MIN_WORDS_FOR_SPEECH and m.duration_sec > 0


# ------------------------------------------------------- Per-answer scores

def score_wpm(m: SpeechMetrics) -> int:
    return _clamp(_interp(m.wpm, _WPM_CURVE)) if has_speech(m) else 0


def score_fillers(m: SpeechMetrics) -> int:
    if not has_speech(m):
        return 0
    per_100_words = m.filler_count / m.word_count * 100
    return _clamp(_interp(per_100_words, _FILLER_CURVE))


def score_pauses(m: SpeechMetrics) -> int:
    if not has_speech(m):
        return 0
    minutes = max(m.duration_sec / 60, 0.5)   # avoid inflating very short answers
    score = _interp(m.long_pause_count / minutes, _PAUSE_CURVE)
    if m.longest_pause_sec > 8:
        score -= 10
    return _clamp(score)


@dataclass(frozen=True)
class VocalScores:
    pace: int
    filler: int
    pause: int
    vocal_pacing: int


def score_vocal(m: SpeechMetrics) -> VocalScores:
    pace, filler, pause = score_wpm(m), score_fillers(m), score_pauses(m)
    combined = _W_PACE * pace + _W_FILLER * filler + _W_PAUSE * pause
    return VocalScores(pace, filler, pause, _clamp(combined))


def score_non_verbal(m: SpeechMetrics) -> int | None:
    """None when webcam tracking was off (both inputs missing)."""
    eye, posture = m.eye_contact_pct, m.posture_stability_pct
    if eye is None and posture is None:
        return None
    if posture is None:
        return _clamp(_interp(eye, _EYE_CURVE))
    if eye is None:
        return _clamp(_interp(posture, _POSTURE_CURVE))
    return _clamp(
        _W_EYE * _interp(eye, _EYE_CURVE) + _W_POSTURE * _interp(posture, _POSTURE_CURVE)
    )


# ----------------------------------------------------- Whole-interview roll-up

@dataclass(frozen=True)
class MetricsSummary:
    vocal_pacing: int
    non_verbal_presence: int | None
    aggregate: AggregateMetrics


def _weighted_mean(pairs: list[tuple[float, float]]) -> float:
    total = sum(w for _, w in pairs)
    return sum(v * w for v, w in pairs) / total if total else 0.0


def _mean(values: list[float]) -> float | None:
    return round(sum(values) / len(values), 1) if values else None


def summarize(metrics: Sequence[SpeechMetrics]) -> MetricsSummary:
    """Roll per-answer metrics up into category scores and dashboard aggregates.

    Answers are weighted by word count, so a 3-second reply doesn't swing the
    score. A skipped answer scores 0 for pacing, which correctly drags it down.
    """
    weights = [max(m.word_count, 1) for m in metrics]
    vocal = _weighted_mean([(score_vocal(m).vocal_pacing, w) for m, w in zip(metrics, weights)])

    nv_pairs = [
        (nv, w)
        for m, w in zip(metrics, weights)
        if (nv := score_non_verbal(m)) is not None
    ]
    non_verbal = _clamp(_weighted_mean(nv_pairs)) if nv_pairs else None

    spoken = [m for m in metrics if has_speech(m)]
    speaking_weights = [(m.wpm, m.duration_sec) for m in spoken]
    in_zone = sum(WPM_OPTIMAL_MIN <= m.wpm <= WPM_OPTIMAL_MAX for m in spoken)

    fillers: Counter[str] = Counter()
    for m in metrics:
        for word, count in m.filler_breakdown.items():
            fillers[word.strip().lower()] += count

    aggregate = AggregateMetrics(
        avg_wpm=round(_weighted_mean(speaking_weights)),
        wpm_in_optimal_zone_pct=_clamp(in_zone / len(spoken) * 100) if spoken else 0,
        total_fillers=sum(m.filler_count for m in metrics),
        filler_breakdown=dict(fillers.most_common()),
        total_long_pauses=sum(m.long_pause_count for m in metrics),
        avg_eye_contact_pct=_mean([m.eye_contact_pct for m in metrics if m.eye_contact_pct is not None]),
        avg_posture_stability_pct=_mean(
            [m.posture_stability_pct for m in metrics if m.posture_stability_pct is not None]
        ),
    )
    return MetricsSummary(_clamp(vocal), non_verbal, aggregate)
