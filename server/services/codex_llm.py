"""Opt-in Mem0 adapter for the undocumented ChatGPT Codex Responses backend."""
from __future__ import annotations

import json
import time
from typing import Any

import httpx
from mem0.llms.base import LLMBase

from .codex_auth import CodexError, CredentialStore

DEFAULT_MODEL = "gpt-5.6-luna"
RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses"
MAX_RESPONSE_BYTES = 4 * 1024 * 1024


def response_text(response: dict) -> str:
    if response.get("status") != "completed" or response.get("error") or response.get("incomplete_details"):
        raise CodexError("Codex response did not complete successfully.")
    output = response.get("output")
    if not isinstance(output, list):
        raise CodexError("Malformed Codex output.")
    text = []
    for item in output:
        if not isinstance(item, dict):
            raise CodexError("Malformed Codex output item.")
        if item.get("type") == "reasoning":
            continue
        if item.get("type") != "message" or item.get("role") != "assistant" or item.get("status") != "completed":
            raise CodexError("Unexpected Codex output; tools are not supported.")
        content = item.get("content")
        if not isinstance(content, list):
            raise CodexError("Malformed Codex message.")
        for part in content:
            if not isinstance(part, dict) or part.get("type") != "output_text" or not isinstance(part.get("text"), str):
                raise CodexError("Codex returned non-text output or a refusal.")
            text.append(part["text"])
    result = "".join(text)
    if not result.strip():
        raise CodexError("Codex returned empty output.")
    return result


def bounded_lines(response: httpx.Response):
    started = time.monotonic()
    size = 0
    pending = b""
    for chunk in response.iter_bytes():
        size += len(chunk)
        if size > MAX_RESPONSE_BYTES or time.monotonic() - started > 120:
            raise CodexError("Codex response exceeded limits.")
        pending += chunk
        while b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
            yield line.rstrip(b"\r").decode("utf-8")
    if pending:
        yield pending.decode("utf-8")


def read_sse(response: httpx.Response) -> str:
    """Use only the terminal response's output, never partial deltas."""
    data: list[str] = []
    for line in bounded_lines(response):
        if line.startswith("data:"):
            data.append(line[5:].lstrip(" "))
        elif line == "" and data:
            try:
                event = json.loads("\n".join(data))
                data = []
                if not isinstance(event, dict) or not isinstance(event.get("type"), str):
                    raise ValueError
                kind = event["type"]
                if kind in {"error", "response.failed", "response.incomplete"}:
                    raise CodexError("Codex stream reported an error or incomplete response.")
                if kind in {"response.completed", "response.done"}:
                    terminal = event.get("response")
                    if not isinstance(terminal, dict):
                        raise ValueError
                    return response_text(terminal)
            except (ValueError, TypeError):
                raise CodexError("Malformed Codex event stream.") from None
    raise CodexError("Codex stream ended without a completed response.")


def request_body(model: str, messages: list[dict], response_format: dict | None, reasoning_effort: str | None) -> dict:
    if not messages:
        raise CodexError("Codex requires messages.")
    inputs = []
    for message in messages:
        role, content = message.get("role"), message.get("content")
        if role not in {"system", "developer", "user", "assistant"} or not isinstance(content, str):
            raise CodexError("Codex supports text role messages only; no tools.")
        # Responses represents system instructions as developer messages, not user text.
        inputs.append({"role": "developer" if role == "system" else role,
                       "content": [{"type": "output_text" if role == "assistant" else "input_text", "text": content}]})
    body: dict[str, Any] = {"model": model, "store": False, "stream": True, "input": inputs,
                            "text": {"verbosity": "low"}}
    if response_format is not None:
        if response_format != {"type": "json_object"}:
            raise CodexError("Codex supports only Mem0 JSON-object response format.")
        # The private backend does not guarantee public API text.format support.
        # Enforce JSON locally as well; malformed JSON never reaches Mem0.
        body["input"].insert(0, {"role": "developer", "content": [{"type": "input_text", "text": "Return only a valid JSON object, without markdown fences."}]})
    if reasoning_effort:
        if reasoning_effort not in {"low", "medium", "high", "xhigh"}:
            raise CodexError("Unsupported Codex reasoning effort.")
        body["reasoning"] = {"effort": reasoning_effort}
    return body


def reject_json_constant(value: str):
    raise ValueError("Non-finite JSON number")


class CodexLLM(LLMBase):
    def __init__(self, config=None):
        super().__init__(config)
        self.config.model = self.config.model or DEFAULT_MODEL
        if not isinstance(self.config.model, str) or not self.config.model.strip():
            raise CodexError("Codex model must be a non-empty string.")
        if self.config.api_key:
            raise CodexError("Codex uses interactive OAuth, not an API key.")
        self.store = CredentialStore()

    def generate_response(self, messages, tools=None, tool_choice="auto", **kwargs):
        if tools or tool_choice != "auto" or set(kwargs) - {"response_format"}:
            raise CodexError("Codex adapter supports text/JSON extraction only; no tools or extra request options.")
        response_format = kwargs.get("response_format")
        body = request_body(self.config.model, messages, response_format, self.config.reasoning_effort)
        credentials = self.store.credentials()
        headers = {"Authorization": "Bearer " + credentials["access_token"],
                   "chatgpt-account-id": credentials["account_id"], "OpenAI-Beta": "responses=experimental",
                   "accept": "text/event-stream", "content-type": "application/json", "originator": "pi"}
        try:
            # No retries or alternate providers: ambiguous requests must not be replayed.
            with httpx.Client(timeout=httpx.Timeout(20, connect=10), follow_redirects=False) as client:
                with client.stream("POST", RESPONSES_URL, headers=headers, json=body) as response:
                    if response.status_code != 200:
                        raise CodexError(f"Codex backend rejected request (HTTP {response.status_code}); check login, model and account access.")
                    content_type = response.headers.get("content-type")
                    # Missing MIME is tolerated only through the same bounded SSE validation.
                    if content_type is not None and "text/event-stream" not in content_type.lower():
                        raise CodexError("Codex backend did not return an event stream.")
                    text = read_sse(response)
            if response_format is not None:
                result = json.loads(text, parse_constant=reject_json_constant)
                if not isinstance(result, dict):
                    raise ValueError
            return text
        except (httpx.HTTPError, ValueError, TypeError):
            raise CodexError("Codex request failed or returned invalid JSON; no fallback attempted.") from None
