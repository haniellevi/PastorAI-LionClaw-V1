"""Probe public uptime endpoints without logging response bodies or URLs."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal
from html.parser import HTMLParser
import http.client
import json
import re
import socket
import ssl
import time
import urllib.error
import urllib.request


USER_AGENT = (
    "Igreja12-Uptime/1.0 (+https://github.com/haniellevi/PastorAI-LionClaw-V1)"
)
SAFE_STATUSES = {"ok", "ready", "degraded"}
ATTEMPTS = 3
RETRY_DELAY_SECONDS = 10
PANEL_BODY_LIMIT = 256 * 1024

_APP_ORIGIN_HEADERS = (
    "x-nextjs-cache",
    "x-nextjs-prerender",
    "x-nextjs-stale-time",
    "x-backend-release",
    "x-powered-by",
)
EXIT_OK = 0
EXIT_OUTAGE = 1
EXIT_BOT_BLOCKED = 2
EXIT_INCONCLUSIVE = 3

Classification = Literal["healthy", "outage", "bot_blocked", "inconclusive"]
_MITIGATION = {
    "cf-mitigated": ("cloudflare", {"challenge"}),
    "x-vercel-mitigated": ("vercel", {"challenge"}),
    "x-amzn-waf-action": ("aws_waf", {"captcha", "challenge"}),
}
_CHALLENGE_MARKERS = (
    b"/cdn-cgi/challenge-platform/",
    b"<title>vercel security checkpoint</title>",
    b"<title>just a moment...</title>",
)


class _RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_RejectRedirects())


@dataclass(frozen=True)
class Check:
    name: str
    url: str
    expected_status: str | None
    role: str


@dataclass(frozen=True)
class ProbeResult:
    http_status: int
    classification: Classification
    responder: str = "unknown"
    reason: str | None = None
    auth_scheme: str | None = None


CHECKS = (
    Check("api-health", "https://api.igreja12.com.br/health", "ok", "api"),
    Check("api-ready", "https://api.igreja12.com.br/ready", "ready", "api"),
    Check("panel", "https://app.igreja12.com.br/", None, "panel"),
)


def _normalize_headers(headers: Mapping[str, str] | None) -> dict[str, set[str]]:
    normalized: dict[str, set[str]] = {}
    if headers is not None:
        for key, value in headers.items():
            normalized.setdefault(key.lower(), set()).add(value.strip().lower())
    return normalized


class _PanelIdentity(HTMLParser):
    """Recognize the root layout and unauthenticated entry from the frontend."""

    def __init__(self) -> None:
        super().__init__()
        self.application = False
        self.manifest = False
        self.icon = False
        self.entry = False
        self.template_depth = 0

    def handle_starttag(self, tag, attrs):
        if tag == "template":
            self.template_depth += 1
        if self.template_depth:
            return
        attributes = {name: value or "" for name, value in attrs}
        if tag == "meta" and attributes.get("name") == "application-name":
            self.application |= attributes.get("content") == "Igreja 12"
        if tag == "link":
            href = attributes.get("href")
            rel = attributes.get("rel", "").split()
            self.manifest |= "manifest" in rel and href == "/manifest.webmanifest"
            self.icon |= "icon" in rel and href == "/brand/diamante-silhueta-16.svg"
        classes = attributes.get("class", "").split()
        self.entry |= (
            tag == "div" and "full-loader" in classes and attributes.get("role") == "status"
        ) or (tag == "form" and "login-card" in classes)

    def handle_endtag(self, tag):
        if tag == "template" and self.template_depth:
            self.template_depth -= 1

    def handle_startendtag(self, tag, attrs):
        # In HTML the slash does not close a non-void template element.
        if tag == "template":
            self.handle_starttag(tag, attrs)
        else:
            super().handle_startendtag(tag, attrs)


def _diagnose(
    check: Check, code: int, headers: dict[str, set[str]], body: bytes, status: str | None
) -> ProbeResult:
    servers = {value.partition("/")[0] for value in headers.get("server", ())}
    edges = set()
    if "cloudflare" in servers or "cf-ray" in headers or "cf-mitigated" in headers:
        edges.add("cloudflare")
    if "vercel" in servers or any(
        name in headers for name in ("x-vercel-id", "x-vercel-error", "x-vercel-mitigated")
    ):
        edges.add("vercel")
    for header, edge in (
        ("x-amzn-waf-action", "aws_waf"), ("x-sucuri-id", "sucuri"), ("x-datadome", "datadome")
    ):
        if header in headers:
            edges.add(edge)

    edge = next(iter(edges)) if len(edges) == 1 else None
    auth = {value.split()[0] for value in headers.get("www-authenticate", ()) if value}
    auth_scheme = next(iter(auth)) if len(auth) == 1 and auth <= {"basic", "bearer", "digest"} else None
    origin = any(headers.get(name, set()) - {""} for name in _APP_ORIGIN_HEADERS)
    origin = origin or servers == {"nginx"}
    responder = f"{edge}_or_origin" if edge else "unknown"
    if origin or (check.role == "api" and code == 200 and status is not None):
        responder = f"origin_via_{edge}" if edge else "origin"
        if not edges and servers == {"nginx"}:
            responder = "nginx"

    if 500 <= code <= 599:
        if edge == "cloudflare" and 520 <= code <= 530:
            return ProbeResult(code, "outage", edge, "origin_unreachable")
        return ProbeResult(code, "outage", responder, "server_error")
    if code == 401 or (auth and code in {200, 403, 429}):
        return ProbeResult(code, "outage", responder, "auth_required", auth_scheme)
    if 300 <= code <= 399:
        return ProbeResult(code, "outage", responder, "unexpected_redirect")

    mitigations = [name for name in _MITIGATION if name in headers]
    if code == 200 and origin and mitigations:
        return ProbeResult(code, "outage", responder, "mitigation_header_conflict")
    if code in {200, 403, 429} and not origin and mitigations:
        if len(mitigations) == 1:
            name = mitigations[0]
            provider, allowed = _MITIGATION[name]
            values = headers[name]
            if edge == provider and len(values) == 1 and values <= allowed:
                classification = "outage" if check.role == "api" else "bot_blocked"
                return ProbeResult(code, classification, provider, "edge_mitigation")
        classification = "outage" if check.role == "api" else "inconclusive"
        return ProbeResult(code, classification, responder, "mitigation_header_conflict")

    content_types = {
        value.partition(";")[0].strip() for value in headers.get("content-type", ())
    }
    if (
        check.role == "panel" and code == 403 and not origin and edge == "cloudflare"
        and servers == {"cloudflare"} and content_types == {"text/plain"}
        and len(headers.get("cf-ray", ())) == 1
        and re.fullmatch(r"[a-f0-9]{16}-[a-z]{3}", next(iter(headers["cf-ray"])))
        and body.strip().lower() == b"error code: 1010"
    ):
        return ProbeResult(code, "bot_blocked", "cloudflare", "cloudflare_bic_1010")

    if code == 200:
        if check.role == "api":
            if status == check.expected_status:
                return ProbeResult(code, "healthy")
            return ProbeResult(code, "outage", responder, "unexpected_status")
        if any(marker in body.lower() for marker in _CHALLENGE_MARKERS):
            classification = "outage" if origin else "inconclusive"
            return ProbeResult(code, classification, responder, "edge_challenge_page")
        if not body.strip():
            return ProbeResult(code, "outage", responder, "empty_body")
        if content_types != {"text/html"}:
            return ProbeResult(code, "inconclusive", responder, "panel_content_type_unverified")
        lengths = headers.get("content-length")
        if len(body) > PANEL_BODY_LIMIT or (
            lengths is not None and {value.lstrip("0") for value in lengths} != {str(len(body))}
        ):
            return ProbeResult(code, "inconclusive", responder, "panel_body_incomplete")
        if not re.match(rb"\s*(?:<!doctype html\b|<html[\s>])", body, re.I):
            return ProbeResult(code, "outage", responder, "unexpected_panel_body")
        if not body.rstrip().lower().endswith(b"</html>"):
            return ProbeResult(code, "inconclusive", responder, "panel_body_incomplete")
        identity = _PanelIdentity()
        try:
            identity.feed(body.decode("utf-8"))
            identity.close()
        except (UnicodeDecodeError, ValueError, AssertionError):
            return ProbeResult(code, "inconclusive", responder, "panel_identity_unverified")
        if not (identity.application and identity.manifest and identity.icon and identity.entry):
            return ProbeResult(code, "inconclusive", responder, "panel_identity_unverified")
        return ProbeResult(code, "healthy")

    if code in {403, 429}:
        reason = "forbidden" if code == 403 else "rate_limited"
        if check.role == "panel" and edges and not origin:
            return ProbeResult(code, "inconclusive", responder, f"edge_or_origin_{reason}")
        return ProbeResult(code, "outage", responder, reason)
    return ProbeResult(code, "outage", responder, "not_found" if code == 404 else "http_error")


def _classify_network_error(error: BaseException) -> str:
    cause = error.reason if isinstance(error, urllib.error.URLError) else error
    if isinstance(cause, TimeoutError):
        return "timeout"
    if isinstance(cause, ssl.SSLError):
        return "tls_error"
    if isinstance(cause, socket.gaierror):
        return "dns_error"
    if isinstance(cause, OSError):
        return "connection_error"
    if isinstance(error, urllib.error.URLError):
        return "url_error"
    return "network_error"


def probe(check: Check) -> ProbeResult:
    request = urllib.request.Request(
        check.url, headers={"User-Agent": USER_AGENT}, method="GET"
    )
    body = b""
    status = None
    try:
        with _OPENER.open(request, timeout=5) as response:
            code = response.status
            headers = _normalize_headers(response.headers)
            limit = PANEL_BODY_LIMIT + 1 if check.role == "panel" and code == 200 else 16384
            body = response.read(limit)
    except urllib.error.HTTPError as error:
        code = error.code
        headers = _normalize_headers(error.headers)
        try:
            if code == 403:
                # A complete short body is required for the exact 1010 signature.
                body = error.read(16385)
                if len(body) >= 16385:
                    body = b""
        except (OSError, http.client.HTTPException) as read_error:
            result = ProbeResult(code, "outage", "network", _classify_network_error(read_error))
            _log(check, result, status)
            return result
        finally:
            error.close()
    except (OSError, http.client.HTTPException) as error:
        result = ProbeResult(0, "outage", "network", _classify_network_error(error))
        _log(check, result, status)
        return result

    if check.role == "api" and code == 200:
        try:
            payload = json.loads(body)
        except (UnicodeDecodeError, ValueError, RecursionError):
            payload = None
        value = payload.get("status") if isinstance(payload, dict) else None
        if isinstance(value, str) and value in SAFE_STATUSES:
            status = value

    result = _diagnose(check, code, headers, body, status)
    _log(check, result, status)
    return result


def _log(check: Check, result: ProbeResult, status: str | None) -> None:
    line = (
        f"check={check.name} http_status={result.http_status:03d} "
        f"status={status or 'none'} classification={result.classification}"
    )
    if result.reason:
        line += f" responder={result.responder} reason={result.reason}"
    if result.auth_scheme:
        line += f" auth_scheme={result.auth_scheme}"
    print(line)


def main() -> int:
    failed = []
    unverified = []
    panel_classification = "healthy"

    for check in CHECKS:
        classifications = set()
        for attempt in range(ATTEMPTS):
            result = probe(check)
            if result.classification == "healthy":
                break
            classifications.add(result.classification)
            if attempt < ATTEMPTS - 1:
                time.sleep(RETRY_DELAY_SECONDS)
        else:
            if "outage" in classifications:
                failed.append(check.name)
            else:
                unverified.append(check.name)
                panel_classification = (
                    "inconclusive" if "inconclusive" in classifications else "bot_blocked"
                )

    if failed:
        line = f"summary=outage failed_checks={','.join(failed)}"
        if unverified:
            line += f" unverified_checks={','.join(unverified)}"
        print(line)
        return EXIT_OUTAGE
    if unverified:
        print(f"summary={panel_classification} unverified_checks={','.join(unverified)}")
        if panel_classification == "bot_blocked":
            print("::warning title=Uptime externo::A borda desafiou o vigia. Painel não verificado.")
            return EXIT_BOT_BLOCKED
        return EXIT_INCONCLUSIVE

    print("summary=ok")
    return EXIT_OK


if __name__ == "__main__":
    raise SystemExit(main())
