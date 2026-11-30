"""Consistent JSON error envelope, request parsing and global error handlers.

Every error leaves the API in this shape:

    {"error": {"code": "validation_error", "message": "...", "details": [...]}}
"""

from __future__ import annotations

import logging
from typing import Any, Type, TypeVar

from flask import Flask, jsonify, request
from pydantic import BaseModel, ValidationError
from werkzeug.exceptions import HTTPException

log = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)

_HTTP_CODES = {
    400: "bad_request",
    404: "not_found",
    405: "method_not_allowed",
    413: "payload_too_large",
    415: "unsupported_media_type",
    429: "rate_limited",
}


class ApiError(Exception):
    """Raise anywhere in a route or service to return a clean JSON error."""

    def __init__(
        self,
        code: str,
        message: str,
        status: int = 400,
        details: list[dict[str, Any]] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details or []


def error_payload(
    code: str, message: str, details: list[dict[str, Any]] | None = None
) -> dict[str, Any]:
    return {"error": {"code": code, "message": message, "details": details or []}}


def _validation_details(exc: ValidationError) -> list[dict[str, str]]:
    """Flatten Pydantic errors into JSON-safe {field, message} pairs."""
    details = []
    for err in exc.errors():
        field = ".".join(str(part) for part in err.get("loc", ())) or "body"
        details.append({"field": field, "message": str(err.get("msg", "Invalid value"))})
    return details


def parse_json(model: Type[T]) -> T:
    """Parse and validate the request body against a Pydantic model.

    Raises ApiError(400) with per-field details on any problem.
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ApiError("invalid_json", "Request body must be a JSON object.", 400)
    try:
        return model.model_validate(data)
    except ValidationError as exc:
        details = _validation_details(exc)
        first = details[0]
        raise ApiError(
            "validation_error",
            f"{first['field']}: {first['message']}",
            400,
            details,
        ) from exc


def register_error_handlers(app: Flask) -> None:
    @app.errorhandler(ApiError)
    def handle_api_error(exc: ApiError):
        return jsonify(error_payload(exc.code, exc.message, exc.details)), exc.status

    @app.errorhandler(HTTPException)
    def handle_http_error(exc: HTTPException):
        status = exc.code or 500
        code = _HTTP_CODES.get(status, "http_error")
        return jsonify(error_payload(code, exc.description or exc.name)), status

    @app.errorhandler(Exception)
    def handle_unexpected(exc: Exception):
        # Log the real cause server-side; never leak internals to the client.
        log.exception("Unhandled server error: %s", exc)
        return jsonify(error_payload("internal_error", "An unexpected error occurred.")), 500