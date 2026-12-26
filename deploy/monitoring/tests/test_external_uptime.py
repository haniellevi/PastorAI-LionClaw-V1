from __future__ import annotations

import email.message
import http.client
import io
import socket
import ssl
import sys
import urllib.error
import urllib.request
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import external_uptime as uptime  # noqa: E402


WORKFLOW = (
    Path(__file__).resolve().parents[3]
    / ".github"
    / "workflows"
    / "uptime-externo.yml"
)


# Synthetic server shell from layout.tsx and the initial HomeContent loading state.
_PANEL_HEAD = (
    b'<!doctype html><html lang="pt-BR"><head>'
    b'<meta name="application-name" content="Igreja 12">'
    b'<link rel="manifest" href="/manifest.webmanifest">'
    b'<link rel="icon" href="/brand/diamante-silhueta-16.svg">'
    b'</head><body>'
)
_PANEL_LOADER = b'<div role="status" class="full-loader"><span class="spinner"></span></div>'
_PANEL_END = b'</body></html>'
_PANEL_HTML = _PANEL_HEAD + _PANEL_LOADER + _PANEL_END


@pytest.mark.parametrize(
    ("body", "headers", "exit_code", "reason"),
    [
        (b"<html><body>Maintenance</body></html>", {"CF-RAY": "fake"},
         uptime.EXIT_INCONCLUSIVE, "panel_identity_unverified"),
        (b"<html><body><form>Login</form></body></html>", {},
         uptime.EXIT_INCONCLUSIVE, "panel_identity_unverified"),
        (_PANEL_HTML[:-len(_PANEL_END)] + b" " * 16384
         + b'<script src="/cdn-cgi/challenge-platform/test"></script>' + _PANEL_END,
         {"CF-RAY": "fake"}, uptime.EXIT_INCONCLUSIVE, "edge_challenge_page"),
    ],
)
def test_panel_rejects_unverified_html(monkeypatch, capsys, body, headers, exit_code, reason):
    _patch_no_sleep(monkeypatch)
    monkeypatch.setattr(
        uptime._OPENER, "open",
        lambda request, timeout: _healthy_api_or(
            request, lambda _: _FakeResponse(body=body, headers={"Content-Type": "text/html", **headers})
        ),
    )
    assert uptime.main() == exit_code
    output = capsys.readouterr().out
    assert f"reason={reason}" in output
    assert "summary=ok" not in output


@pytest.fixture(autouse=True)
def _block_external_sockets(monkeypatch: pytest.MonkeyPatch) -> None:
    def _deny(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("acesso a rede/socket bloqueado nos testes")

    monkeypatch.setattr(socket, "socket", _deny)
    monkeypatch.setattr(socket, "create_connection", _deny)
    monkeypatch.setattr(socket, "getaddrinfo", _deny)


class _FakeResponse:
    def __init__(
        self,
        *,
        status: int = 200,
        body: bytes = b"",
        headers: dict[str, str] | list[tuple[str, str]] | None = None,
        reason: str = "OK",
        read_error: BaseException | None = None,
    ) -> None:
        self.status = status
        self.reason = reason
        self._body = body
        self._read_error = read_error
        self.headers = _make_headers(headers or {})

    def __enter__(self) -> _FakeResponse:
        return self

    def __exit__(self, *_args: object) -> None:
        return None

    def read(self, _limit: int = -1) -> bytes:
        if self._read_error is not None:
            raise self._read_error
        return self._body[:_limit] if _limit >= 0 else self._body


class _FailingReadStream(io.BytesIO):
    def __init__(self, error: BaseException) -> None:
        super().__init__(b"")
        self._error = error

    def read(self, _size: int | None = -1) -> bytes:
        raise self._error


def _make_headers(
    values: dict[str, str] | list[tuple[str, str]],
) -> email.message.Message:
    message = email.message.Message()
    pairs = values.items() if isinstance(values, dict) else values
    for key, value in pairs:
        message.add_header(key, value)
    return message


def _http_error(
    url: str,
    code: int,
    reason: str,
    headers: dict[str, str] | list[tuple[str, str]],
    body: bytes = b"<html><body>CORPO-SECRETO-NAO-LOGAR</body></html>",
    read_error: BaseException | None = None,
) -> urllib.error.HTTPError:
    fp = _FailingReadStream(read_error) if read_error is not None else io.BytesIO(body)
    return urllib.error.HTTPError(
        url=url,
        code=code,
        msg=reason,
        hdrs=_make_headers(headers),
        fp=fp,
    )


def _patch_no_sleep(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    sleeps: list[int] = []
    monkeypatch.setattr(uptime.time, "sleep", lambda seconds: sleeps.append(seconds))
    return sleeps


def _healthy_api_or(
    request: urllib.request.Request,
    panel_handler,
) -> _FakeResponse:
    if request.full_url.endswith("/health"):
        return _FakeResponse(body=b'{"status":"ok"}')
    if request.full_url.endswith("/ready"):
        return _FakeResponse(body=b'{"status":"ready"}')
    return panel_handler(request)


def test_user_agent_identifies_uptime_bot_honestly_and_returns_ok_only_when_all_healthy(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    sleeps = _patch_no_sleep(monkeypatch)
    seen_user_agents: list[str] = []

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        assert timeout == 5
        assert request.get_method() == "GET"
        user_agent = request.get_header("User-agent")
        assert user_agent is not None
        seen_user_agents.append(user_agent)
        return _healthy_api_or(
            request,
            lambda _req: _FakeResponse(
                body=_PANEL_HTML,
                headers={"Server": "cloudflare", "Content-Type": "text/html; charset=utf-8"},
            ),
        )

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_OK == 0
    assert sleeps == []
    assert "summary=ok" in output
    assert "::warning " not in output
    assert len(seen_user_agents) == 3
    for user_agent in seen_user_agents:
        assert user_agent == uptime.USER_AGENT
        assert user_agent.startswith("Igreja12-Uptime/1.0")
        assert "github.com/haniellevi/PastorAI-LionClaw-V1" in user_agent
        lowered = user_agent.lower()
        for forbidden in ("python-urllib", "mozilla", "chrome", "safari", "firefox"):
            assert forbidden not in lowered


@pytest.mark.parametrize(
    ("case_id", "code", "headers", "body", "expected_responder", "expected_reason"),
    [
        (
            "S1-cf-403-html-sem-headers-origem",
            403,
            {
                "Server": "cloudflare",
                "CF-RAY": "0000000000000000-AAA",
                "Content-Type": "text/html; charset=utf-8",
            },
            b"<html><body>Acesso negado CORPO-SECRETO-NAO-LOGAR</body></html>",
            "cloudflare_or_origin",
            "edge_or_origin_forbidden",
        ),
        (
            "S2-cf-403-text-plain-generico",
            403,
            {
                "Server": "cloudflare",
                "CF-RAY": "0000000000000000-AAA",
                "Content-Type": "text/plain; charset=UTF-8",
            },
            b"error code: 1010 CORPO-SECRETO-NAO-LOGAR",
            "cloudflare_or_origin",
            "edge_or_origin_forbidden",
        ),
        (
            "S3a-apenas-cf-ray",
            403,
            {"CF-RAY": "0000000000000000-AAA"},
            b"forbidden",
            "cloudflare_or_origin",
            "edge_or_origin_forbidden",
        ),
        (
            "S3b-apenas-x-vercel-id",
            403,
            {"x-vercel-id": "gru1::abc123"},
            b"forbidden",
            "vercel_or_origin",
            "edge_or_origin_forbidden",
        ),
        (
            "S4-cf-403-json-origem",
            403,
            {
                "Server": "cloudflare",
                "CF-RAY": "0000000000000000-AAA",
                "Content-Type": "application/json",
            },
            b'{"error":"forbidden"}',
            "cloudflare_or_origin",
            "edge_or_origin_forbidden",
        ),
        (
            "S5-cf-429-json-sem-mitigated",
            429,
            {
                "Server": "cloudflare",
                "CF-RAY": "0000000000000000-AAA",
                "Content-Type": "application/json",
                "Retry-After": "30",
            },
            b'{"error":"too_many_requests"}',
            "cloudflare_or_origin",
            "edge_or_origin_rate_limited",
        ),
    ],
)
def test_cdn_headers_without_positive_proof_are_inconclusive_and_nonzero(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    case_id: str,
    code: int,
    headers: dict[str, str],
    body: bytes,
    expected_responder: str,
    expected_reason: str,
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        def fail_panel(req: urllib.request.Request) -> _FakeResponse:
            raise _http_error(req.full_url, code, "Forbidden", headers, body=body)

        return _healthy_api_or(request, fail_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_INCONCLUSIVE, case_id
    assert exit_code != 0
    assert "classification=inconclusive" in output
    assert f"responder={expected_responder}" in output
    assert f"reason={expected_reason}" in output
    assert "summary=inconclusive" in output
    assert "summary=ok" not in output
    assert "CORPO-SECRETO-NAO-LOGAR" not in output
    assert "https://app.igreja12.com.br/" not in output
    assert "https://api.igreja12.com.br/" not in output
    assert "0000000000000000-AAA" not in output


@pytest.mark.parametrize(
    ("code", "headers", "body", "expected_responder", "expected_reason"),
    [
        (
            403,
            {
                "Server": "cloudflare",
                "cf-mitigated": "challenge",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                "Content-Type": "text/html; charset=UTF-8",
            },
            b"<html>challenge CORPO-SECRETO-NAO-LOGAR</html>",
            "cloudflare",
            "edge_mitigation",
        ),
        (
            403,
            {
                "Server": "Vercel",
                "x-vercel-mitigated": "challenge",
                "x-vercel-id": "gru1::abc",
                "Content-Type": "text/html",
            },
            b"<html>vercel challenge</html>",
            "vercel",
            "edge_mitigation",
        ),
        (
            403,
            {
                "x-amzn-waf-action": "captcha",
                "Content-Type": "text/html",
            },
            b"<html>aws captcha</html>",
            "aws_waf",
            "edge_mitigation",
        ),
        (
            403,
            {
                "Server": "cloudflare",
                "CF-RAY": "0000000000000000-AAA",
                "Content-Type": "text/plain; charset=UTF-8",
            },
            b"error code: 1010",
            "cloudflare",
            "cloudflare_bic_1010",
        ),
    ],
)
def test_positive_bot_block_proof_is_bot_blocked_and_nonzero(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    code: int,
    headers: dict[str, str],
    body: bytes,
    expected_responder: str,
    expected_reason: str,
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        def fail_panel(req: urllib.request.Request) -> _FakeResponse:
            raise _http_error(req.full_url, code, "Forbidden", headers, body=body)

        return _healthy_api_or(request, fail_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_BOT_BLOCKED
    assert exit_code != 0
    assert "classification=bot_blocked" in output
    assert f"responder={expected_responder}" in output
    assert f"reason={expected_reason}" in output
    assert "summary=bot_blocked" in output
    assert "summary=ok" not in output
    assert "::warning " in output
    assert "CORPO-SECRETO-NAO-LOGAR" not in output
    assert "error code: 1010" not in output


@pytest.mark.parametrize(
    ("headers", "body", "expected_exit", "expected_classification", "expected_reason"),
    [
        (
            {
                "Server": "cloudflare",
                "cf-mitigated": "challenge",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                "Content-Type": "text/html",
            },
            b"<html><title>Just a moment...</title></html>",
            uptime.EXIT_BOT_BLOCKED,
            "bot_blocked",
            "edge_mitigation",
        ),
        (
            {
                "Server": "cloudflare",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                "Content-Type": "text/html; charset=utf-8",
            },
            b"<html><script src='/cdn-cgi/challenge-platform/h/b/orchestrate'></script></html>",
            uptime.EXIT_INCONCLUSIVE,
            "inconclusive",
            "edge_challenge_page",
        ),
        (
            {
                "Server": "Vercel",
                "x-vercel-id": "gru1::abc",
                "Content-Type": "text/html",
            },
            b"<html><title>Vercel Security Checkpoint</title></html>",
            uptime.EXIT_INCONCLUSIVE,
            "inconclusive",
            "edge_challenge_page",
        ),
        (
            {
                "Server": "cloudflare",
                "cf-mitigated": "arbitrary",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                "Content-Type": "text/html",
            },
            b"<html><body>ok</body></html>",
            uptime.EXIT_INCONCLUSIVE,
            "inconclusive",
            "mitigation_header_conflict",
        ),
        (
            {
                "Server": "cloudflare",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                "Content-Type": "text/html",
            },
            b"   \n  ",
            uptime.EXIT_OUTAGE,
            "outage",
            "empty_body",
        ),
    ],
)
def test_http_200_challenge_or_empty_body_is_never_accepted_as_healthy(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    headers: dict[str, str],
    body: bytes,
    expected_exit: int,
    expected_classification: str,
    expected_reason: str,
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        return _healthy_api_or(
            request,
            lambda _req: _FakeResponse(status=200, body=body, headers=headers),
        )

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == expected_exit
    assert exit_code != 0
    assert f"classification={expected_classification}" in output
    assert f"reason={expected_reason}" in output
    assert "summary=ok" not in output


@pytest.mark.parametrize(
    ("code", "headers", "expected_responder", "expected_reason"),
    [
        (
            502,
            {"Server": "cloudflare", "CF-RAY": "a1b2c3d4e5f6a7b8-GRU", "Content-Type": "text/html"},
            "cloudflare_or_origin",
            "server_error",
        ),
        (
            521,
            {"Server": "cloudflare", "CF-RAY": "a1b2c3d4e5f6a7b8-GRU"},
            "cloudflare",
            "origin_unreachable",
        ),
        (
            503,
            {"Server": "cloudflare", "CF-RAY": "a1b2c3d4e5f6a7b8-GRU"},
            "cloudflare_or_origin",
            "server_error",
        ),
        (
            404,
            {"Server": "cloudflare", "CF-RAY": "a1b2c3d4e5f6a7b8-GRU", "x-nextjs-cache": "MISS"},
            "origin_via_cloudflare",
            "not_found",
        ),
        (
            403,
            {},
            "unknown",
            "forbidden",
        ),
        (
            403,
            {"Server": "nginx/1.24.0 (Ubuntu)", "Content-Type": "text/html"},
            "nginx",
            "forbidden",
        ),
        (
            403,
            {
                "Server": "cloudflare",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                "x-nextjs-cache": "HIT",
                "Content-Type": "text/html",
            },
            "origin_via_cloudflare",
            "forbidden",
        ),
        (
            403,
            {
                "Server": "cloudflare",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                "cf-mitigated": "arbitrary",
                "x-nextjs-cache": "HIT",
                "WWW-Authenticate": "Bearer realm=admin",
            },
            "origin_via_cloudflare",
            "auth_required",
        ),
        (
            403,
            {
                "Server": "cloudflare",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                "cf-mitigated": "challenge",
                "x-nextjs-cache": "HIT",
            },
            "origin_via_cloudflare",
            "forbidden",
        ),
        (
            403,
            {
                "Server": "cloudflare",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                "cf-mitigated": "challenge",
                "WWW-Authenticate": "Basic realm=painel",
            },
            "cloudflare_or_origin",
            "auth_required",
        ),
    ],
)
def test_real_panel_outage_and_origin_auth_precedence_remain_outage(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    code: int,
    headers: dict[str, str],
    expected_responder: str,
    expected_reason: str,
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        def fail_panel(req: urllib.request.Request) -> _FakeResponse:
            raise _http_error(req.full_url, code, "Error", headers)

        return _healthy_api_or(request, fail_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_OUTAGE == 1
    assert "classification=outage" in output
    assert f"responder={expected_responder}" in output
    assert f"reason={expected_reason}" in output
    assert "summary=outage" in output
    assert "failed_checks=panel" in output
    assert "::warning " not in output


def test_duplicate_www_authenticate_header_preserves_auth_required(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        def fail_panel(req: urllib.request.Request) -> _FakeResponse:
            raise _http_error(
                req.full_url,
                403,
                "Forbidden",
                [
                    ("Server", "cloudflare"),
                    ("CF-RAY", "a1b2c3d4e5f6a7b8-GRU"),
                    ("WWW-Authenticate", "Basic realm=admin"),
                    ("WWW-Authenticate", ""),
                ],
            )

        return _healthy_api_or(request, fail_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_OUTAGE == 1
    assert "reason=auth_required" in output
    assert "auth_scheme=basic" in output
    assert "realm=admin" not in output


@pytest.mark.parametrize(
    "headers",
    [
        [
            ("Server", "cloudflare"),
            ("CF-RAY", "a1b2c3d4e5f6a7b8-GRU"),
            ("cf-mitigated", "challenge"),
            ("cf-mitigated", "none"),
        ],
        [
            ("Server", "cloudflare"),
            ("CF-RAY", "a1b2c3d4e5f6a7b8-GRU"),
            ("cf-mitigated", "challenge"),
            ("x-vercel-mitigated", "deny"),
        ],
        [
            ("Server", "cloudflare"),
            ("CF-RAY", "a1b2c3d4e5f6a7b8-GRU"),
            ("cf-mitigated", "arbitrary"),
        ],
    ],
)
def test_conflicting_or_invalid_mitigation_headers_are_inconclusive(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    headers: list[tuple[str, str]],
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        def fail_panel(req: urllib.request.Request) -> _FakeResponse:
            raise _http_error(req.full_url, 403, "Forbidden", headers)

        return _healthy_api_or(request, fail_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_INCONCLUSIVE
    assert "classification=inconclusive" in output
    assert "reason=mitigation_header_conflict" in output
    assert "summary=inconclusive" in output


@pytest.mark.parametrize(
    ("exc", "expected_reason"),
    [
        (urllib.error.URLError(TimeoutError("timed out")), "timeout"),
        (urllib.error.URLError(socket.gaierror("name not resolved")), "dns_error"),
        (urllib.error.URLError(ssl.SSLError("certificate verify failed")), "tls_error"),
        (http.client.RemoteDisconnected("closed"), "connection_error"),
    ],
)
def test_panel_network_failure_remains_outage_with_clear_reason(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    exc: Exception,
    expected_reason: str,
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        def fail_panel(_req: urllib.request.Request) -> _FakeResponse:
            raise exc

        return _healthy_api_or(request, fail_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_OUTAGE == 1
    assert "http_status=000" in output
    assert "responder=network" in output
    assert f"reason={expected_reason}" in output
    assert "summary=outage" in output


def test_read_timeout_on_200_is_outage_and_read_timeout_on_500_keeps_500(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen_200_timeout(
        request: urllib.request.Request, timeout: int = 5
    ) -> _FakeResponse:
        return _healthy_api_or(
            request,
            lambda _req: _FakeResponse(status=200, read_error=TimeoutError("read timed out")),
        )

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen_200_timeout)
    assert uptime.main() == uptime.EXIT_OUTAGE
    output_200 = capsys.readouterr().out
    assert "http_status=000" in output_200
    assert "reason=timeout" in output_200

    def fake_urlopen_500_read_error(
        request: urllib.request.Request, timeout: int = 5
    ) -> _FakeResponse:
        def fail_panel(req: urllib.request.Request) -> _FakeResponse:
            raise _http_error(
                req.full_url,
                500,
                "Internal Server Error",
                {"Server": "nginx/1.24.0"},
                read_error=TimeoutError("body read timeout"),
            )

        return _healthy_api_or(request, fail_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen_500_read_error)
    assert uptime.main() == uptime.EXIT_OUTAGE
    output_500 = capsys.readouterr().out
    assert "http_status=500" in output_500
    assert "reason=server_error" in output_500


def test_api_outage_has_precedence_reports_origin_and_lists_unverified_panel(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        if request.full_url.endswith("/health"):
            return _FakeResponse(body=b'{"status":"ok"}')
        if request.full_url.endswith("/ready"):
            return _FakeResponse(
                body=b'{"status":"degraded"}',
                headers={"Server": "cloudflare", "CF-RAY": "a1b2c3d4e5f6a7b8-GRU"},
            )
        raise _http_error(
            request.full_url,
            403,
            "Forbidden",
            {
                "Server": "cloudflare",
                "cf-mitigated": "challenge",
                "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
            },
        )

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_OUTAGE == 1
    assert "check=api-ready" in output
    assert "responder=origin_via_cloudflare" in output
    assert "reason=unexpected_status" in output
    assert "summary=outage failed_checks=api-ready unverified_checks=panel" in output


def test_api_mitigated_403_is_still_outage(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        if request.full_url.endswith("/health"):
            raise _http_error(
                request.full_url,
                403,
                "Forbidden",
                {
                    "Server": "cloudflare",
                    "cf-mitigated": "challenge",
                    "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                },
            )
        if request.full_url.endswith("/ready"):
            return _FakeResponse(body=b'{"status":"ready"}')
        return _FakeResponse(body=_PANEL_HTML, headers={"Content-Type": "text/html"})

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_OUTAGE == 1
    assert "summary=outage failed_checks=api-health" in output


def test_panel_mixed_bot_block_and_inconclusive_becomes_inconclusive(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _patch_no_sleep(monkeypatch)
    panel_attempts = 0

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        def fail_panel(req: urllib.request.Request) -> _FakeResponse:
            nonlocal panel_attempts
            panel_attempts += 1
            if panel_attempts == 1:
                raise _http_error(
                    req.full_url,
                    403,
                    "Forbidden",
                    {
                        "Server": "cloudflare",
                        "cf-mitigated": "challenge",
                        "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                    },
                )
            if panel_attempts == 2:
                raise _http_error(
                    req.full_url,
                    403,
                    "Forbidden",
                    {"Server": "cloudflare", "CF-RAY": "a1b2c3d4e5f6a7b8-GRU"},
                )
            raise _http_error(
                req.full_url,
                429,
                "Too Many Requests",
                {"Server": "cloudflare", "CF-RAY": "a1b2c3d4e5f6a7b8-GRU"},
            )

        return _healthy_api_or(request, fail_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert panel_attempts == 3
    assert exit_code == uptime.EXIT_INCONCLUSIVE
    assert "summary=inconclusive" in output


@pytest.mark.parametrize("outage_kind", ["503", "timeout"])
def test_panel_mixed_outage_and_bot_block_gives_precedence_to_outage(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    outage_kind: str,
) -> None:
    _patch_no_sleep(monkeypatch)
    panel_attempts = 0

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        def fail_panel(req: urllib.request.Request) -> _FakeResponse:
            nonlocal panel_attempts
            panel_attempts += 1
            if panel_attempts == 2:
                if outage_kind == "503":
                    raise _http_error(
                        req.full_url,
                        503,
                        "Service Unavailable",
                        {"Server": "cloudflare", "CF-RAY": "a1b2c3d4e5f6a7b8-GRU"},
                    )
                raise urllib.error.URLError(TimeoutError("timed out"))
            raise _http_error(
                req.full_url,
                403,
                "Forbidden",
                {
                    "Server": "cloudflare",
                    "cf-mitigated": "challenge",
                    "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                },
            )

        return _healthy_api_or(request, fail_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert panel_attempts == 3
    assert exit_code == uptime.EXIT_OUTAGE == 1
    assert "summary=outage failed_checks=panel" in output


def test_panel_recovers_on_retry_returns_ok_and_stops_retrying(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    sleeps = _patch_no_sleep(monkeypatch)
    panel_attempts = 0

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        def flaky_panel(req: urllib.request.Request) -> _FakeResponse:
            nonlocal panel_attempts
            panel_attempts += 1
            if panel_attempts == 1:
                raise _http_error(
                    req.full_url,
                    403,
                    "Forbidden",
                    {
                        "Server": "cloudflare",
                        "cf-mitigated": "challenge",
                        "CF-RAY": "a1b2c3d4e5f6a7b8-GRU",
                    },
                )
            return _FakeResponse(
                status=200,
                body=_PANEL_HTML,
                headers={"Server": "cloudflare", "Content-Type": "text/html"},
            )

        return _healthy_api_or(request, flaky_panel)

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_OK == 0
    assert panel_attempts == 2
    assert sleeps == [uptime.RETRY_DELAY_SECONDS]
    assert "summary=ok" in output
    assert "::warning " not in output


def test_logs_use_closed_identifiers_without_urls_hosts_or_raw_headers(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _patch_no_sleep(monkeypatch)

    def fake_urlopen(request: urllib.request.Request, timeout: int = 5) -> _FakeResponse:
        if request.full_url.endswith("/health"):
            raise urllib.error.URLError(
                OSError("failed connecting to https://segredo.interno.local/path")
            )
        if request.full_url.endswith("/ready"):
            return _FakeResponse(
                status=200,
                body=b'{"status":"segredo-status-interno"}',
                headers={"Server": "https://proxy.interno.example/v1"},
            )
        raise _http_error(
            request.full_url,
            403,
            "Blocked https://interno.privado/admin\n::error::injetado",
            {
                "Server": "https://borda.interna.local/v2",
                "CF-RAY": "bad\r\n::error::ray",
                "Content-Type": "text/x-segredo-interno; charset=utf-8",
                "WWW-Authenticate": "CustomScheme realm=segredo-interno",
                "x-vercel-error": "CUSTOM_INTERNAL_HOST_LEAK",
            },
            body=b"CORPO-SECRETO-NAO-LOGAR",
        )

    monkeypatch.setattr(uptime._OPENER, "open", fake_urlopen)

    exit_code = uptime.main()
    output = capsys.readouterr().out

    assert exit_code == uptime.EXIT_OUTAGE == 1
    for forbidden in (
        "::error::",
        "\r",
        "https://",
        "interno.privado",
        "borda.interna.local",
        "proxy.interno.example",
        "segredo.interno.local",
        "segredo-status-interno",
        "segredo-interno",
        "text/x-segredo-interno",
        "CUSTOM_INTERNAL_HOST_LEAK",
        "CORPO-SECRETO-NAO-LOGAR",
        "app.igreja12.com.br",
        "api.igreja12.com.br",
    ):
        assert forbidden not in output


def test_panel_redirect_is_rejected_by_the_real_handler(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    calls = []

    class FakeHTTPS(urllib.request.HTTPSHandler):
        def https_open(self, request):
            calls.append(request.full_url)
            response = urllib.response.addinfourl(
                io.BytesIO(b""),
                _make_headers({"Location": "https://login.invalid/"}),
                request.full_url,
                302,
            )
            response.msg = "Found"
            return response

    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), FakeHTTPS(), uptime._RejectRedirects()
    )
    monkeypatch.setattr(uptime, "_OPENER", opener)

    panel = uptime.CHECKS[2]
    result = uptime.probe(panel)
    assert result.classification == "outage"
    assert result.reason == "unexpected_redirect"
    assert calls == [panel.url]
    assert "login.invalid" not in capsys.readouterr().out


@pytest.mark.parametrize(
    ("code", "headers", "classification", "reason"),
    [
        (503, [("cf-mitigated", "challenge")], "outage", "server_error"),
        (429, [("cf-mitigated", "challenge"), ("CF-Mitigated", "CHALLENGE")],
         "bot_blocked", "edge_mitigation"),
        (403, [("cf-mitigated", "challenge"), ("CF-Mitigated", "")],
         "inconclusive", "mitigation_header_conflict"),
        (200, [("cf-mitigated", "challenge"), ("x-nextjs-cache", "HIT")],
         "outage", "mitigation_header_conflict"),
    ],
)
def test_mitigation_precedence_and_duplicates(monkeypatch, code, headers, classification, reason):
    monkeypatch.setattr(
        uptime._OPENER, "open",
        lambda request, timeout: _FakeResponse(
            status=code, body=b"<html>Panel</html>", headers=headers
        ),
    )
    result = uptime.probe(uptime.CHECKS[2])
    assert result.classification == classification
    assert result.reason == reason


@pytest.mark.parametrize(
    ("body", "content_length", "classification", "reason"),
    [
        (_PANEL_HTML, str(len(_PANEL_HTML) + 10), "inconclusive", "panel_body_incomplete"),
        (_PANEL_HTML[:-len(_PANEL_END)], None, "inconclusive", "panel_body_incomplete"),
        (_PANEL_HEAD + _PANEL_LOADER + b" " * (
            uptime.PANEL_BODY_LIMIT - len(_PANEL_HTML)
        ) + _PANEL_END, None, "healthy", None),
        (_PANEL_HTML + b" " * uptime.PANEL_BODY_LIMIT
         + b"/cdn-cgi/challenge-platform/test", None, "inconclusive", "panel_body_incomplete"),
        (_PANEL_HEAD + b'<form class="login-card"></form>' + _PANEL_END, None, "healthy", None),
        (b"<html><!--" + _PANEL_HTML + b"--></html>", None,
         "inconclusive", "panel_identity_unverified"),
    ],
    ids=["short-read", "missing-end", "exact-limit", "past-limit", "login", "comment"],
)
def test_panel_checks_identity_only_on_complete_bounded_responses(
    monkeypatch, body, content_length, classification, reason
):
    headers = {"Content-Type": "text/html"}
    if content_length is not None:
        headers["Content-Length"] = content_length
    read_limits = []

    class CountingResponse(_FakeResponse):
        def read(self, limit):
            read_limits.append(limit)
            return super().read(limit)

    monkeypatch.setattr(
        uptime._OPENER, "open",
        lambda request, timeout: CountingResponse(body=body, headers=headers),
    )

    result = uptime.probe(uptime.CHECKS[2])
    assert result.classification == classification
    assert result.reason == reason
    assert read_limits == [256 * 1024 + 1]


@pytest.mark.parametrize(
    ("body", "healthy"),
    [
        (_PANEL_HEAD + b"<template>" + _PANEL_LOADER + b"</template>" + _PANEL_END, False),
        (_PANEL_HEAD + b'<template><form class="login-card"></form></template>' + _PANEL_END, False),
        (_PANEL_HEAD + b"<template><template></template>" + _PANEL_LOADER
         + b"</template>" + _PANEL_END, False),
        (_PANEL_HEAD + b"<template/>" + _PANEL_LOADER + b"</template>" + _PANEL_END, False),
        (_PANEL_HEAD.replace(b"<head>", b"<head><template>").replace(
            b"</head>", b"</template></head>"
        ) + _PANEL_LOADER + _PANEL_END, False),
        (_PANEL_HEAD + _PANEL_LOADER + b"<template></template>" + _PANEL_END, True),
        (_PANEL_HEAD + b"<template><template></template></template>"
         + _PANEL_LOADER + _PANEL_END, True),
        (_PANEL_HEAD + b'<template></template><form class="login-card"></form>'
         + _PANEL_END, True),
    ],
    ids=["inert-loader", "inert-login", "nested", "slash", "inert-metadata",
         "before-template", "loader-after-nesting", "login-after-template"],
)
def test_panel_identity_ignores_inert_templates(monkeypatch, body, healthy):
    monkeypatch.setattr(
        uptime._OPENER, "open",
        lambda request, timeout: _FakeResponse(body=body, headers={"Content-Type": "text/html"}),
    )
    result = uptime.probe(uptime.CHECKS[2])
    assert result.classification == ("healthy" if healthy else "inconclusive")
    assert result.reason == (None if healthy else "panel_identity_unverified")


def test_uptime_workflow_contract() -> None:
    content = WORKFLOW.read_text(encoding="utf-8")

    assert "runs-on: ubuntu-24.04" in content
    assert "contents: read" in content
    assert "python3 deploy/monitoring/external_uptime.py" in content
