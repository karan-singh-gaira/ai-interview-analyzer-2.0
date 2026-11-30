"""Offline fallback grader: TF-IDF + cosine similarity, concept matching, heuristics.

Used whenever the LLM is unavailable, times out or returns invalid output.
It returns the same `LLMQuestionGrade` shape the LLM path produces, so the
evaluation service can treat both identically.

Honest scope: this measures *coverage and structure* (are the expected
concepts present, is the answer substantial and organized), not factual
correctness. The feedback text says so.

Signals
- Concept coverage  - stemmed phrase / token overlap with expected_concepts
- Topic relevance   - TF-IDF cosine between answer and question+concepts,
                        with IDF learned from the whole question bank
- Depth             - word count relative to a target length
- Structure         - sentence length, connectors ("because", "first", ...),
                        vocabulary repetition
- Fluency           - filler / pause scores from metrics_scorer (spoken input only)
- STAR              - keyword patterns for Situation, Task, Action, Result
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path

from sklearn.feature_extraction.text import ENGLISH_STOP_WORDS, TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity

from schemas.common import QuestionType
from schemas.evaluation import EvaluationItem, LLMQuestionGrade, StarCoverage
from scoring.metrics_scorer import has_speech, score_fillers, score_pauses

_BANK_PATH = Path(__file__).resolve().parent.parent / "data" / "fallback_questions.json"

MIN_WORDS = 5                  # below this there is no real answer
MATCH_THRESHOLD = 0.6          # concept score needed to count as "matched"
COVERAGE_FOR_FULL_MARKS = 0.7  # covering 70% of concepts is a full-marks answer
RELEVANCE_FOR_FULL_MARKS = 0.35
TARGET_WORDS = {QuestionType.technical: 60, QuestionType.behavioral: 90}

_CONNECTORS = re.compile(
    r"\b(because|so that|therefore|however|for example|for instance|first|second|third|then|"
    r"finally|in addition|as a result|which means|in order to|such as|instead|whereas|"
    r"after that|next|overall|this means|since|although)\b"
)

_STAR_PATTERNS = {
    "situation": re.compile(
        r"\b(when i|while i|at my|in my|during|last (?:year|semester|summer)|our team|my team|"
        r"we were|the situation|the project|back then|internship|there was a|once)\b"
    ),
    "task": re.compile(
        r"\b(my task|my role|my goal|my responsibility|i was responsible|responsible for|"
        r"i had to|i needed to|i was asked|i was assigned|tasked|the goal|the objective|we needed)\b"
    ),
    "result": re.compile(
        r"\b(as a result|the result|result was|resulted in|outcome|in the end|ended up|ultimately|"
        r"eventually|improved|reduced|increased|decreased|saved|delivered|achieved|successfully|"
        r"learned|lesson)\b|\d+\s?%"
    ),
}
_ACTION_VERBS = re.compile(
    r"\bi (?:\w+ed|built|wrote|led|made|ran|took|set up|worked|chose|began|decided|started|"
    r"created|organized|talked|spoke|asked|proposed|suggested|reached out)\b"
)
_ACTION_HINT = re.compile(r"\b(so i|then i|i then|my approach)\b")


# ------------------------------------------------------------- Text helpers

def _normalize(text: str) -> str:
    lowered = text.lower().replace("i/o", "io").replace("a/b", "ab").replace("n+1", "n1")
    return re.sub(r"[^a-z0-9]+", " ", lowered).strip()


def _stem(token: str) -> str:
    """Tiny suffix stripper: enough to match 'caching'/'cached'/'caches'/'cache'."""
    if len(token) > 4 and token.endswith("ies"):
        token = token[:-3] + "y"
    else:
        for suffix in ("ing", "ed", "es", "s"):
            if len(token) > len(suffix) + 3 and token.endswith(suffix) and not token.endswith("ss"):
                token = token[: -len(suffix)]
                break
    if len(token) > 4 and token.endswith("e"):
        token = token[:-1]
    return token


def _stems(text: str, keep_stopwords: bool = False) -> list[str]:
    tokens = _normalize(text).split()
    return [
        _stem(t)
        for t in tokens
        if (keep_stopwords or t not in ENGLISH_STOP_WORDS) and len(t) > 1
    ]


@lru_cache(maxsize=1)
def _bank_docs() -> tuple[str, ...]:
    """One stemmed document per bank question; gives IDF a domain vocabulary."""
    bank = json.loads(_BANK_PATH.read_text(encoding="utf-8"))
    docs: list[str] = []

    def add(q: dict) -> None:
        docs.append(" ".join(_stems(q["text"] + " " + " ".join(q["expected_concepts"]))))

    for qs in bank["behavioral"].values():
        for q in qs:
            add(q)
    for track in bank["tracks"].values():
        for qs in track.values():
            for q in qs:
                add(q)
    return tuple(docs)


def _relevance(reference: list[str], answer: list[str]) -> float:
    """TF-IDF cosine similarity between answer and the question's reference text (0-1)."""
    if not reference or not answer:
        return 0.0
    ref_doc, ans_doc = " ".join(reference), " ".join(answer)
    vectorizer = TfidfVectorizer(
        tokenizer=str.split, token_pattern=None, lowercase=False, sublinear_tf=True
    )
    try:
        matrix = vectorizer.fit_transform([*_bank_docs(), ref_doc, ans_doc])
    except ValueError:  # empty vocabulary
        return 0.0
    return float(cosine_similarity(matrix[-2], matrix[-1])[0, 0])


# ---------------------------------------------------------------- Concepts

def _concept_score(concept: str, answer_stems: list[str], answer_set: set[str]) -> float | None:
    """1.0 for the whole phrase, else fraction of its tokens present. None if unusable."""
    tokens = _stems(concept) or _stems(concept, keep_stopwords=True)
    if not tokens:
        return None
    haystack = " " + " ".join(answer_stems) + " "
    if " " + " ".join(tokens) + " " in haystack:
        return 1.0
    return sum(t in answer_set for t in tokens) / len(tokens)


def _match_concepts(concepts: list[str], answer_stems: list[str]) -> tuple[list[str], list[str], float]:
    answer_set = set(answer_stems)
    matched: list[str] = []
    missing: list[str] = []
    scores: list[float] = []
    for concept in concepts:
        score = _concept_score(concept, answer_stems, answer_set)
        if score is None:
            continue
        scores.append(score)
        (matched if score >= MATCH_THRESHOLD else missing).append(concept)
    coverage = sum(scores) / len(scores) if scores else 0.0
    return matched, missing, coverage


def concept_coverage(arg1: list[str] | str, arg2: str | list[str]) -> float:
    """Return 0-1 concept coverage regardless of (concepts, answer) argument order."""
    concepts, text = (arg1, arg2) if isinstance(arg1, list) else (arg2, arg1)
    if not concepts or not isinstance(text, str):
        return 0.0
    _, _, coverage = _match_concepts(concepts, _stems(text))
    return coverage


# --------------------------------------------------------------- Structure

def _structure_score(text: str, word_count: int) -> float:
    lowered = text.lower()
    connectors = len(_CONNECTORS.findall(lowered))
    connector_score = min(1.0, connectors / 3)

    # Browser speech-to-text usually has no punctuation, so only judge sentence
    # length when the transcript actually contains sentence breaks.
    sentences = [s for s in re.split(r"[.!?]+", text) if s.strip()]
    parts = [connector_score]
    if len(sentences) > 1 or word_count <= 30:
        avg = word_count / max(len(sentences), 1)
        parts.append(1.0 if 8 <= avg <= 28 else max(0.3, 1 - abs(avg - 18) / 40))

    words = _normalize(text).split()
    if len(words) >= 20:
        parts.append(min(1.0, (len(set(words)) / len(words)) / 0.55))  # penalize repetition
    return sum(parts) / len(parts)


def detect_star(text: str) -> StarCoverage:
    lowered = text.lower()
    action = len(_ACTION_VERBS.findall(lowered)) >= 2 or bool(_ACTION_HINT.search(lowered))
    return StarCoverage(
        situation=bool(_STAR_PATTERNS["situation"].search(lowered)),
        task=bool(_STAR_PATTERNS["task"].search(lowered)),
        action=action,
        result=bool(_STAR_PATTERNS["result"].search(lowered)),
    )


# ---------------------------------------------------------------- Feedback

def _feedback(
    item: EvaluationItem,
    matched: list[str],
    missing: list[str],
    depth: float,
    word_count: int,
    star: StarCoverage | None,
) -> str:
    if word_count < MIN_WORDS:
        return (
            "No usable answer was captured for this question. Aim to speak for 30-60 seconds, "
            "starting with a direct one-sentence answer, then add reasoning and an example. "
            "(Offline estimate.)"
        )
    total = len(matched) + len(missing)
    parts = []
    if total:
        covered = f"You touched on {len(matched)} of {total} key points"
        parts.append(covered + (f" (e.g. {', '.join(matched[:3])})." if matched else "."))
    if missing:
        parts.append(f"Consider adding: {', '.join(missing[:3])}.")
    if depth < 0.6:
        parts.append("The answer was fairly short; add reasoning and a concrete example to show depth.")
    if star is not None:
        absent = [name.capitalize() for name, ok in star.model_dump().items() if not ok]
        if absent:
            parts.append(f"Your story is missing a clear {' and '.join(absent)}.")
    if not _CONNECTORS.search(item.answer.lower()) and word_count > 40:
        parts.append("Signpost your structure with words like 'first', 'because' and 'as a result'.")
    parts.append("(Offline estimate based on keyword and structure analysis.)")
    return " ".join(parts)


def _ideal_answer(item: EvaluationItem) -> str:
    concepts = ", ".join(item.expected_concepts[:6])
    if item.type == QuestionType.behavioral:
        themes = f" Themes worth weaving in: {concepts}." if concepts else ""
        return (
            "Offline guide: structure your story with STAR. Situation: set the scene in one or two "
            "sentences. Task: state your responsibility or goal. Action: walk through what you "
            f"personally did, step by step.{themes} Result: give a measurable outcome and what you "
            "learned."
        )
    points = f" and cover these key points: {concepts}" if concepts else ""
    return (
        f"Offline guide: open with a one-sentence direct answer, then explain the mechanism{points}. "
        "Close with a short real example from your own work and one trade-off or limitation."
    )


# ------------------------------------------------------------------ Public

def grade_item(item: EvaluationItem) -> LLMQuestionGrade:
    """Grade one answer without any LLM."""
    text = item.answer
    word_count = len(_normalize(text).split())
    is_behavioral = item.type == QuestionType.behavioral
    star = detect_star(text) if is_behavioral else None

    if word_count < MIN_WORDS:
        return LLMQuestionGrade(
            question_id=item.question_id,
            technical_accuracy=0,
            clarity=0,
            completeness=0,
            star=star,
            matched_concepts=[],
            missing_concepts=item.expected_concepts,
            feedback=_feedback(item, [], item.expected_concepts, 0.0, word_count, star),
            ideal_answer=_ideal_answer(item),
        )

    answer_stems = _stems(text)
    matched, missing, coverage = _match_concepts(item.expected_concepts, answer_stems)
    reference = _stems(item.question + " " + " ".join(item.expected_concepts))
    relevance = min(1.0, _relevance(reference, answer_stems) / RELEVANCE_FOR_FULL_MARKS)
    if not item.expected_concepts:
        coverage = relevance * COVERAGE_FOR_FULL_MARKS

    coverage_score = min(1.0, coverage / COVERAGE_FOR_FULL_MARKS)
    depth = min(1.0, word_count / TARGET_WORDS[item.type])

    completeness = 100 * coverage_score
    technical = 100 * (0.55 * coverage_score + 0.25 * relevance + 0.20 * depth)

    base_clarity = 0.6 * _structure_score(text, word_count) + 0.4 * depth
    if has_speech(item.metrics):  # typed answers have no fluency signal
        fluency = (score_fillers(item.metrics) + score_pauses(item.metrics)) / 200
        clarity = 100 * (0.75 * base_clarity + 0.25 * fluency)
    else:
        clarity = 100 * base_clarity

    return LLMQuestionGrade(
        question_id=item.question_id,
        technical_accuracy=round(technical),
        clarity=round(clarity),
        completeness=round(completeness),
        star=star,
        matched_concepts=matched,
        missing_concepts=missing,
        feedback=_feedback(item, matched, missing, depth, word_count, star),
        ideal_answer=_ideal_answer(item),
    )