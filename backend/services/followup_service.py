"""Adaptive follow-up probe: decide if an answer needs one, and generate it.

Two stages keep the live interview snappy and cheap:
  1. A free local check (length, concept coverage, STAR) decides whether the
     answer looks brief, vague or incomplete. Solid answers return immediately.
  2. Only flagged answers go to the LLM, which writes a sharp, specific probe
     (and may overrule the heuristic). If the LLM is off or fails, a templated
     probe is used instead.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass

from config import settings
from schemas.common import QuestionType
from schemas.followup import (
    FollowUpQuestion,
    FollowUpReason,
    FollowUpRequest,
    FollowUpResponse,
    LLMFollowUpPayload,
)
from scoring.semantic_scorer import concept_coverage, detect_star
from services.llm_client import LLMError, generate, is_available
from services.prompts import followup_prompt

log = logging.getLogger(__name__)

_FOLLOW_UP_ID = re.compile(r"-f\d+$")
MIN_WORDS = {QuestionType.technical: 25, QuestionType.behavioral: 40}
LOW_COVERAGE = 0.35
LLM_TIMEOUT_CAP_SEC = 12.0   # the candidate is waiting live; don't stall the interview


@dataclass(frozen=True)
class _Verdict:
    reason: FollowUpReason
    target: str | None = None   # a missing concept, or a STAR part ("result", "action")


# ---------------------------------------------------------------- Heuristic

def _assess(req: FollowUpRequest) -> _Verdict:
    q = req.question
    matched, missing, coverage, words = concept_coverage(req.answer, q.expected_concepts)

    if words < MIN_WORDS[q.type]:
        return _Verdict(FollowUpReason.too_brief)

    if q.type == QuestionType.behavioral:
        star = detect_star(req.answer)
        if not star.result:
            return _Verdict(FollowUpReason.missed_concept, "result")
        if not star.action:
            return _Verdict(FollowUpReason.missed_concept, "action")
        return _Verdict(FollowUpReason.none)

    if q.expected_concepts:
        if not matched:
            return _Verdict(FollowUpReason.vague)
        if coverage < LOW_COVERAGE and missing:
            return _Verdict(FollowUpReason.missed_concept, missing[0])

    return _Verdict(FollowUpReason.none)


def _template(verdict: _Verdict, qtype: QuestionType) -> str:
    behavioral = qtype == QuestionType.behavioral
    if verdict.reason == FollowUpReason.too_brief:
        if behavioral:
            return (
                "Can you walk me through that in more detail, including what you "
                "personally did and how it turned out?"
            )
        return "Could you expand on that with a concrete example or explain how it works in more detail?"
    if verdict.reason == FollowUpReason.vague:
        return "Can you make that more concrete, for instance with a specific example from a project you worked on?"
    # missed_concept
    if verdict.target == "result":
        return "What was the result of your actions, and how did you measure it?"
    if verdict.target == "action":
        return "What specifically did you do yourself to handle that situation?"
    return f"You didn't mention {verdict.target}. How would it fit into your approach?"


# ------------------------------------------------------------------ Builder

def _no_follow_up(source: str) -> FollowUpResponse:
    return FollowUpResponse(
        source=source, needs_follow_up=False, reason=FollowUpReason.none, follow_up=None
    )


def _follow_up(
    req: FollowUpRequest,
    source: str,
    reason: FollowUpReason,
    text: str,
    concepts: list[str],
) -> FollowUpResponse:
    parent = req.question.id
    return FollowUpResponse(
        source=source,
        needs_follow_up=True,
        reason=reason,
        follow_up=FollowUpQuestion(
            id=f"{parent[:28]}-f1",
            parent_id=parent,
            text=text,
            type=req.question.type,
            expected_concepts=concepts,
        ),
    )


# ------------------------------------------------------------------ Public

def decide_follow_up(req: FollowUpRequest) -> FollowUpResponse:
    # At most one probe per main question; never probe a probe.
    if _FOLLOW_UP_ID.search(req.question.id):
        return _no_follow_up("heuristic")

    verdict = _assess(req)
    if verdict.reason == FollowUpReason.none:
        return _no_follow_up("heuristic")

    if is_available():
        try:
            system, user = followup_prompt(
                req.track, req.difficulty, req.question, req.answer, req.duration_sec
            )
            payload = generate(
                LLMFollowUpPayload,
                system,
                user,
                max_tokens=1200,
                temperature=0.3,
                timeout_sec=min(settings.llm_timeout_sec, LLM_TIMEOUT_CAP_SEC),
            )
            if not payload.needs_follow_up:
                return _no_follow_up("llm")
            reason = payload.reason if payload.reason != FollowUpReason.none else verdict.reason
            concepts = payload.expected_concepts or req.question.expected_concepts[:3]
            return _follow_up(req, "llm", reason, payload.follow_up_text, concepts)
        except LLMError as exc:
            log.warning("Follow-up LLM failed, using template probe: %s", exc)

    concepts = (
        [verdict.target]
        if verdict.target and verdict.target not in ("result", "action")
        else req.question.expected_concepts[:3]
    )
    return _follow_up(req, "heuristic", verdict.reason, _template(verdict, req.question.type), concepts)
