"""Offline Codex Responses protocol tests, with synthetic credentials only."""
import json
from pathlib import Path
import sys

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from services import codex_llm as llm
from services.codex_auth import CodexError


def terminal(text='{"facts": []}', status="completed"):
    return {"status": status, "output": [{"type": "message", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": text}]}]}


def event(kind="response.completed", response=None):
    return "data: " + json.dumps(dict(type=kind, response=response if response is not None else terminal())) + "\n\n"


def stream(text, content_type="text/event-stream"):
    headers = {} if content_type is None else {"content-type": content_type}
    return httpx.Response(200, content=text.encode(), headers=headers)


def test_sse_uses_completed_output_not_partial_delta():
    data = ': keepalive\r\n\r\ndata: {"type":"response.output_text.delta","delta":"WRONG"}\n\n'
    data += event()
    assert llm.read_sse(stream(data)) == '{"facts": []}'
    assert llm.read_sse(stream(event("response.done"))) == '{"facts": []}'


@pytest.mark.parametrize("data", ["", "data: [DONE]\n\n", 'data: {bad}\n\n', 'data: []\n\n',
    'data: {"type":"response.completed"}\n\n', event("response.failed"), event("error"), event("response.incomplete"),
    event(response=terminal(status="incomplete")), event(response=terminal(status="failed")),
    event(response={"status": "completed", "output": []}), event(response={"status": "completed", "output": [{"type": "function_call"}]}),
    event(response={"status": "completed", "output": [{"type": "message", "role": "assistant", "status": "completed", "content": [{"type": "refusal"}]}]})])
def test_sse_malformed_incomplete_error_and_tool_outputs_rejected(data):
    with pytest.raises(CodexError):
        llm.read_sse(stream(data))


def test_response_size_limit_before_line_buffer(monkeypatch):
    monkeypatch.setattr(llm, "MAX_RESPONSE_BYTES", 10)
    with pytest.raises(CodexError, match="limits"):
        llm.read_sse(stream("data:" + "x" * 100))


def test_request_preserves_roles_and_json_instruction():
    messages = [dict(role=role, content=role + " text") for role in ("system", "user", "assistant", "developer")]
    body = llm.request_body(llm.DEFAULT_MODEL, messages, {"type": "json_object"}, "low")
    assert [item["role"] for item in body["input"]] == ["developer", "developer", "user", "assistant", "developer"]
    assert [item["content"][0]["text"] for item in body["input"][1:]] == [item["content"] for item in messages]
    assert body["input"][3]["content"][0]["type"] == "output_text"
    assert body["store"] is False and body["stream"] is True
    assert body["reasoning"] == {"effort": "low"}
    assert "tools" not in body and "temperature" not in body


@pytest.mark.parametrize("messages,format", [([], None), ([dict(role="tool", content="x")], None),
    ([dict(role="user", content=[{}])], None), ([dict(role="user", content="x")], {"type": "json_schema"})])
def test_unsupported_messages_and_formats_rejected(messages, format):
    with pytest.raises(CodexError):
        llm.request_body(llm.DEFAULT_MODEL, messages, format, None)


def adapter_http(monkeypatch, response):
    real_client = httpx.Client
    requests = []
    def handler(request):
        requests.append(request)
        return response(request)
    monkeypatch.setattr(llm.httpx, "Client", lambda **kw: real_client(transport=httpx.MockTransport(handler), **kw))
    monkeypatch.setattr(llm.CredentialStore, "credentials", lambda self: dict(access_token="FAKE-ACCESS", account_id="FAKE-ACCOUNT"))
    return requests


def test_adapter_mem0_json_and_headers(monkeypatch):
    requests = adapter_http(monkeypatch, lambda req: stream(event()))
    adapter = llm.CodexLLM({"model": llm.DEFAULT_MODEL})
    assert adapter.generate_response([dict(role="user", content="extract")], response_format={"type": "json_object"}) == '{"facts": []}'
    assert len(requests) == 1
    request = requests[0]
    assert str(request.url) == llm.RESPONSES_URL
    assert request.headers["authorization"] == "Bearer FAKE-ACCESS"
    assert request.headers["chatgpt-account-id"] == "FAKE-ACCOUNT"
    assert request.headers["OpenAI-Beta"] == "responses=experimental"
    assert request.headers["originator"] == "pi"
    assert json.loads(request.content)["model"] == llm.DEFAULT_MODEL


@pytest.mark.parametrize("kind", ["response.completed", "response.done"])
def test_adapter_accepts_terminal_sse_without_content_type(monkeypatch, kind):
    response = stream(event(kind), content_type=None)
    assert "content-type" not in response.headers
    requests = adapter_http(monkeypatch, lambda req: response)
    assert llm.CodexLLM().generate_response(
        [dict(role="user", content="extract")], response_format={"type": "json_object"}
    ) == '{"facts": []}'
    assert len(requests) == 1


@pytest.mark.parametrize("content_type", ["text/event-stream", None])
@pytest.mark.parametrize("text", ["not JSON", "[]", '{"facts": NaN}', '```json\n{}\n```'])
def test_invalid_json_never_returned_to_mem0(monkeypatch, text, content_type):
    adapter_http(monkeypatch, lambda req: stream(event(response=terminal(text)), content_type))
    with pytest.raises(CodexError, match="invalid JSON"):
        llm.CodexLLM().generate_response([dict(role="user", content="extract")], response_format={"type": "json_object"})


@pytest.mark.parametrize("status", [401, 403, 429, 500, 302])
def test_http_failures_no_retry_or_fallback(monkeypatch, status):
    requests = adapter_http(monkeypatch, lambda req: httpx.Response(status, text="SECRET"))
    with pytest.raises(CodexError) as error:
        llm.CodexLLM().generate_response([dict(role="user", content="extract")])
    assert "SECRET" not in str(error.value) and len(requests) == 1


def test_transport_failure_sanitized_and_no_retry(monkeypatch):
    def fail(request):
        raise httpx.ReadTimeout("SECRET")
    requests = adapter_http(monkeypatch, fail)
    with pytest.raises(CodexError) as error:
        llm.CodexLLM().generate_response([dict(role="user", content="extract")])
    assert "SECRET" not in str(error.value) and len(requests) == 1


def test_no_tools_executed_or_sent(monkeypatch):
    requests = adapter_http(monkeypatch, lambda req: stream(event()))
    with pytest.raises(CodexError, match="no tools"):
        llm.CodexLLM().generate_response([dict(role="user", content="extract")], tools=[dict(type="function")])
    assert requests == []


@pytest.mark.parametrize("data", [
    "<html>SECRET</html>", json.dumps(terminal()), "", "data: {bad}\n\n", "data: []\n\n",
    'data: {"type":"response.completed"}\n\n',
    'data: {"type":"response.output_text.delta","delta":"SECRET"}\n\n',
    event().rstrip("\n"), event("error"), event("response.failed"), event("response.incomplete"),
    event(response=terminal(status="incomplete")),
    event(response={"status": "completed", "output": [{"type": "function_call"}]}),
    event(response={"status": "completed", "output": [{"type": "message", "role": "assistant",
        "status": "completed", "content": [{"type": "refusal"}]}]}),
])
def test_missing_content_type_invalid_stream_rejected(monkeypatch, data):
    requests = adapter_http(monkeypatch, lambda req: stream(data, content_type=None))
    with pytest.raises(CodexError) as error:
        llm.CodexLLM().generate_response([dict(role="user", content="extract")])
    assert "SECRET" not in str(error.value) and len(requests) == 1


@pytest.mark.parametrize("content_type", ["application/json", "text/html", "text/plain", ""])
def test_non_sse_response_rejected(monkeypatch, content_type):
    requests = adapter_http(monkeypatch, lambda req: stream(event(), content_type))
    with pytest.raises(CodexError, match="event stream"):
        llm.CodexLLM().generate_response([dict(role="user", content="extract")])
    assert len(requests) == 1


def test_stream_elapsed_limit(monkeypatch):
    ticks = iter([0, 121])
    monkeypatch.setattr(llm.time, "monotonic", lambda: next(ticks))
    with pytest.raises(CodexError, match="limits"):
        llm.read_sse(stream(event()))
