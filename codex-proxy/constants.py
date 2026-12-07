"""上游常數（嚴格對齊 docs/codex-integration-plan-1205.md 第 6.1 節契約，禁止腦補）。"""

CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
AUTH_URL = "https://auth.openai.com/oauth/authorize"
TOKEN_URL = "https://auth.openai.com/oauth/token"
REDIRECT_URI = "http://localhost:1455/auth/callback"
OAUTH_SCOPE = "openid email profile offline_access"
REFRESH_SCOPE = "openid profile email"

USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
MODELS_URL = f"https://chatgpt.com/backend-api/codex/models?client_version=0.155.1"
RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses"
RESPONSES_HOST = "chatgpt.com"
RESPONSES_PATH = "/backend-api/codex/responses"

CODEX_VERSION = "0.155.1"
CODEX_USER_AGENT = "codex_cli_rs/0.155.1"
CODEX_ORIGINATOR = "codex_cli_rs"
DEFAULT_KEEPALIVE_MODEL = "gpt-6-luna"

# access token 到期前 5 分鐘內需要刷新（margin 由雲端 /refresh 端點一併檢查）
REFRESH_MARGIN_MS = 5 * 60 * 1000

# 逾時：上游轉發（SSE 可能長時間逐塊回來）、額度查詢、key-dove 面板、OAuth 等待
UPSTREAM_TIMEOUT_S = 300
USAGE_TIMEOUT_S = 25
HUB_TIMEOUT_S = 30
OAUTH_WAIT_S = 300

# 上報 key-dove 的 req/res payload 客戶端預截斷（雲端 sanitizeLogBody 上限 65536 字元）
LOG_BODY_MAX_CHARS = 60000

# refresh token 已無法使用的錯誤訊息特徵（refresh_token_reused 需特別處理）
INVALID_GRANT_PATTERN = (
    "refresh_token_reused|invalid_grant|refresh_token_expired|refresh_token_invalidated"
)
