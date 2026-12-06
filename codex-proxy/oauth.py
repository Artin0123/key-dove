"""本機 OAuth 一鍵登入：localhost:1455 PKCE 流程，全程免複製貼上。

流程（規劃書第 4.2 節第 5 點）：
  1. 產生 PKCE code_verifier / S256 code_challenge
  2. 臨時監聽 http://localhost:1455/auth/callback 並開瀏覽器到授權頁
  3. 自動接收 code → POST auth.openai.com/oauth/token 換 token
  4. POST /api/codex/accounts/oauth 上傳雲端（重登時自動恢復啟用狀態）
"""

import base64
import hashlib
import json
import secrets
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from constants import (
    AUTH_URL,
    CLIENT_ID,
    INVALID_GRANT_PATTERN,
    OAUTH_SCOPE,
    OAUTH_WAIT_S,
    REDIRECT_URI,
    TOKEN_URL,
)
import upstream

CALLBACK_PORT = 1455
CALLBACK_PATH = "/auth/callback"
_TOKEN_TIMEOUT_S = 30
_DONE_HTML = ("<html><body style=\"background:#0f172a;color:#e2e8f0;"
              "font-family:sans-serif;padding:24px\"><h3>\u767b\u5165\u5b8c\u6210</h3>"
              "<p>\u53ef\u5173\u95ed\u6b64\u9875\u9762\uff0c\u56de\u5230 codex-proxy \u7a97\u53e3\u3002"
              "</p></body></html>").encode("utf-8")


class OAuthError(Exception):
    pass


def build_authorize_url(code_challenge: str) -> str:
    params = {
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT_URI,
        "response_type": "code",
        "scope": OAUTH_SCOPE,
        "code_challenge": code_challenge,
        "code_challenge_method": "S256",
        "prompt": "login",
        "id_token_add_organizations": "true",
        "codex_cli_simplified_flow": "true",
    }
    return f"{AUTH_URL}?{urllib.parse.urlencode(params)}"


def make_pkce() -> tuple[str, str]:
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")
    challenge = base64.urlsafe_b64encode(
        hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    return verifier, challenge


class _CallbackServer(HTTPServer):
    """單次回呼：收到 code（或 error）後由 handle_request 迴圈結束。"""

    def __init__(self):
        super().__init__(("127.0.0.1", CALLBACK_PORT), _CallbackHandler)
        self.code: str | None = None
        self.error: str | None = None
        self.timeout = 1


class _CallbackHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        server = self.server
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path != CALLBACK_PATH:
            self.send_response(404)
            self.end_headers()
            return
        query = urllib.parse.parse_qs(parsed.query)
        code = (query.get("code") or [""])[0]
        error = (query.get("error") or [""])[0]
        if code:
            server.code = code
        elif error:
            server.error = error
        else:
            server.error = "callback missing code"
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(_DONE_HTML)))
            self.end_headers()
            self.wfile.write(_DONE_HTML)
        except OSError:
            pass

    def log_message(self, fmt, *args):
        pass


def wait_for_callback(timeout_s: float = OAUTH_WAIT_S) -> str:
    """阻塞等待瀏覽器回呼；超時或被拒絕拋 OAuthError。回傳 code。"""
    server = _CallbackServer()
    try:
        deadline = time.monotonic() + timeout_s
        while server.code is None and server.error is None:
            if time.monotonic() > deadline:
                raise OAuthError("等待浏览器登录逾时（未收到 callback）")
            server.handle_request()
        if server.error:
            raise OAuthError(f"OpenAI 拒绝授权：{server.error}")
        return server.code
    finally:
        server.server_close()


def exchange_code(code: str, code_verifier: str) -> dict:
    """以授權碼換 token（application/x-www-form-urlencoded POST 至 TOKEN_URL）。"""
    form = urllib.parse.urlencode({
        "client_id": CLIENT_ID,
        "grant_type": "authorization_code",
        "code": code,
        "code_verifier": code_verifier,
        "redirect_uri": REDIRECT_URI,
    }).encode()
    req = Request(TOKEN_URL, data=form, method="POST", headers={
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
    })
    try:
        with urlopen(req, timeout=_TOKEN_TIMEOUT_S) as res:
            body = res.read().decode("utf-8", "replace")
    except HTTPError as err:
        try:
            raw = err.read().decode("utf-8", "replace")
        finally:
            err.close()
        raise OAuthError(f"token 交换失败：HTTP {err.code} {raw[:200]}") from err
    except (URLError, OSError) as err:
        raise OAuthError(f"连接 auth.openai.com 失败：{err}") from err
    try:
        data = json.loads(body)
    except ValueError as err:
        raise OAuthError("token endpoint 回应不是 JSON") from err
    if not isinstance(data, dict) or not data.get("access_token"):
        raise OAuthError("token 回应缺少 access_token")
    if not data.get("refresh_token"):
        raise OAuthError("token 回应缺少 refresh_token（请确认授权页有勾选离线存取）")
    return data


def build_cpa_fields(tokens: dict) -> dict:
    """token 回應 → /api/codex/accounts/oauth 上傳欄位（CPA 單筆格式）。"""
    id_token = str(tokens.get("id_token") or "")
    access_token = str(tokens.get("access_token") or "")
    claims = upstream.codex_claims(id_token) or {}
    if not claims.get("account_id"):
        at_claims = upstream.codex_claims(access_token) or {}
        claims = {**at_claims, **{k: v for k, v in claims.items() if v}}
    if not claims.get("account_id"):
        raise OAuthError("OAuth 回应缺少 account_id（chatgpt_account_id）")
    expires_in = tokens.get("expires_in")
    expires_at = int(time.time() * 1000 + expires_in * 1000) if isinstance(expires_in, (int, float)) else 0
    return {
        "type": "codex",
        "access_token": access_token,
        "refresh_token": str(tokens.get("refresh_token") or ""),
        "id_token": id_token,
        "account_id": claims.get("account_id") or "",
        "email": claims.get("email") or "",
        "plan_type": claims.get("plan_type") or "",
        "expires_at": expires_at,
    }


def run_flow(hub_client) -> dict:
    """一鍵 OAuth：開瀏覽器 → 等 callback → 換 token → 上傳雲端。回傳上傳欄位。

    供 GUI 背景執行緒呼叫（內含阻塞等待）；port 1455 被占用時在綁定階段即報錯。
    """
    code_verifier, code_challenge = make_pkce()
    url = build_authorize_url(code_challenge)
    if not webbrowser.open(url):
        raise OAuthError("无法开启浏览器，请手动开启授权页：\n" + url)
    code = wait_for_callback()
    tokens = exchange_code(code, code_verifier)
    fields = build_cpa_fields(tokens)
    hub_client.post_oauth(fields)
    return fields
