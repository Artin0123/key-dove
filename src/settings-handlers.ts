import { json, deepEqual, parseJsonObject } from "./utils";
import { store, storageBackendName, ensureSchemaFor } from "./storage";
import { requireAuth, timingSafeEqual } from "./auth";
import {
  SETTINGS_KEY,
  PROXY_TEST_MODELS_KEY,
  DEFAULT_CODEX_TEST_MODEL,
  DEFAULT_SETTINGS,
  PROXY_INT_LIMITS,
  isHttpUrl,
  parseIntSetting,
  withSettingsDefaults,
  settingsVersion,
  normalizeProviderForStorage,
  providerFpEntries,
  validateProviderTypes,
  validateProviderApiBases,
  validateProviderAliases,
  validateProviderTestPaths,
  validateProviderKeys,
  validateProviderModels,
  validateProviderDuplicates,
  validateProviderExtraBody,
  validateProviderHeaders,
  validateProviderMaxConcurrency,
  normalizeProxyTestModels,
} from "./settings";
import { buildKeyStateSyncStmts, nowMs, invalidateSnapshot } from "./proxy-state";

export async function handleGetSettings(request: Request, env: any): Promise<Response> {
  if (!(await requireAuth(request, env)))
    return json({ error: "Unauthorized" }, 401);
  const kv = store(env);
  const raw = await kv.get(SETTINGS_KEY);
  const settings = withSettingsDefaults(parseJsonObject(raw));
  delete settings.ai_gateway_logs_url;
  delete settings.ai_gateway_token;
  delete settings.proxy_upstream_timeout_ms;
  settings.version = settingsVersion(settings);
  return json({
    ok: true,
    settings,
    storage_backend: storageBackendName(env),
  });
}

function canonicalProviderForCompare(p: any) {
  if (!p || typeof p !== "object") return p;
  const type = typeof p.provider_type === "string" ? p.provider_type : "";
  return {
    enabled: p.enabled !== false,
    provider_type: type,
    api_base:
      typeof p.api_base === "string"
        ? p.api_base.trim().replace(/\/+$/, "")
        : "",
    test_path:
      type === "google"
        ? ""
        : typeof p.test_path === "string"
          ? p.test_path
          : "",
    keys: typeof p.keys === "string" ? p.keys : "",
    models: typeof p.models === "string" ? p.models : "",
    extra_body: typeof p.extra_body === "string" ? p.extra_body : "",
    custom_headers: Array.isArray(p.custom_headers)
      ? p.custom_headers.map((h: any) => ({
          key: String(h?.key ?? ""),
          value: String(h?.value ?? ""),
        }))
      : [],
    max_concurrency: p.max_concurrency != null ? p.max_concurrency : null,
    alias: typeof p.alias === "string" ? p.alias : "",
  };
}

function settingsDataEqual(existing: any, next: any) {
  const cur = withSettingsDefaults(existing);
  const lhs = {
    providers: (Array.isArray(cur.providers) ? cur.providers : []).map(
      canonicalProviderForCompare,
    ),
    github_url: typeof cur.github_url === "string" ? cur.github_url : "",
    discord_webhook_url:
      typeof cur.discord_webhook_url === "string" ? cur.discord_webhook_url : "",
    proxy_password:
      typeof cur.proxy_password === "string" ? cur.proxy_password : "",
    proxy_fail_threshold: cur.proxy_fail_threshold,
    proxy_max_retries: cur.proxy_max_retries,
    codex_local_port: cur.codex_local_port,
    codex_test_model: cur.codex_test_model,
  };
  const rhs = {
    providers: (Array.isArray(next.providers) ? next.providers : []).map(
      canonicalProviderForCompare,
    ),
    github_url: next.github_url,
    discord_webhook_url: next.discord_webhook_url,
    proxy_password: next.proxy_password,
    proxy_fail_threshold: next.proxy_fail_threshold,
    proxy_max_retries: next.proxy_max_retries,
    codex_local_port: next.codex_local_port,
    codex_test_model: next.codex_test_model,
  };
  return deepEqual(lhs, rhs);
}

export async function handlePostSettings(request: Request, env: any): Promise<Response> {
  if (!(await requireAuth(request, env)))
    return json({ error: "Unauthorized" }, 401);

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "Invalid JSON body" }, 400);
  }

  if (body.providers !== undefined && !Array.isArray(body.providers)) {
    return json({ error: "providers must be an array" }, 400);
  }

  const kv = store(env);
  const raw = await kv.get(SETTINGS_KEY);
  const existing = parseJsonObject(raw) || { ...DEFAULT_SETTINGS };
  const currentVersion = settingsVersion(existing);

  if (typeof body.version === "number" && body.version !== currentVersion) {
    return json(
      { error: "settings changed elsewhere", conflict: true },
      409,
    );
  }

  const sourceProviders = Array.isArray(body.providers)
    ? body.providers
    : Array.isArray(existing.providers)
      ? existing.providers
      : [];

  const next: any = {
    providers: sourceProviders.map(normalizeProviderForStorage),
    github_url:
      typeof body.github_url === "string"
        ? body.github_url.trim()
        : typeof existing.github_url === "string"
          ? existing.github_url
          : "",
    discord_webhook_url:
      typeof body.discord_webhook_url === "string"
        ? body.discord_webhook_url.trim()
        : typeof existing.discord_webhook_url === "string"
          ? existing.discord_webhook_url
          : "",
    proxy_password:
      typeof body.proxy_password === "string"
        ? body.proxy_password.trim()
        : typeof existing.proxy_password === "string"
          ? existing.proxy_password
          : "",
    codex_test_model:
      typeof body.codex_test_model === "string"
        ? body.codex_test_model.trim() || DEFAULT_CODEX_TEST_MODEL
        : typeof existing.codex_test_model === "string" &&
            existing.codex_test_model.trim()
          ? existing.codex_test_model.trim()
          : DEFAULT_CODEX_TEST_MODEL,
    version: currentVersion + 1,
  };

  for (const intField of Object.keys(PROXY_INT_LIMITS)) {
    const parsedInt = parseIntSetting(body[intField], existing[intField], intField);
    if (parsedInt.error) return json({ error: parsedInt.error }, 400);
    next[intField] = parsedInt.value;
  }

  const adminPassword = (env.ADMIN_PASSWORD || "").trim();
  if (
    next.proxy_password &&
    adminPassword &&
    timingSafeEqual(next.proxy_password, adminPassword)
  ) {
    return json({ error: "代理密碼不能與 ADMIN_PASSWORD 相同" }, 400);
  }
  if (next.github_url && !isHttpUrl(next.github_url)) {
    return json(
      { error: "GitHub Actions URL 必須以 http:// 或 https:// 開頭" },
      400,
    );
  }
  if (next.discord_webhook_url && !isHttpUrl(next.discord_webhook_url)) {
    return json(
      { error: "Discord Webhook URL 必須以 http:// 或 https:// 開頭" },
      400,
    );
  }

  const typeError = validateProviderTypes(next.providers || []);
  if (typeError) return json({ error: typeError }, 400);

  let selfHost = "";
  try {
    selfHost = new URL(request.url).host;
  } catch {}
  const apiBaseError = validateProviderApiBases(next.providers || [], selfHost);
  if (apiBaseError) return json({ error: apiBaseError }, 400);

  const aliasError = validateProviderAliases(next.providers || []);
  if (aliasError) return json({ error: aliasError }, 400);

  const testPathError = validateProviderTestPaths(next.providers || []);
  if (testPathError) return json({ error: testPathError }, 400);

  const keyError = validateProviderKeys(next.providers || []);
  if (keyError) return json({ error: keyError }, 400);

  const modelError = validateProviderModels(next.providers || []);
  if (modelError) return json({ error: modelError }, 400);

  const dupError = validateProviderDuplicates(next.providers || []);
  if (dupError) return json({ error: dupError }, 400);

  const extraBodyError = validateProviderExtraBody(next.providers || []);
  if (extraBodyError) return json({ error: extraBodyError }, 400);

  const headersError = validateProviderHeaders(next.providers || []);
  if (headersError) return json({ error: headersError }, 400);

  const concurrencyError = validateProviderMaxConcurrency(next.providers || []);
  if (concurrencyError) return json({ error: concurrencyError }, 400);

  const nextEntries = await providerFpEntries(next.providers || []);
  const liveFps = new Set(nextEntries.map((e) => e.fp));

  if (raw !== null && settingsDataEqual(existing, next)) {
    return json({
      ok: true,
      version: currentVersion,
      storage_backend: storageBackendName(env),
      unchanged: true,
    });
  }

  const providersChanged =
    raw === null ||
    !deepEqual(
      (Array.isArray(existing.providers) ? existing.providers : []).map(
        canonicalProviderForCompare,
      ),
      (Array.isArray(next.providers) ? next.providers : []).map(
        canonicalProviderForCompare,
      ),
    );

  let staleFps: string[] = [];
  let shouldWriteTestModels = false;
  let prunedTestModels: Record<string, string> = {};
  if (providersChanged) {
    const oldEntries = await providerFpEntries(existing.providers || []);
    staleFps = [...new Set(oldEntries.map((e) => e.fp))].filter(
      (fp) => !liveFps.has(fp),
    );
    const rawTestModels = await kv.get(PROXY_TEST_MODELS_KEY);
    const currentTestModels = normalizeProxyTestModels(
      parseJsonObject(rawTestModels),
    );
    prunedTestModels = Object.fromEntries(
      Object.entries(currentTestModels).filter(([fp]) => liveFps.has(fp)),
    );
    shouldWriteTestModels =
      rawTestModels !== null && !deepEqual(currentTestModels, prunedTestModels);
  }

  if (storageBackendName(env) === "d1") {
    const db = env.DB;
    await ensureSchemaFor(db);
    const stmts = [
      db
        .prepare(
          "INSERT INTO store (k, v) VALUES (?, ?) " +
            "ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        )
        .bind(SETTINGS_KEY, JSON.stringify(next)),
    ];
    if (shouldWriteTestModels) {
      stmts.push(
        db
          .prepare(
            "INSERT INTO store (k, v) VALUES (?, ?) " +
              "ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          )
          .bind(PROXY_TEST_MODELS_KEY, JSON.stringify(prunedTestModels)),
      );
    }
    for (const staleFp of staleFps) {
      stmts.push(
        db.prepare("DELETE FROM store WHERE k = ?").bind(`results:${staleFp}`),
      );
    }
    if (providersChanged) {
      const current = await db
        .prepare("SELECT id, fp, api_key FROM key_state")
        .all();
      stmts.push(
        ...buildKeyStateSyncStmts(
          db,
          nextEntries,
          current.results || [],
          nowMs(),
        ),
      );
    }
    await db.batch(stmts);
    invalidateSnapshot(db);
  } else {
    await kv.put(SETTINGS_KEY, JSON.stringify(next));
    if (shouldWriteTestModels) {
      await kv.put(PROXY_TEST_MODELS_KEY, JSON.stringify(prunedTestModels));
    }
    if (staleFps.length) {
      await Promise.all(
        staleFps.map((staleFp) => kv.delete(`results:${staleFp}`)),
      );
    }
  }

  return json({
    ok: true,
    version: next.version,
    storage_backend: storageBackendName(env),
  });
}
