"""Personal-use Codex OAuth; independent of API startup and Mem0 imports."""
from __future__ import annotations

import base64
from contextlib import contextmanager
import fcntl
import getpass
import hashlib
import json
import math
import os
from pathlib import Path
import secrets
import stat
import tempfile
import time
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx

CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
REDIRECT_URI = "http://localhost:1455/auth/callback"
TOKEN_URL = "https://auth.openai.com/oauth/token"
CLAIM = "https://api.openai.com/auth"
DEFAULT_AUTH_DIR = "/var/lib/mem0/codex"


class CodexError(RuntimeError):
    """Safe to display: never includes upstream bodies or credential material."""


def authorization_flow() -> tuple[str, str, str]:
    verifier = secrets.token_urlsafe(32)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    state = secrets.token_hex(16)
    params = dict(response_type="code", client_id=CLIENT_ID, redirect_uri=REDIRECT_URI,
                  scope="openid profile email offline_access", code_challenge=challenge,
                  code_challenge_method="S256", state=state, id_token_add_organizations="true",
                  codex_cli_simplified_flow="true", originator="pi")
    return verifier, state, "https://auth.openai.com/oauth/authorize?" + urlencode(params)


def callback_code(value: str, state: str) -> str:
    try:
        value = value.strip()
        if len(value) > 8192 or any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError
        url = urlsplit(value)
        expected = urlsplit(REDIRECT_URI)
        if (url.scheme, url.netloc, url.path) != (expected.scheme, expected.netloc, expected.path) or url.fragment:
            raise ValueError
        params = parse_qs(url.query, keep_blank_values=True, strict_parsing=True)
        if "error" in params or len(params.get("state", [])) != 1 or len(params.get("code", [])) != 1:
            raise ValueError
        if not secrets.compare_digest(params["state"][0], state) or not params["code"][0]:
            raise ValueError
        return params["code"][0]
    except (ValueError, KeyError, TypeError):
        raise CodexError("Invalid redirect URL or OAuth state; start login again.") from None


def account_id(access: str) -> str:
    # This claim routes requests; token authenticity is checked by the remote backend.
    try:
        if not isinstance(access, str) or not access.isascii() or any(c.isspace() for c in access):
            raise ValueError
        parts = access.split(".")
        if len(parts) != 3:
            raise ValueError
        payload = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
        account = payload[CLAIM]["chatgpt_account_id"]
        if not isinstance(account, str) or not account or not account.isascii() or any(ord(c) < 33 or ord(c) > 126 for c in account):
            raise ValueError
        return account
    except (ValueError, KeyError, TypeError):
        raise CodexError("Codex token has no valid account claim; re-login required.") from None


def token_request(data: dict[str, str]) -> dict:
    try:
        with httpx.Client(timeout=20, follow_redirects=False) as client:
            with client.stream("POST", TOKEN_URL, data={"client_id": CLIENT_ID, **data}) as response:
                if response.status_code != 200:
                    raise CodexError("Codex token exchange/refresh rejected; re-login required.")
                body = bytearray()
                started = time.monotonic()
                for chunk in response.iter_bytes():
                    body.extend(chunk)
                    if len(body) > 65536 or time.monotonic() - started > 30:
                        raise CodexError("Codex token response exceeded limits.")
                raw = json.loads(body)
        access, refresh, expires = raw["access_token"], raw["refresh_token"], raw["expires_in"]
        if not all(isinstance(v, str) and v and v.isascii() and not any(c.isspace() for c in v) for v in (access, refresh)):
            raise ValueError
        if isinstance(expires, bool) or not isinstance(expires, (int, float)) or not math.isfinite(expires) or expires <= 60:
            raise ValueError
        return {"access_token": access, "refresh_token": refresh, "expires_at": time.time() + expires,
                "account_id": account_id(access)}
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        raise CodexError("Codex token exchange/refresh failed; re-login required.") from None


class CredentialStore:
    def __init__(self, directory: str | None = None):
        self.directory = Path(directory or os.environ.get("MEM0_CODEX_AUTH_DIR", DEFAULT_AUTH_DIR))
        self.path = self.directory / "credentials.json"

    @contextmanager
    def locked(self):
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = self.directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            raise CodexError("Codex credential directory must be owned by the service user, not a symlink.")
        self.directory.chmod(0o700)
        fd = os.open(self.directory / "credentials.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                raise CodexError("Unsafe Codex credential lock.")
            os.fchmod(fd, 0o600)
            deadline = time.monotonic() + 35
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise CodexError("Codex credentials busy; retry later.") from None
                    time.sleep(0.05)
            yield
        finally:
            os.close(fd)

    def _read(self) -> dict:
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd) as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
                    raise ValueError
                raw = stream.read(65537)
                if len(raw) > 65536:
                    raise ValueError
                value = json.loads(raw)
            if not isinstance(value["refresh_token"], str) or not value["refresh_token"] or not value["refresh_token"].isascii() or any(c.isspace() for c in value["refresh_token"]):
                raise ValueError
            if isinstance(value["expires_at"], bool) or not isinstance(value["expires_at"], (int, float)) or not math.isfinite(value["expires_at"]):
                raise ValueError
            if account_id(value["access_token"]) != value["account_id"]:
                raise ValueError
            return value
        except (OSError, ValueError, KeyError, TypeError):
            raise CodexError("Codex credentials missing/unsafe/invalid; run interactive login.") from None

    def _write(self, credentials: dict) -> None:
        fd, name = tempfile.mkstemp(prefix=".credentials-", dir=self.directory)
        try:
            with os.fdopen(fd, "w") as stream:
                json.dump(credentials, stream)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, self.path)
            directory_fd = os.open(self.directory, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            if os.path.exists(name):
                os.unlink(name)

    def login(self, code: str, verifier: str) -> None:
        with self.locked():
            credentials = token_request(dict(grant_type="authorization_code", code=code,
                                             code_verifier=verifier, redirect_uri=REDIRECT_URI))
            self._write(credentials)

    def credentials(self) -> dict:
        # Re-read while locked: another worker may already have rotated the refresh token.
        with self.locked():
            credentials = self._read()
            if credentials["expires_at"] <= time.time() + 60:
                credentials = token_request(dict(grant_type="refresh_token", refresh_token=credentials["refresh_token"]))
                self._write(credentials)
            return credentials


def main() -> int:
    import argparse
    parser = argparse.ArgumentParser(description="Interactive personal-use Codex OAuth login (no API startup required)")
    parser.add_argument("command", choices=["login"])
    parser.parse_args()
    try:
        import sys
        if not sys.stdin.isatty():
            raise CodexError("Interactive TTY required; use docker compose run or exec -it.")
        verifier, state, url = authorization_flow()
        print("Open this URL in your browser (do not share it):\n" + url, flush=True)
        print("After authorization, localhost may fail to load. Copy the FULL URL from the address bar.")
        started = time.monotonic()
        redirect = getpass.getpass("Paste full redirect URL (hidden): ")
        if time.monotonic() - started > 600:
            raise CodexError("Login expired; start again.")
        CredentialStore().login(callback_code(redirect, state), verifier)
        print("Codex credentials saved. No tokens displayed.")
        return 0
    except (CodexError, OSError, EOFError, KeyboardInterrupt) as exc:
        print(str(exc) if isinstance(exc, CodexError) else "Codex login failed or cancelled.")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
