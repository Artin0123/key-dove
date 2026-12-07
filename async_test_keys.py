import asyncio
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict

import aiohttp

# ================= 設定區 =================

# ─── 1. 本機測試 Fallback 設定 (僅在未設定 PAGES_URL 環境變數時生效) ───
# 當你在自己電腦上直接執行此指令碼時，會讀取以下檔案與固定一個 API 端點進行測試。
# 如果是透過 GitHub Actions 觸發 (設定了 PAGES_URL)，以下 6 行設定將「被完全忽略」，
# 程式會自動去遠端抓取你在 UI 上設定的所有供應商 (Providers) 並逐一進行測試。
INPUT_FILE_PATH = r"valid_keys\keys.txt"
MODELS_FILE_PATH = "models.txt"
OUTPUT_JSON_PATH = "async_test_results.json"
CHECKPOINT_PATH = "checkpoint.json"
API_BASE = "https://dashscope.aliyuncs.com/compatible-mode"
PROVIDER_TYPE = "openai"  # 支援: 'openai', 'google', 'anthropic'
EXTRA_BODY_JSON = ""  # 選填，JSON 字串，會合並覆蓋請求體，例：'{"temperature": 0.7}'
CUSTOM_HEADERS = []  # 選填，例：[{"key": "HTTP-Referer", "value": "https://example.com"}]
TEST_PATH = "/v1/chat/completions"  # openai/anthropic 必填，例："/v1/chat/completions" 或 "/v1/messages"

# ─── 2. 全域執行參數 (雲端與本機端皆會套用) ───
# 這些參數無論在本機執行還是雲端執行都會生效，用來控制程式的運作效能與測試基準。
MAX_CONCURRENCY = 2
TOTAL_TIMEOUT = 20.0
PROMPT = "What is 17 multiplied by 19? Think step by step."
# 產生上限（token）。調大會讓話多的模型一直產生到 TOTAL_TIMEOUT 為止，
# 反而把本來會被截斷收尾的模型判成逾時。
MAX_OUTPUT_TOKENS = 512
# 樣本字元上限（content 與 thinking 各自計算）。這是給「吃不到 token 上限」的
# 情況用的安全網：代理商忽略不認得的參數、或推理 token 不計入上限時，
# 上面那個 512 形同虛設，只剩這裡擋得住。超長就掐頭留尾。
SAMPLE_MAX_LEN = 2048
# 供應商只有一支 Key 時，同一個 (Key, Model) 會連跑兩輪；兩輪之間的間隔秒數，
# 用來避免連續打同一支 Key 被判成限流。
SINGLE_KEY_RERUN_DELAY = 2.0

# ─── 3. 雲端整合 (由 GitHub Actions 通過環境變數注入，本機開發請留空) ───
PAGES_URL = os.environ.get("PAGES_URL", "").strip().rstrip("/")
ADMIN_TOKEN = os.environ.get("ADMIN_PASSWORD", "").strip()

# ==========================================


def _pages_request(method: str, path: str, body=None):
    """輕量同步 HTTP 助手，僅用於指令碼首尾的 Pages API 呼叫。"""
    url = f"{PAGES_URL}{path}"
    data = json.dumps(body).encode() if body is not None else None
    headers = {
        "Authorization": f"Bearer {ADMIN_TOKEN}",
        "Content-Type": "application/json",
        "User-Agent": "claude-code/2.1.152",
    }
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode()[:300]
        finally:
            e.close()
        raise RuntimeError(
            f"Pages API {method} {path} -> HTTP {e.code}: {detail}"
        ) from e


ERROR_BODY_MAX_LEN = 512
REASON_MAX_LEN = 200


def parse_error_body(body):
    """解析供應商回傳的錯誤 response body，只提取 message 或兜底 raw。

    覆蓋 OpenAI / Gemini / Anthropic / 各類代理商格式；非 JSON（如 HTML 錯誤頁）
    或無 message 時 fallback 存原始文字，確保永遠能顯示供應商的真實說法。
    """
    if not body:
        return {}
    try:
        data = json.loads(body)
    except (json.JSONDecodeError, ValueError, TypeError):
        return {"raw": body[:ERROR_BODY_MAX_LEN]}

    if not isinstance(data, dict):
        return {"raw": body[:ERROR_BODY_MAX_LEN]}

    # OpenAI/Anthropic 包在 error 裡，其他供應商可能直接攤在頂層
    error_obj = data.get("error")
    if not isinstance(error_obj, dict):
        error_obj = data
    for key in ("message", "msg"):
        val = error_obj.get(key)
        if val is not None and not isinstance(val, (dict, list)) and str(val).strip():
            # 逐欄截斷：body 本身不設限，但單一欄位不讓它無限膨脹 KV
            return {"message": str(val)[:ERROR_BODY_MAX_LEN]}

    return {"raw": body[:ERROR_BODY_MAX_LEN]}


# 訊息裡會逐次請求變動的片段：ASCII 括號附註（如 (request_id: uuid)）與 ASCII 數字。
# 明確使用 [0-9]+ 而非 \d，避免把全形數字一併正則化；此函式為寫入期分組的唯一規則來源。
_PARENS_RE = re.compile(r"\([^()]*\)")
_DIGITS_RE = re.compile(r"[0-9]+")


def normalize_message(msg):
    """忽略括號附註與數字，用來判斷兩筆錯誤是不是「同一種原因」。

    供應商常在括號內附帶 request_id / trace_id（例："Insufficient Balance (request_id: ...)"），
    去掉括號片段並把數字換為 <n> 後即可自然歸為同一組；若整條訊息全在括號內則保留原文，
    避免不同原因同時變空而誤合併。
    """
    s = str(msg or "").lower()
    stripped = s
    while True:
        nxt = _PARENS_RE.sub(" ", stripped)
        if nxt == stripped:
            break
        stripped = nxt
    if stripped.strip():
        s = stripped
    s = _DIGITS_RE.sub("<n>", s)
    return " ".join(s.split())[:REASON_MAX_LEN]


CLIP_MARK = "…（已省略"


def clip_sample(text):
    """樣本超長時掐頭留尾，各留一半。

    推理模型常常想很久、結論落在最後一句，只取前段會把「= 323」切掉，
    看起來像沒答完。注意：answer_verified 必須在截斷前用完整文字判定。

    可重複套用：截過的字串帶標記，會原樣回傳，不會疊上第二層省略。
    """
    s = text or ""
    if len(s) <= SAMPLE_MAX_LEN or CLIP_MARK in s:
        return s
    head = SAMPLE_MAX_LEN // 2
    tail = SAMPLE_MAX_LEN - head
    return f"{s[:head]}\n{CLIP_MARK} {len(s) - SAMPLE_MAX_LEN} 字）…\n{s[-tail:]}"


def pick_error_message(detail):
    """從 parse_error_body 的結果取一句可讀訊息；取不到回 None。"""
    if not detail:
        return None
    for key in ("message", "msg", "raw"):
        val = detail.get(key)
        if val and str(val).strip():
            # 壓平換行/多空白，避免分組標題破版
            return " ".join(str(val).split())[:REASON_MAX_LEN]
    return None


def extract_think_xml(text):
    think = ""
    # Complete tag: <think>...</think>
    m = re.search(r"<think>(.*?)</think>", text, flags=re.DOTALL)
    if m:
        think = m.group(1).strip()
        text = re.sub(r"<think>.*?</think>\n?", "", text, flags=re.DOTALL).strip()
    else:
        # Truncated: <think> opened but token limit hit before </think>
        m = re.search(r"<think>(.*)", text, flags=re.DOTALL)
        if m:
            think = m.group(1).strip()
            text = re.sub(r"<think>.*", "", text, flags=re.DOTALL).strip()
    return text, think


def get_full_endpoint(api_base, provider_type, model, test_path=""):
    base = api_base.rstrip("/")
    if provider_type == "google":
        return f"{base}/v1beta/models/{model}:generateContent"
    custom = (test_path or "").strip()
    if not custom:
        raise ValueError(f"provider {provider_type} | {base} 缺少 test_path")
    if not custom.startswith("/"):
        custom = f"/{custom}"
    return f"{base}{custom.replace('{model}', model)}"


def build_payload(provider_type, model, extra_body=None):
    if provider_type == "openai":
        payload = {
            "model": model,
            "messages": [{"role": "user", "content": PROMPT}],
            "max_tokens": MAX_OUTPUT_TOKENS,
            "stream": False,
        }
    elif provider_type == "google":
        payload = {
            "contents": [{"role": "user", "parts": [{"text": PROMPT}]}],
            "generationConfig": {"maxOutputTokens": MAX_OUTPUT_TOKENS},
        }
    elif provider_type == "anthropic":
        payload = {
            "model": model,
            "messages": [{"role": "user", "content": PROMPT}],
            "max_tokens": MAX_OUTPUT_TOKENS,
            "stream": False,
        }
    else:
        payload = {}
    if extra_body:
        payload.update(extra_body)
    return payload


# RFC 7230 token. Must match HEADER_NAME_RE in app.js. Invalid names make
# aiohttp raise and fail the whole request, so they are dropped here.
_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")


def sanitize_custom_headers(raw, origin=""):
    """Return [(name, value), ...] ready to merge. Skip empty / illegal names."""
    prefix = f"{origin} " if origin else ""
    if raw is None:
        return []
    if not isinstance(raw, list):
        print(f"[警告] {prefix}custom_headers 不是列表，已忽略")
        return []
    out = []
    for item in raw:
        if not isinstance(item, dict):
            print(f"[警告] {prefix}忽略無法解析的請求標頭條目")
            continue
        key = str(item.get("key") or "").strip()
        if not key:
            continue
        if not _HEADER_NAME_RE.match(key):
            print(f"[警告] {prefix}忽略非法請求標頭名稱: {key!r}")
            continue
        value = item.get("value")
        if value is None:
            value = ""
        else:
            value = str(value).replace("\r", "").replace("\n", "")
        out.append((key, value))
    return out


def _unwrap_response_data(data, expected_key):
    """Unwrap gateway envelope responses like {"data": {"choices": [...]}}."""
    if not isinstance(data, dict):
        return {}
    if expected_key in data:
        return data
    inner = data.get("data")
    if isinstance(inner, dict) and expected_key in inner:
        return inner
    return data


def _extract_openai_text(val):
    """Extract plain text from either a string or an OpenAI content-part list."""
    if isinstance(val, str):
        return val
    if isinstance(val, list):
        parts = []
        for item in val:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                text = item.get("text")
                if not isinstance(text, str):
                    text = item.get("content")
                if isinstance(text, str):
                    parts.append(text)
        return "".join(parts)
    return ""


async def test_single_request(
    session,
    key,
    model,
    provider_type,
    api_base,
    extra_body=None,
    custom_headers=None,
    test_path="",
):
    headers = {"Content-Type": "application/json", "User-Agent": "claude-code/2.1.152"}
    if provider_type == "google":
        headers["x-goog-api-key"] = key
    elif provider_type == "anthropic":
        headers["x-api-key"] = key
        headers["anthropic-version"] = "2023-06-01"
    else:
        headers["Authorization"] = f"Bearer {key}"
    # After protocol headers so the user can override Authorization / User-Agent.
    for h_name, h_value in custom_headers or []:
        headers[h_name] = h_value

    payload = build_payload(provider_type, model, extra_body)
    timeout = aiohttp.ClientTimeout(total=TOTAL_TIMEOUT)

    start_t = time.perf_counter()
    has_content = False
    has_thinking = False
    sample_content = ""
    sample_thinking = ""

    endpoint = get_full_endpoint(api_base, provider_type, model, test_path=test_path)

    try:
        async with session.post(
            endpoint, json=payload, headers=headers, timeout=timeout
        ) as resp:
            status = resp.status
            body = await resp.text()
            if not (200 <= status < 300):
                return False, status, body, None, False, False, "", ""

            try:
                data = json.loads(body)
                if provider_type == "openai":
                    payload_data = _unwrap_response_data(data, "choices")
                    choices = payload_data.get("choices")
                    first_choice = (
                        choices[0]
                        if isinstance(choices, list)
                        and choices
                        and isinstance(choices[0], dict)
                        else {}
                    )
                    msg = (
                        first_choice.get("message")
                        if isinstance(first_choice.get("message"), dict)
                        else {}
                    )
                    sample_content = _extract_openai_text(msg.get("content")).strip()
                    reasoning = (
                        _extract_openai_text(msg.get("reasoning_content"))
                        or _extract_openai_text(msg.get("reasoning"))
                        or _extract_openai_text(msg.get("thinking"))
                    )
                    sample_content, xml_think = extract_think_xml(sample_content)
                    sample_thinking = (reasoning or xml_think).strip()
                    has_thinking = bool(sample_thinking)
                    has_content = bool(sample_content)
                elif provider_type == "google":
                    payload_data = _unwrap_response_data(data, "candidates")
                    candidates = payload_data.get("candidates")
                    for c in candidates if isinstance(candidates, list) else []:
                        if not isinstance(c, dict):
                            continue
                        content_obj = (
                            c.get("content")
                            if isinstance(c.get("content"), dict)
                            else {}
                        )
                        parts = content_obj.get("parts")
                        for p in parts if isinstance(parts, list) else []:
                            if not isinstance(p, dict):
                                continue
                            text = p.get("text") or ""
                            # `thought: true` 才代表此 part 是思考文字；
                            # `thoughtSignature` 只是「有思考過」的憑證，text 仍是正文
                            is_thought = bool(p.get("thought"))
                            if p.get("thoughtSignature"):
                                has_thinking = True
                            if is_thought:
                                sample_thinking += text
                                has_thinking = True
                            elif text:
                                sample_content += text
                                has_content = True
                    sample_content = sample_content.strip()
                    sample_thinking = sample_thinking.strip()
                elif provider_type == "anthropic":
                    # Non-stream: {"content": [{"type": "text", "text": "..."}, ...]}
                    payload_data = _unwrap_response_data(data, "content")
                    blocks = payload_data.get("content")
                    for block in blocks if isinstance(blocks, list) else []:
                        if not isinstance(block, dict):
                            continue
                        if block.get("type") == "text":
                            sample_content += block.get("text") or ""
                            has_content = True
                        elif block.get("type") == "thinking":
                            sample_thinking += block.get("thinking") or ""
                            has_thinking = True
                    sample_content = sample_content.strip()
                    sample_thinking = sample_thinking.strip()
            except Exception:
                pass

            total_t = time.perf_counter() - start_t
            # 2xx 且取得正文或思考（含截斷）才視為成功
            success = has_content or has_thinking
            return (
                success,
                status,
                "" if success else body,
                total_t,
                has_thinking,
                has_content,
                sample_content,
                sample_thinking,
            )

    except asyncio.TimeoutError:
        return False, 499, "Timeout", None, False, False, "", ""
    except Exception as e:
        return False, 500, str(e), None, False, False, "", ""


async def benchmark_model(
    session,
    key,
    model,
    provider_type,
    api_base,
    dead_keys=None,
    extra_body=None,
    custom_headers=None,
    test_path="",
):
    # 在發起請求前，再次檢查目前 Key 是否已斷狀態
    # 應對併發情況：可能有 worker 已處理斷點，此協程才剛被排程執行
    if dead_keys is not None and key in dead_keys:
        return False, -1, "Key already dead (skipped)", None, False, False, "", ""

    (
        success,
        status,
        err,
        total_t,
        has_thinking,
        has_content,
        sample_content,
        sample_thinking,
    ) = await test_single_request(
        session,
        key,
        model,
        provider_type=provider_type,
        api_base=api_base,
        extra_body=extra_body,
        custom_headers=custom_headers,
        test_path=test_path,
    )

    if success:
        return (
            True,
            status,
            "",
            round(total_t or 0, 3),
            has_thinking,
            has_content,
            sample_content,
            sample_thinking,
        )
    return False, status, err, None, False, False, "", ""


async def run_provider(
    api_base,
    provider_type,
    keys,
    models,
    extra_body=None,
    max_concurrency=None,
    custom_headers=None,
    test_path="",
):
    concurrency = max_concurrency if max_concurrency is not None else MAX_CONCURRENCY
    global_start_time = time.perf_counter()
    print(f"\n{'=' * 50}")
    print(f"▶ 開始測試供應商: {provider_type} | {api_base}")
    print(f"▶ 載入 {len(keys)} 個 Key，{len(models)} 個模型，併發: {concurrency}")
    print(f"{'=' * 50}\n")

    # 只有一支 Key 時沒有交叉驗證的餘地（沒有別的 Key 能證明模型健康），
    # 所以同一個 (Key, Model) 連跑兩輪，用第二輪的樣本區分「模型真的不通」與「單次抖動」。
    runs_per_pair = 2 if len(keys) == 1 else 1
    if runs_per_pair > 1:
        print(
            f"▶ 僅有 1 支 Key，每個模型將連跑 {runs_per_pair} 輪"
            f"（每輪之間間隔 {SINGLE_KEY_RERUN_DELAY} 秒）\n"
        )

    dead_keys = set()
    model_timeout_stats = defaultdict(int)  # 各模型逾時/限流次數
    model_test_counts = defaultdict(int)  # 各模型實際發出請求次數（用於計算逾時率）

    # Load Checkpoint (only exists if a previous local run was interrupted with Ctrl+C)
    results = {}
    completed_pairs = set()
    if os.path.exists(CHECKPOINT_PATH):
        try:
            with open(CHECKPOINT_PATH, "r", encoding="utf-8") as f:
                ckpt = json.load(f)
                if ckpt.get("api_base") == api_base and ckpt.get("provider_type") == provider_type:
                    results = ckpt.get("results", {})
                    success_counts = defaultdict(int)
                    for k, v in results.items():
                        for item in v:
                            if item.get("success"):
                                success_counts[f"{k}::{item['model']}"] += 1
                            elif item.get("status") == 401:
                                dead_keys.add(k)
                    completed_pairs = {
                        pair for pair, n in success_counts.items() if n >= runs_per_pair
                    }
                    for k in results:
                        results[k] = [
                            item
                            for item in results[k]
                            if (
                                item.get("success")
                                and f"{k}::{item['model']}" in completed_pairs
                            )
                            or (k in dead_keys and item.get("status") == 401)
                        ]
                    print(
                        f"已恢復本機中斷進度: {len(completed_pairs)} 個成功測試項，{len(dead_keys)} 個 401 死 Key"
                    )
        except Exception:
            pass

    task_queue = asyncio.Queue()
    for key in keys:
        for model in models:
            if f"{key}::{model}" not in completed_pairs:
                task_queue.put_nowait((key, model))

    total_in_queue = task_queue.qsize()
    processed_count = 0

    async def worker(session):
        nonlocal processed_count
        while True:
            try:
                key, model = task_queue.get_nowait()
            except asyncio.QueueEmpty:
                break

            processed_count += 1
            masked = f"{key[:6]}...{key[-4:]}" if len(key) > 10 else "***"

            if key in dead_keys:
                task_queue.task_done()
                continue

            for run_idx in range(1, runs_per_pair + 1):
                if run_idx > 1:
                    if key in dead_keys:
                        break
                    await asyncio.sleep(SINGLE_KEY_RERUN_DELAY)

                round_note = f" (第 {run_idx}/{runs_per_pair} 輪)" if runs_per_pair > 1 else ""
                print(
                    f"[{processed_count}/{total_in_queue}] 測試 {masked} -> {model}{round_note}",
                    flush=True,
                )

                (
                    success,
                    status,
                    err,
                    total,
                    has_thinking,
                    has_content,
                    sample_content,
                    sample_thinking,
                ) = await benchmark_model(
                    session,
                    key,
                    model,
                    provider_type=provider_type,
                    api_base=api_base,
                    dead_keys=dead_keys,
                    extra_body=extra_body,
                    custom_headers=custom_headers,
                    test_path=test_path,
                )

                # 熔斷二次攔截：benchmark_model 入口檢測到已死 Key，直接跳過，不寫 results
                if status == -1:
                    break

                if key not in results:
                    results[key] = []

                record = {
                    "model": model,
                    "success": success,
                    "status": status,
                    "error": err[:100],
                    # 在這裡解析而非事後解析截斷字串：大於 512 字元的 JSON body 一旦被切斷
                    # 就不再是合法 JSON，只能退回 raw，反而拿不到供應商的 message
                    "error_detail": parse_error_body(err) if err else None,
                    "avg_total": total,
                    "has_thinking": has_thinking,
                    "has_content": has_content,
                    # 先用完整文字判定答案，再截斷樣本：順序反過來會把長回應誤判成沒答對
                    "answer_verified": "323" in (sample_content + sample_thinking),
                    "sample_content": clip_sample(sample_content),
                    "sample_thinking": clip_sample(sample_thinking),
                }
                results[key].append(record)

                # Circuit Breaker：僅在明確收到 401 時熔斷跳過該 Key 其餘模型
                if status == 401:
                    print(f"[熔斷] {masked} 觸發 HTTP 401，判定為死 Key。")
                    dead_keys.add(key)

                model_test_counts[model] += 1
                if status in (429, 499):
                    model_timeout_stats[model] += 1

            task_queue.task_done()

    # Run Event Loop (Ctrl+C interrupts cleanly and saves checkpoint.json once)
    async with aiohttp.ClientSession() as session:
        workers = [asyncio.create_task(worker(session)) for _ in range(concurrency)]
        try:
            await asyncio.gather(*workers)
        except (asyncio.CancelledError, KeyboardInterrupt):
            for w in workers:
                w.cancel()
            await asyncio.gather(*workers, return_exceptions=True)
            ckpt_data = {
                "provider_type": provider_type,
                "api_base": api_base,
                "total_tasks": total_in_queue,
                "completed_tasks": processed_count,
                "dead_keys": list(dead_keys),
                "results": results,
            }
            with open(CHECKPOINT_PATH, "w", encoding="utf-8") as f:
                json.dump(ckpt_data, f, ensure_ascii=False)
            raise

    print("\n--- 併發測試結束，開始交叉驗證(Cross-Key Validation) ---")

    # Post Processing
    proven_working_models = set()
    model_perf = defaultdict(
        lambda: {
            "total": [],
            "thinking_count": 0,  # 有思考的成功請求數
            "answer_verified": False,  # 任意一次成功回應中含有 323
            "sample": None,  # 第一次成功時的樣本（只存一次）
        }
    )
    valid_keys = []

    for k, records in results.items():
        for r in records:
            m = r["model"]
            if r["success"]:
                proven_working_models.add(m)
                if r["avg_total"] is not None:
                    model_perf[m]["total"].append(r["avg_total"])
                if r.get("has_thinking"):
                    model_perf[m]["thinking_count"] += 1
                if r.get("answer_verified"):
                    model_perf[m]["answer_verified"] = True
                if model_perf[m]["sample"] is None:
                    model_perf[m]["sample"] = {
                        "has_thinking": bool(r.get("has_thinking")),
                        "thinking": clip_sample(r.get("sample_thinking", "")),
                        "content": clip_sample(r.get("sample_content", "")),
                    }

    invalid_groups_map = {}
    invalid_groups = []

    for k, records in results.items():
        key_all_failed = True
        hard_failure_reason = None
        hard_failure_status = None
        first_error_status = None
        first_error_detail = None

        for r in records:
            if r["success"]:
                key_all_failed = False
            else:
                status = r["status"]
                if first_error_status is None:
                    first_error_status = status
                    first_error_detail = r.get("error_detail")
                    if first_error_detail is None:
                        first_error_detail = parse_error_body(
                            r.get("error_body") or r.get("error") or ""
                        )
                if status == 401:
                    hard_failure_reason = "空回應"
                    hard_failure_status = status

        if key_all_failed:
            detail = first_error_detail if first_error_detail else None
            message = pick_error_message(detail)
            error_code = first_error_status

            if message:
                own_reason = message
            elif hard_failure_reason:
                own_reason = hard_failure_reason
                error_code = hard_failure_status
            elif any(r["model"] in proven_working_models for r in records):
                own_reason = "全盤軟失效"
            else:
                own_reason = "全部模型無回應"

            dedup_key = (error_code, normalize_message(own_reason))
            group = invalid_groups_map.get(dedup_key)
            if group is None:
                group = {
                    "error_code": error_code,
                    "error_reason": own_reason,
                    "error_detail": detail,
                    "api_keys": [k],
                }
                invalid_groups_map[dedup_key] = group
                invalid_groups.append(group)
            else:
                group["api_keys"].append(k)
                if not group["error_detail"] and detail:
                    group["error_detail"] = detail
        else:
            valid_keys.append(k)

    # 模型維度彙總：proven 模型 + 有逾時紀錄的模型都納入
    all_perf_models = proven_working_models | set(model_timeout_stats.keys())
    model_stats = {}
    for m in sorted(all_perf_models):
        perf = model_perf[m]
        total_list = perf["total"]
        sample_count = len(total_list)
        thinking_count = perf["thinking_count"]
        timeouts = model_timeout_stats[m]
        total_tested = model_test_counts[m]
        model_stats[m] = {
            "sample_count": sample_count,
            "content_ever_seen": sample_count > 0,
            "has_thinking_ratio": round(thinking_count / sample_count, 3)
            if sample_count
            else None,
            "avg_total": round(sum(total_list) / len(total_list), 3)
            if total_list
            else None,
            "timeout_count": timeouts,
            "total_tested": total_tested,
            "timeout_rate": round(timeouts / total_tested, 3) if total_tested else None,
            "answer_verified": perf["answer_verified"],
            "sample": perf["sample"],
        }

    # 無效模型 = 全部模型 - proven
    failed_models = sorted(set(models) - proven_working_models)

    final_report = {
        "provider_type": provider_type,
        "api_base": api_base,
        "valid_keys": sorted(valid_keys),
        "invalid_groups": invalid_groups,
        "proven_working_models": sorted(proven_working_models),
        "failed_models": failed_models,
        "model_performance": model_stats,
    }

    with open(OUTPUT_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(final_report, f, indent=4, ensure_ascii=False)

    global_end_time = time.perf_counter()
    total_elapsed_seconds = round(global_end_time - global_start_time, 2)
    print(
        f"\n處理完成！耗時 {total_elapsed_seconds} 秒。最終報表已儲存至: {OUTPUT_JSON_PATH}"
    )

    # 上傳到 Pages（GHA 模式）
    if PAGES_URL and ADMIN_TOKEN:
        print(f"[Pages] 上傳結果到 {PAGES_URL}/api/results ...")
        try:
            _pages_request("POST", "/api/results", final_report)
            print("[Pages] 上傳成功。")
        except Exception as e:
            print(f"[Pages] 上傳失敗（本機檔案仍保留）: {e}")

    # 清理: 僅當本機斷點檔屬於目前供應商（或無法解析）時才自動刪除，
    # 避免多供應商重跑時前面的供應商誤刪後面尚待續跑的斷點檔。
    if os.path.exists(CHECKPOINT_PATH):
        should_remove = True
        try:
            with open(CHECKPOINT_PATH, "r", encoding="utf-8") as f:
                ckpt_meta = json.load(f)
            if (
                isinstance(ckpt_meta, dict)
                and ckpt_meta.get("api_base")
                and (
                    ckpt_meta.get("api_base") != api_base
                    or ckpt_meta.get("provider_type") != provider_type
                )
            ):
                should_remove = False
        except Exception:
            should_remove = True
        if should_remove:
            try:
                os.remove(CHECKPOINT_PATH)
                print(f"已自動清理臨時存檔檔: {CHECKPOINT_PATH}")
            except Exception as e:
                print(f"[警告] 無法刪除臨時存檔檔: {e}")


async def main():
    providers_to_run = []

    if PAGES_URL and ADMIN_TOKEN:
        print(f"[Pages] 從 {PAGES_URL}/api/settings 讀取設定...")
        try:
            resp = _pages_request("GET", "/api/settings")
            settings = resp.get("settings") or {}
            providers = settings.get("providers", [])
            if not providers:
                return print("[錯誤] 遠端設定中沒有任何供應商 (Providers)。")

            for p in providers:
                # 嚴格檢查 enabled 欄位
                if not p.get("enabled", True):
                    print(
                        f"\n[跳過] 供應商 {p['provider_type']} | {p['api_base']} (已設定為停用)"
                    )
                    continue

                ab = p["api_base"].strip().rstrip("/")
                pt = p["provider_type"]
                rk = p["keys"]
                rm = p["models"]
                k_list = [line.strip() for line in rk.splitlines() if line.strip()]
                m_list = [m.strip() for m in re.split(r"[,\r\n]+", rm) if m.strip()]

                if not k_list or not m_list:
                    print(f"\n[跳過] 供應商 {pt} | {ab} (缺少 Key 或 Model)")
                    continue

                eb_raw = p.get("extra_body", "").strip()
                extra_body = {}
                if eb_raw:
                    try:
                        extra_body = json.loads(eb_raw)
                    except json.JSONDecodeError:
                        print(
                            f"[警告] 供應商 {pt} | {ab} 的 extra_body 不是有效 JSON，已忽略"
                        )
                mc = p.get("max_concurrency")
                if mc is not None:
                    try:
                        mc = int(mc)
                        if mc < 1:
                            mc = None
                    except (TypeError, ValueError):
                        mc = None
                custom_headers = sanitize_custom_headers(
                    p.get("custom_headers"), origin=f"供應商 {pt} | {ab}"
                )
                tp = (p.get("test_path") or "").strip()
                if pt != "google" and not tp:
                    print(f"\n[跳過] 供應商 {pt} | {ab} (缺少 test_path)")
                    continue
                providers_to_run.append(
                    (ab, pt, k_list, m_list, extra_body, mc, custom_headers, tp)
                )

        except Exception as e:
            return print(f"[錯誤] 無法從 Pages 讀取設定: {e}")
    else:
        # 本機檔案 fallback
        if not os.path.exists(INPUT_FILE_PATH) or not os.path.exists(MODELS_FILE_PATH):
            return print(f"[錯誤] 本機 fallback 找不到 keys.txt 或 models.txt")
        with open(INPUT_FILE_PATH, "r", encoding="utf-8") as f:
            keys = [line.strip() for line in f if line.strip()]
        with open(MODELS_FILE_PATH, "r", encoding="utf-8") as f:
            models = [m.strip() for m in re.split(r"[,\r\n]+", f.read()) if m.strip()]

        if not keys or not models:
            return print("[錯誤] 本機 fallback 缺少 Key 或 Model。")

        local_extra = {}
        if EXTRA_BODY_JSON.strip():
            try:
                local_extra = json.loads(EXTRA_BODY_JSON)
            except json.JSONDecodeError:
                return print("[錯誤] EXTRA_BODY_JSON 不是有效的 JSON，請檢查設定")
        providers_to_run.append(
            (
                API_BASE,
                PROVIDER_TYPE,
                keys,
                models,
                local_extra,
                None,
                sanitize_custom_headers(CUSTOM_HEADERS),
                TEST_PATH.strip(),
            )
        )

    if not providers_to_run:
        return print("\n[結束] 沒有需要執行的供應商。")

    print(f"\n總共將執行 {len(providers_to_run)} 個供應商測試。")

    if PAGES_URL and ADMIN_TOKEN:
        try:
            _pages_request("POST", "/api/run-status")
            print("[Pages] 已標記全域執行狀態: 執行中")
        except Exception as e:
            print(f"[Pages] 標記執行狀態失敗（不中斷測試）: {e}")

    try:
        for ab, pt, k_list, m_list, extra_body, mc, custom_headers, tp in providers_to_run:
            await run_provider(
                ab,
                pt,
                k_list,
                m_list,
                extra_body,
                max_concurrency=mc,
                custom_headers=custom_headers,
                test_path=tp,
            )

        print(f"\n{'=' * 50}\n全部供應商測試執行完畢！\n{'=' * 50}")
    finally:
        if PAGES_URL and ADMIN_TOKEN:
            try:
                _pages_request("DELETE", "/api/run-status")
                print("[Pages] 已清除全域執行狀態")
            except Exception as e:
                print(
                    f"[Pages] 清除執行狀態失敗（將由 GHA if: always() 與 90 分鐘過期兜底）: {e}"
                )


if __name__ == "__main__":
    if sys.platform == "win32":
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n手動中斷，目前進度已儲存在 checkpoint.json 中。")
