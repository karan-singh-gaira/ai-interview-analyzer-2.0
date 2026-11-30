"""Provider-agnostic LLM client.

Supports two wire formats, selected by LLM_PROVIDER:
  * "openai"    - any OpenAI-compatible /chat/completions API
                  (Gemini, Groq, OpenRouter, OpenAI, ...)
  * "anthropic" - the Anthropic Messages API

The rest of the backend only calls `generate(schema, system, user)`, which
returns a validated Pydantic object or raises `LLMError`. Callers catch
LLMError and switch to their local fallback.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any, Type, TypeVar

import requests
from pydantic import BaseModel, ValidationError

from config import settings

log = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)

CONNECT_TIMEOUT_SEC = 5.0
ANTHROPIC_VERSION = "2023-06-01"

_session = requests.Session()


class LLMError(Exception):
    """Any failure talking to, or understanding, the LLM. Internal only."""


def is_available() -> bool:
    """False when no API key / endpoint / model is configured (offline mode)."""
    return settings.llm_configured


# --------------------------------------------------------------- JSON utils

def extract_json(text: str) -> dict[str, Any]:
    """Pull a JSON object out of model output, tolerating fences and chatter."""
    cleaned = (text or "").strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", cleaned, re.DOTALL | re.IGNORECASE)
    if fence:
        cleaned = fence.group(1).strip()

    candidates = [cleaned]
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start != -1 and end > start:
        candidates.append(cleaned[start : end + 1])

    for candidate in candidates:
        try:
            data = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if isinstance(data, dict):
            return data
    raise LLMError("Model output did not contain a valid JSON object")


# ----------------------------------------------------------------- HTTP

def _post(url: str, headers: dict[str, str], body: dict[str, Any], timeout: float):
    try:
        return _session.post(
            url, headers=headers, json=body, timeout=(CONNECT_TIMEOUT_SEC, timeout)
        )
    except requests.Timeout as exc:
        raise LLMError(f"LLM request timed out after {timeout:.0f}s") from exc
    except requests.RequestException as exc:
        raise LLMError(f"LLM request failed: {type(exc).__name__}") from exc


def _check(resp: requests.Response) -> None:
    if not resp.ok:
        raise LLMError(f"LLM returned HTTP {resp.status_code}: {resp.text[:200]}")


def _parse_json_body(resp: requests.Response) -> dict[str, Any]:
    try:
        data = resp.json()
    except ValueError as exc:
        raise LLMError("LLM response body was not JSON") from exc
    if not isinstance(data, dict):
        raise LLMError("Unexpected LLM response shape")
    return data


# ------------------------------------------------------- OpenAI-compatible

def _call_openai(
    system: str, user: str, max_tokens: int, temperature: float, timeout: float
) -> str:
    url = settings.llm_base_url.rstrip("/") + "/chat/completions"
    headers = {
        "Authorization": f"Bearer {settings.llm_api_key}",
        "Content-Type": "application/json",
    }
    body: dict[str, Any] = {
        "model": settings.llm_model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        "temperature": temperature,
        "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
    }

    resp = _post(url, headers, body, timeout)
    if resp.status_code == 400:
        # Some compatible providers/models reject response_format; retry once without it.
        body.pop("response_format")
        resp = _post(url, headers, body, timeout)
    _check(resp)

    data = _parse_json_body(resp)
    try:
        choice = data["choices"][0]
        content = choice["message"]["content"]
    except (KeyError, IndexError, TypeError) as exc:
        raise LLMError("Unexpected OpenAI-compatible response shape") from exc

    if isinstance(content, list):  # some providers return content parts
        content = "".join(p.get("text", "") for p in content if isinstance(p, dict))
    if choice.get("finish_reason") == "length":
        raise LLMError("LLM response was truncated (max_tokens reached)")
    if not isinstance(content, str) or not content.strip():
        raise LLMError("LLM returned empty content")
    return content


# ---------------------------------------------------------------- Anthropic

def _call_anthropic(
    system: str, user: str, max_tokens: int, temperature: float, timeout: float
) -> str:
    base = settings.llm_base_url.rstrip("/")
    url = base + ("/messages" if base.endswith("/v1") else "/v1/messages")
    headers = {
        "x-api-key": settings.llm_api_key,
        "anthropic-version": ANTHROPIC_VERSION,
        "Content-Type": "application/json",
    }
    body = {
        "model": settings.llm_model,
        "max_tokens": max_tokens,
        "temperature": temperature,
        "system": system,
        "messages": [{"role": "user", "content": user}],
    }

    resp = _post(url, headers, body, timeout)
    _check(resp)

    data = _parse_json_body(resp)
    blocks = data.get("content")
    if not isinstance(blocks, list):
        raise LLMError("Unexpected Anthropic response shape")
    text = "".join(
        b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"
    )
    if data.get("stop_reason") == "max_tokens":
        raise LLMError("LLM response was truncated (max_tokens reached)")
    if not text.strip():
        raise LLMError("LLM returned empty content")
    return text


# ------------------------------------------------------------------ Public

def generate(
    schema: Type[T],
    system: str,
    user: str,
    *,
    max_tokens: int = 2048,
    temperature: float = 0.4,
    timeout_sec: float | None = None,
) -> T:
    """Call the configured LLM and return its output validated against `schema`.

    Raises LLMError for every failure mode (not configured, network, HTTP,
    truncation, bad JSON, schema mismatch).
    """
    if not is_available():
        raise LLMError("LLM is not configured")

    timeout = timeout_sec if timeout_sec is not None else settings.llm_timeout_sec
    call = _call_anthropic if settings.llm_provider == "anthropic" else _call_openai
    raw = call(system, user, max_tokens, temperature, timeout)

    data = extract_json(raw)
    try:
        return schema.model_validate(data)
    except ValidationError as exc:
        first = exc.errors()[0]
        loc = ".".join(str(p) for p in first.get("loc", ()))
        raise LLMError(
            f"LLM output failed schema validation at '{loc}': {first.get('msg')}"
        ) from exc
