"""Central configuration, loaded once from environment / .env."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

# Load backend/.env regardless of the directory the process was started from.
load_dotenv(Path(__file__).resolve().parent / ".env")

SUPPORTED_PROVIDERS = {"openai", "anthropic"}

_DEFAULT_BASE_URLS = {
    "openai": "https://generativelanguage.googleapis.com/v1beta/openai/",
    "anthropic": "https://api.anthropic.com",
}
_DEFAULT_MODELS = {
    "openai": "gemini-2.5-flash",
    "anthropic": "claude-sonnet-5-5",
}


def _env_str(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.getenv(name)
    try:
        value = int(raw) if raw not in (None, "") else default
    except ValueError:
        value = default
    return max(value, minimum)


def _env_float(name: str, default: float, minimum: float = 1.0) -> float:
    raw = os.getenv(name)
    try:
        value = float(raw) if raw not in (None, "") else default
    except ValueError:
        value = default
    return max(value, minimum)


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_list(name: str, default: str = "") -> list[str]:
    raw = os.getenv(name, default)
    return [item.strip().rstrip("/") for item in raw.split(",") if item.strip()]


@dataclass(frozen=True)
class Config:
    # LLM
    llm_provider: str
    llm_api_key: str
    llm_base_url: str
    llm_model: str
    llm_timeout_sec: float

    # Server / CORS
    allowed_origins: list[str] = field(default_factory=list)
    port: int = 5000
    debug: bool = False

    # Input limits
    max_resume_chars: int = 12000
    max_answer_chars: int = 6000

    # Scoring weights (see scoring/aggregator.py)
    weight_technical: float = 0.40
    weight_communication: float = 0.25
    weight_pacing: float = 0.20
    weight_non_verbal: float = 0.15

    @property
    def llm_configured(self) -> bool:
        """True when an LLM call can be attempted at all."""
        return bool(self.llm_api_key and self.llm_base_url and self.llm_model)


def load_config() -> Config:
    provider = _env_str("LLM_PROVIDER", "openai").lower()
    if provider not in SUPPORTED_PROVIDERS:
        raise ValueError(
            f"LLM_PROVIDER must be one of {sorted(SUPPORTED_PROVIDERS)}, got '{provider}'"
        )

    return Config(
        llm_provider=provider,
        llm_api_key=_env_str("LLM_API_KEY"),
        llm_base_url=_env_str("LLM_BASE_URL", _DEFAULT_BASE_URLS[provider]),
        llm_model=_env_str("LLM_MODEL", _DEFAULT_MODELS[provider]),
        llm_timeout_sec=_env_float("LLM_TIMEOUT_SEC", 20.0),
        allowed_origins=_env_list(
            "ALLOWED_ORIGINS",
            "http://localhost:5500,http://127.0.0.1:5500,http://localhost:8080",
        ),
        port=_env_int("PORT", 5000, minimum=1),
        debug=_env_bool("FLASK_DEBUG", False),
        max_resume_chars=_env_int("MAX_RESUME_CHARS", 12000, minimum=500),
        max_answer_chars=_env_int("MAX_ANSWER_CHARS", 6000, minimum=200),
    )


settings = load_config()