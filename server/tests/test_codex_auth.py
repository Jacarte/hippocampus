"""Offline OAuth/store tests; all tokens and callbacks are synthetic."""
import base64
import hashlib
import json
import multiprocessing
import os
from pathlib import Path
import sys
import time
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from services import codex_auth as auth


def access(account="test-account"):
    payload = base64.urlsafe_b64encode(json.dumps({auth.CLAIM: {"chatgpt_account_id": account}}).encode()).decode().rstrip("=")
    return "header." + payload + ".signature"


def credentials(expiry=None, refresh="fake-refresh"):
    return dict(access_token=access(), refresh_token=refresh, account_id="test-account", expires_at=expiry or time.time() + 3600)


def callback(state="state", **kwargs):
    return auth.REDIRECT_URI + "?" + urlencode(dict(code="fake-code", state=state, **kwargs))


def test_authorization_pkce_and_state():
    verifier, state, url = auth.authorization_flow()
    v2, s2, _ = auth.authorization_flow()
    params = parse_qs(urlsplit(url).query)
    assert len(verifier) == 43 and verifier != v2 and state != s2
    assert params["code_challenge"] == [base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")]
    assert params["code_challenge_method"] == ["S256"]
    assert params["redirect_uri"] == [auth.REDIRECT_URI]
    assert params["state"] == [state]
    assert verifier not in url
    assert auth.callback_code(callback(state), state) == "fake-code"


@pytest.mark.parametrize("value", ["raw-code", "code=x&state=state", "x#state", "http://evil/auth/callback?code=x&state=state",
    "https://localhost:1455/auth/callback?code=x&state=state", "http://localhost:1455/wrong?code=x&state=state",
    callback("wrong"), callback() + "&state=state", callback() + "&code=x", callback() + "#fragment",
    auth.REDIRECT_URI + "?code=x", callback(error="access_denied"), auth.REDIRECT_URI + "?code=&state=state",
    "http://user@localhost:1455/auth/callback?code=x&state=state", "http://local\nhost:1455/auth/callback?code=x&state=state"])
def test_callback_rejects_non_full_or_untrusted_redirect(value):
    with pytest.raises(auth.CodexError):
        auth.callback_code(value, "state")


def fake_token_http(monkeypatch, response):
    real_client = httpx.Client
    requests = []
    def handler(request):
        requests.append(request)
        return response(request)
    monkeypatch.setattr(auth.httpx, "Client", lambda **kw: real_client(transport=httpx.MockTransport(handler), **kw))
    return requests


def test_token_exchange_fields(monkeypatch):
    requests = fake_token_http(monkeypatch, lambda req: httpx.Response(200, json=dict(access_token=access(), refresh_token="fake-refresh", expires_in=3600)))
    result = auth.token_request(dict(grant_type="authorization_code", code="fake-code", code_verifier="fake-verifier", redirect_uri=auth.REDIRECT_URI))
    fields = parse_qs(requests[0].content.decode())
    assert fields["code_verifier"] == ["fake-verifier"]
    assert fields["client_id"] == [auth.CLIENT_ID]
    assert str(requests[0].url) == auth.TOKEN_URL
    assert result["account_id"] == "test-account"
    assert result["expires_at"] > time.time() + 3500


@pytest.mark.parametrize("status,body", [(400, {"error": "SECRET"}), (302, {}), (200, {}),
    (200, dict(access_token="bad", refresh_token="SECRET", expires_in=3600)),
    (200, dict(access_token=access(), refresh_token="SECRET", expires_in=-1)),
    (200, dict(access_token=access(), refresh_token="SECRET", expires_in=True)),
    (200, dict(access_token=access(), refresh_token="SECRET", expires_in="3600"))])
def test_exchange_and_refresh_fail_closed_without_secrets(monkeypatch, status, body):
    fake_token_http(monkeypatch, lambda req: httpx.Response(status, json=body))
    for grant in ("authorization_code", "refresh_token"):
        with pytest.raises(auth.CodexError) as error:
            auth.token_request(dict(grant_type=grant))
        assert "SECRET" not in str(error.value)


def test_token_network_error_sanitized(monkeypatch):
    def fail(req):
        raise httpx.ReadTimeout("SECRET")
    fake_token_http(monkeypatch, fail)
    with pytest.raises(auth.CodexError, match="failed") as error:
        auth.token_request({})
    assert "SECRET" not in str(error.value)


def test_secure_atomic_store_and_refresh(tmp_path, monkeypatch):
    store = auth.CredentialStore(str(tmp_path / "private"))
    with store.locked():
        store._write(credentials(time.time() - 10))
    before = store.path.stat().st_ino
    calls = []
    def refresh(data):
        calls.append(data)
        return credentials(refresh="rotated")
    monkeypatch.setattr(auth, "token_request", refresh)
    assert store.credentials()["refresh_token"] == "rotated"
    assert store.credentials()["refresh_token"] == "rotated"
    assert calls == [dict(grant_type="refresh_token", refresh_token="fake-refresh")]
    assert store.path.stat().st_ino != before
    assert store.directory.stat().st_mode & 0o777 == 0o700
    assert store.path.stat().st_mode & 0o777 == 0o600
    assert (store.directory / "credentials.lock").stat().st_mode & 0o777 == 0o600
    assert not list(store.directory.glob(".credentials-*"))


def test_failed_refresh_and_login_preserve_credentials(tmp_path, monkeypatch):
    store = auth.CredentialStore(str(tmp_path))
    with store.locked():
        store._write(credentials(time.time() - 10))
    previous = store.path.read_bytes()
    def fail(data):
        raise auth.CodexError("Rejected")
    monkeypatch.setattr(auth, "token_request", fail)
    with pytest.raises(auth.CodexError):
        store.credentials()
    with pytest.raises(auth.CodexError):
        store.login("code", "verifier")
    assert store.path.read_bytes() == previous


def test_missing_insecure_symlink_and_corrupt_store_rejected(tmp_path):
    store = auth.CredentialStore(str(tmp_path))
    with pytest.raises(auth.CodexError):
        store.credentials()
    with store.locked():
        store._write(credentials())
    store.path.chmod(0o644)
    with pytest.raises(auth.CodexError):
        store.credentials()
    store.path.unlink()
    target = tmp_path / "target"
    target.write_text("{}")
    store.path.symlink_to(target)
    with pytest.raises(auth.CodexError):
        store.credentials()
    store.path.unlink()
    store.path.write_text("{broken")
    store.path.chmod(0o600)
    with pytest.raises(auth.CodexError):
        store.credentials()


def test_concurrent_process_refresh_rotates_once(tmp_path, monkeypatch):
    store = auth.CredentialStore(str(tmp_path))
    with store.locked():
        store._write(credentials(time.time() - 10))
    ctx = multiprocessing.get_context("fork")
    calls = ctx.Value("i", 0)
    queue = ctx.Queue()
    def refresh(data):
        with calls.get_lock():
            calls.value += 1
        time.sleep(0.1)
        return credentials(refresh="rotated")
    monkeypatch.setattr(auth, "token_request", refresh)
    def worker():
        queue.put(store.credentials()["refresh_token"])
    processes = [ctx.Process(target=worker) for _ in range(4)]
    for process in processes:
        process.start()
    for process in processes:
        process.join(5)
        assert process.exitcode == 0
    assert [queue.get(timeout=1) for _ in processes] == ["rotated"] * 4
    assert calls.value == 1


def test_login_and_refresh_share_lock(tmp_path, monkeypatch):
    store = auth.CredentialStore(str(tmp_path))
    with store.locked():
        store._write(credentials(time.time() - 10))
    ctx = multiprocessing.get_context("fork")
    refreshing = ctx.Event()
    def exchange(data):
        if data["grant_type"] == "refresh_token":
            refreshing.set()
            time.sleep(0.2)
            return credentials(refresh="refreshed")
        return credentials(refresh="new-login")
    monkeypatch.setattr(auth, "token_request", exchange)
    process = ctx.Process(target=store.credentials)
    process.start()
    assert refreshing.wait(3)
    store.login("code", "verifier")
    process.join(3)
    assert process.exitcode == 0
    assert store.credentials()["refresh_token"] == "new-login"


def test_manual_cli_hidden_callback_and_expiry(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["codex_auth", "login"])
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(auth, "authorization_flow", lambda: ("verifier", "state", "https://example.invalid/authorize"))
    monkeypatch.setattr(auth.getpass, "getpass", lambda prompt: callback())
    calls = []
    monkeypatch.setattr(auth.CredentialStore, "login", lambda self, code, verifier: calls.append((code, verifier)))
    assert auth.main() == 0
    assert calls == [("fake-code", "verifier")]
    output = capsys.readouterr().out
    assert "fake-code" not in output and "verifier" not in output
    ticks = iter([0, 601])
    monkeypatch.setattr(auth.time, "monotonic", lambda: next(ticks))
    assert auth.main() == 1
    assert len(calls) == 1


def test_failed_atomic_replace_keeps_previous_store(tmp_path, monkeypatch):
    store = auth.CredentialStore(str(tmp_path))
    with store.locked():
        store._write(credentials())
    previous = store.path.read_bytes()
    def fail(source, target):
        raise OSError("synthetic failure")
    monkeypatch.setattr(auth.os, "replace", fail)
    with store.locked(), pytest.raises(OSError):
        store._write(credentials(refresh="new"))
    assert store.path.read_bytes() == previous
    assert not list(tmp_path.glob(".credentials-*"))


def test_oversized_token_response_rejected(monkeypatch):
    fake_token_http(monkeypatch, lambda req: httpx.Response(200, content=b"x" * 65537))
    with pytest.raises(auth.CodexError, match="limits"):
        auth.token_request({})


def test_manual_cli_requires_tty(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["codex_auth", "login"])
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)
    assert auth.main() == 1
    assert "TTY required" in capsys.readouterr().out
