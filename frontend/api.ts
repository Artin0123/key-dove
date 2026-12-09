import type { AppSettings, ProxyLogRecord, DeadKeyRecord, CodexAccount } from "../shared/types";

export interface ApiResponse<T = any> {
  ok?: boolean;
  error?: string;
  data?: T;
  [key: string]: any;
}

let mockCache: any = null;
export function setMockData(data: any): void {
  mockCache = data;
}

async function getMockData() {
  if (mockCache) return mockCache;
  try {
    const res = await fetch("/mock.json");
    mockCache = await res.json();
    return mockCache;
  } catch {
    return null;
  }
}

export function isMockMode(): boolean {
  if (mockCache) return true;
  if (typeof window === "undefined") return false;
  try {
    return new URLSearchParams(window.location.search).has("mock");
  } catch {
    return false;
  }
}

export async function apiRequest<T = any>(
  path: string,
  options: RequestInit = {},
): Promise<ApiResponse<T>> {
  if (options.signal?.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    throw err;
  }
  if (isMockMode()) {
    const mock = await getMockData();
    if (mock) {
      if (path.startsWith("/api/settings")) {
        if (options.method === "POST") {
          let body: any = {};
          try {
            body = JSON.parse(options.body as string);
          } catch {
            return { ok: false, error: "Invalid JSON" } as any;
          }
          const providers = body.providers || [];
          for (let i = 0; i < providers.length; i++) {
            const p = providers[i];
            const keys = (p.keys || "").split("\n").map((k: string) => k.trim()).filter(Boolean);
            if (keys.length > 999) {
              return { ok: false, error: `providers[${i}] 最多隻能儲存 999 個 API Key（目前 ${keys.length} 個）` } as any;
            }
            if (!keys.length) {
              return { ok: false, error: `providers[${i}] 沒有任何 API Key；至少要保留一把` } as any;
            }
            const models = (p.models || "").split(/[\n,]+/).map((m: string) => m.trim()).filter(Boolean);
            if (models.length > 999) {
              return { ok: false, error: `providers[${i}] 最多隻能儲存 999 個模型（目前 ${models.length} 個）` } as any;
            }
            if (!models.length) {
              return { ok: false, error: `providers[${i}] 沒有任何模型；至少要保留一個模型` } as any;
            }
          }
          mock.settings = { ...mock.settings, ...body, version: (mock.settings?.version || 0) + 1 };
          mock._proxyProviders = null;
          return { ok: true, version: mock.settings.version, storage_backend: "d1" } as any;
        }
        return { ok: true, settings: mock.settings, storage_backend: "d1" } as any;
      }
      if (path.startsWith("/api/results")) {
        const url = new URL(path, "http://localhost");
        const fp = url.searchParams.get("fp");
        let item = fp && mock.results ? mock.results[fp] : null;
        if (!item && mock.results) {
          item = Object.values(mock.results)[0] as any;
        }
        return { ok: true, ...(item || { exists: false }) } as any;
      }
      if (path.startsWith("/api/dead-keys")) {
        return { ok: true, dead_keys: mock.dead_keys || [] } as any;
      }
      if (path.startsWith("/api/codex/")) {
        if (!Array.isArray(mock.codex_accounts)) {
          mock.codex_accounts = (mock as any).codex_accounts || [];
        }
        let body: any = {};
        if (options.body) {
          try {
            body = JSON.parse(options.body as string);
          } catch {}
        }
        const accounts: any[] = mock.codex_accounts;
        const findMany = (ids: string[]) => accounts.filter((a) => ids.includes(a.id));
        if (path.startsWith("/api/codex/accounts/enabled")) {
          for (const a of findMany(body.ids || [])) {
            if (typeof body.enabled === "boolean") a.enabled = body.enabled;
          }
          return { ok: true } as any;
        }
        if (path.startsWith("/api/codex/accounts/delete")) {
          mock.codex_accounts = accounts.filter((a) => !(body.ids || []).includes(a.id));
          return { ok: true } as any;
        }
        if (path.startsWith("/api/codex/proxy/disable")) {
          const a = accounts.find((x) => x.id === body.id);
          if (!a) return { error: "Not Found" } as any;
          a.proxy_disabled = true;
          a.updated_at = Date.now();
          return { ok: true, account: a } as any;
        }
        if (path.startsWith("/api/codex/proxy/recover")) {
          if (body.all === true) {
            const ids: string[] = [];
            for (const a of accounts) {
              if (a.enabled && a.proxy_disabled) {
                a.proxy_disabled = false;
                a.fail_count = 0;
                a.updated_at = Date.now();
                ids.push(a.id);
              }
            }
            return { ok: true, recovered: ids.length, ids } as any;
          }
          const a = accounts.find((x) => x.id === body.id);
          if (!a) return { error: "Not Found" } as any;
          a.proxy_disabled = false;
          a.fail_count = 0;
          a.updated_at = Date.now();
          return { ok: true, account: a } as any;
        }
        if (path.startsWith("/api/codex/accounts/oauth")) {
          const id = `mock-codex-${accounts.length + 1}`;
          accounts.push({
            id,
            ...body,
            enabled: true,
            proxy_disabled: false,
            fail_count: 0,
            last_used_at: 0,
            usage: null,
            usage_error: null,
            last_run: null,
            updated_at: Date.now(),
          });
          return { ok: true, id } as any;
        }
        if (path.startsWith("/api/codex/accounts")) {
          return { ok: true, accounts } as any;
        }
        if (path.startsWith("/api/codex/import")) {
          const items = Array.isArray(body.accounts) ? body.accounts : [body];
          const errors: any[] = [];
          for (const item of items) {
            if (!item || typeof item !== "object" || !item.refresh_token) {
              errors.push({ index: items.indexOf(item), error: "缺少 refresh_token" });
              continue;
            }
            accounts.push({
              id: `mock-codex-${accounts.length + 1}`,
              email: item.email || "",
              account_id: item.account_id || "",
              plan_type: item.plan_type || "",
              last_refresh_at: item.last_refresh
                ? Date.parse(item.last_refresh) || 0
                : 0,
              enabled: true,
              proxy_disabled: false,
              fail_count: 0,
              last_used_at: 0,
              usage: null,
              usage_error: null,
              last_run: null,
              updated_at: Date.now(),
            });
          }
          return { ok: true, imported: items.length - errors.length, errors } as any;
        }
        if (path.startsWith("/api/codex/export")) {
          const cpa = accounts.map((a) => ({
            id_token: "",
            access_token: "mock-access-token",
            refresh_token: "mock-refresh-token",
            account_id: a.account_id,
            last_refresh: "",
            email: a.email,
            type: "codex",
            expired: "",
            ...(a.plan_type ? { plan_type: a.plan_type } : {}),
          }));
          return (cpa.length === 1 ? cpa[0] : cpa) as any;
        }
        if (path.startsWith("/api/codex/sync")) {
          return {
            ok: true,
            accounts: accounts
              .filter((a) => a.enabled)
              .map((a) => ({
                ...a,
                id_token: "",
                access_token: "mock-access-token",
                refresh_token: "mock-refresh-token",
              })),
            test_model: mock.settings?.codex_test_model || "gpt-6-luna",
            fail_threshold: Number(mock.settings?.proxy_fail_threshold) || 3,
          } as any;
        }
        if (path.startsWith("/api/codex/status")) {
          for (const u of body.updates || []) {
            const a = accounts.find((x) => x.id === u.id);
            if (!a) continue;
            if ("usage" in u) a.usage = u.usage;
            if ("usage_error" in u) a.usage_error = u.usage_error;
            if ("last_run" in u) a.last_run = u.last_run;
            if (u.recover_if_ok === true && u.proxy_disabled !== true) {
              a.proxy_disabled = false;
              a.fail_count = 0;
            } else {
              if ("proxy_disabled" in u) a.proxy_disabled = u.proxy_disabled;
              if ("fail_count" in u) a.fail_count = u.fail_count;
            }
            if ("last_used_at" in u) a.last_used_at = u.last_used_at;
          }
          return { ok: true } as any;
        }
        return { ok: true } as any;
      }
      if (!mock._proxyProviders) {
        mock._proxyProviders = (mock.settings?.providers || []).map((p: any, idx: number) => ({
          fp: `mock-fp-${idx}`,
          alias: p.alias || `provider-${idx}`,
          provider_type: p.provider_type,
          api_base: p.api_base,
          enabled: p.enabled !== false,
          test_model: (p.models || "").split(/[\n,]+/)[0]?.trim(),
          models: (p.models || "").split(/[\n,]+/).map((m: string) => m.trim()).filter(Boolean),
          keys: (p.keys || "").split("\n").map((k: string, kIdx: number) => {
            const isFailed = idx === 0 && (kIdx === 2 || kIdx === 3);
            return {
              id: kIdx + 1,
              masked: k.length > 9 ? `${k.slice(0, 6)}***${k.slice(-3)}` : k,
              disabled: isFailed,
              fail_count: isFailed ? 3 : 0,
              last_failed_at: isFailed ? Date.now() - 1800000 : null,
              last_error: isFailed ? "401 Incorrect API key provided" : null,
              last_used_at: Date.now() - 3600000,
              synced: true,
            };
          }),
        }));
      }
      if (path.startsWith("/api/proxy/state")) {
        const url = new URL(path, "http://localhost");
        const sinceSeq = url.searchParams.get("since_seq");
        const seq = mock._proxyStateSeq || 1;
        if (sinceSeq && Number(sinceSeq) === seq) {
          return { ok: true, unchanged: true, state_seq: seq } as any;
        }
        return {
          ok: true,
          providers: mock._proxyProviders,
          proxy_enabled: true,
          proxy_message: "",
          state_seq: seq,
        } as any;
      }
      if (path.startsWith("/api/proxy/logs")) {
        const url = new URL(path, "http://localhost");
        const idParam = url.searchParams.get("id");
        if (idParam) {
          const numId = Number(idParam);
          const found = (mock.proxy_logs || []).find(
            (r: any) => Number(r.id) === numId,
          );
          return { ok: true, log: found || null } as any;
        }
        return {
          ok: true,
          logs: mock.proxy_logs || [],
          total: (mock.proxy_logs || []).length,
        } as any;
      }
      if (path.startsWith("/api/run-status")) {
        return { ok: true, running: false } as any;
      }
      if (path.startsWith("/api/proxy/test-model")) {
        let body: any = {};
        if (options.body) {
          try {
            body = JSON.parse(options.body as string);
          } catch {}
        }
        const fp = body.fp;
        const model = typeof body.model === "string" ? body.model.trim() : "";
        const provider = (mock._proxyProviders || []).find((p: any) => p.fp === fp);
        if (provider) {
          provider.test_model = model;
          mock._proxyStateSeq = (mock._proxyStateSeq || 1) + 1;
        }
        return { ok: true, test_model: model } as any;
      }
      if (path.startsWith("/api/proxy/test-commit")) {
        let body: any = {};
        if (options.body) {
          try {
            body = JSON.parse(options.body as string);
          } catch {}
        }
        const fp = body.fp;
        const results = body.results || [];
        const threshold = Number(mock.settings?.proxy_fail_threshold) || 3;
        const provider =
          (mock._proxyProviders || []).find((p: any) => p.fp === fp) ||
          mock._proxyProviders?.[0];
        if (provider && Array.isArray(results)) {
          for (const rec of results) {
            const k = provider.keys?.find(
              (item: any) => Number(item.id) === Number(rec.id),
            );
            if (k) {
              if (rec.ok) {
                k.fail_count = 0;
                k.disabled = false;
                k.last_error = null;
              } else {
                k.fail_count = Math.min(
                  threshold,
                  (Number(k.fail_count) || 0) + 1,
                );
                if (k.fail_count >= threshold) {
                  k.disabled = true;
                }
                k.last_failed_at = Date.now();
                k.last_error = `Incorrect API key provided: ${k.masked}`;
              }
            }
          }
          mock._proxyStateSeq = (mock._proxyStateSeq || 1) + 1;
        }
        return { ok: true, committed: results.length } as any;
      }
      if (path.startsWith("/api/proxy/test")) {
        let body: any = {};
        if (options.body) {
          try {
            body = JSON.parse(options.body as string);
          } catch {}
        }
        const fp = body.fp;
        const id = Number(body.id);
        const model = body.model;
        const deferWrite = !!body.defer_write;

        const provider =
          (mock._proxyProviders || []).find((p: any) => p.fp === fp) ||
          mock._proxyProviders?.[0];
        const key = provider?.keys?.find((k: any) => Number(k.id) === id);
        const threshold = Number(mock.settings?.proxy_fail_threshold) || 3;

        const masked = key?.masked || "";
        // Designate failing keys: key 2 (bbbb) and key 4 (dddd) fail.
        // Key 3 (cccc) is an invalid key that succeeds & recovers upon testing.
        const isFailing = masked.includes("bbb") || masked.includes("ddd");

        if (isFailing) {
          const prevFail = Number(key?.fail_count || 0);
          const nextFail = Math.min(threshold, prevFail + 1);
          const nextDisabled = nextFail >= threshold;
          if (!deferWrite && key) {
            key.fail_count = nextFail;
            key.disabled = nextDisabled;
            key.last_failed_at = Date.now();
            key.last_error = `Incorrect API key provided: ${masked}`;
          }
          if (model && provider) {
            provider.test_model = model;
          }
          return {
            ok: false,
            status: 401,
            ms: 210,
            latency_ms: 210,
            model: model || provider?.test_model || "qwen-max",
            error: `Incorrect API key provided: ${masked || "sk-***"}. (request id: req-mock-fail)`,
            fail_count: nextFail,
            disabled: nextDisabled,
            ...(deferWrite ? { deferred: true } : {}),
          } as any;
        } else {
          const latency = masked.includes("ccc") ? 1450 : 123;
          if (!deferWrite && key) {
            key.fail_count = 0;
            key.disabled = false;
            key.last_error = null;
          }
          if (model && provider) {
            provider.test_model = model;
          }
          return {
            ok: true,
            status: 200,
            ms: latency,
            latency_ms: latency,
            model: model || provider?.test_model || "qwen-max",
            fail_count: 0,
            disabled: false,
            ...(deferWrite ? { deferred: true } : {}),
          } as any;
        }
      }
      if (path.startsWith("/api/proxy/recover")) {
        let body: any = {};
        if (options.body) {
          try {
            body = JSON.parse(options.body as string);
          } catch {}
        }
        const { fp, alias, id, all } = body;
        if (mock._proxyProviders) {
          for (const prov of mock._proxyProviders) {
            if ((!fp && !alias) || prov.fp === fp || prov.alias === alias) {
              for (const k of prov.keys) {
                if (all || Number(k.id) === Number(id)) {
                  k.disabled = false;
                  k.fail_count = 0;
                  k.last_error = null;
                }
              }
            }
          }
        }
        return { ok: true } as any;
      }
      if (path.startsWith("/api/proxy/disable")) {
        if (options.body && mock._proxyProviders) {
          try {
            const { fp, alias, id, key_id, disabled } = JSON.parse(
              options.body as string,
            );
            const targetId = id ?? key_id;
            for (const prov of mock._proxyProviders) {
              if ((!fp && !alias) || prov.fp === fp || prov.alias === alias) {
                const k = prov.keys.find(
                  (key: any) => Number(key.id) === Number(targetId),
                );
                if (k) {
                  k.disabled = disabled !== false;
                }
              }
            }
          } catch {}
        }
        return { ok: true } as any;
      }
      if (path.startsWith("/api/login") || path.startsWith("/api/logout")) {
        return { ok: true } as any;
      }
    }
  }

  const headers = new Headers(options.headers || {});
  if (!headers.has("Content-Type") && options.body && typeof options.body === "string") {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(path, {
    ...options,
    headers,
  });

  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const json = (await res.json()) as ApiResponse<T>;
    if (!res.ok) {
      if (json.status === undefined) json.status = res.status;
      if (!json.error) json.error = res.statusText || `HTTP ${res.status}`;
    }
    return json;
  }
  return { ok: res.ok, status: res.status } as any;
}

export const api = {
  getSettings: () => apiRequest<{ settings: AppSettings; storage_backend: string }>("/api/settings"),
  saveSettings: (payload: any) =>
    apiRequest<{ ok: boolean; version: number; storage_backend: string }>("/api/settings", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getResults: (fp: string) => apiRequest(`/api/results?fp=${encodeURIComponent(fp)}`),
  getRunStatus: () => apiRequest<{ running: boolean; started_at?: number }>("/api/run-status"),
  getDeadKeys: () => apiRequest<{ dead_keys: DeadKeyRecord[] }>("/api/dead-keys"),
  getProxyState: (sinceSeq?: number) =>
    apiRequest(
      sinceSeq ? `/api/proxy/state?since_seq=${sinceSeq}` : "/api/proxy/state",
    ),
  testProxyKey: (
    fp: string,
    id: number,
    model?: string,
    defer_write?: boolean,
    signal?: AbortSignal,
  ) =>
    apiRequest("/api/proxy/test", {
      method: "POST",
      body: JSON.stringify({ fp, id, model, defer_write: !!defer_write }),
      signal,
    }),
  saveProxyTestModel: (fp: string, model: string) =>
    apiRequest("/api/proxy/test-model", {
      method: "POST",
      body: JSON.stringify({ fp, model }),
    }),
  commitProxyTests: (fp: string, results: any[]) =>
    apiRequest("/api/proxy/test-commit", {
      method: "POST",
      body: JSON.stringify({ fp, results }),
    }),
  recoverProxyKey: (fp: string, id?: number, all?: boolean) =>
    apiRequest("/api/proxy/recover", {
      method: "POST",
      body: JSON.stringify({ fp, id, all }),
    }),
  disableProxyKey: (fp: string, id: number) =>
    apiRequest("/api/proxy/disable", {
      method: "POST",
      body: JSON.stringify({ fp, id }),
    }),
  getProxyLogs: (params: Record<string, any> = {}) => {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v != null && v !== "") query.set(k, String(v));
    }
    return apiRequest<{ logs: ProxyLogRecord[]; total: number }>(
      `/api/proxy/logs?${query.toString()}`,
    );
  },
  getProxyLogDetail: (id: number | string) =>
    apiRequest<{ log: ProxyLogRecord }>(
      `/api/proxy/logs?id=${encodeURIComponent(String(id))}`,
    ),
  login: (password: string) =>
    apiRequest("/api/login", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  logout: () =>
    apiRequest("/api/logout", {
      method: "POST",
    }),
  // ── Codex 帳號（D1 限定）──
  getCodexAccounts: () =>
    apiRequest<{ ok: boolean; accounts: CodexAccount[] }>("/api/codex/accounts"),
  codexSetEnabled: (ids: string[], enabled: boolean) =>
    apiRequest("/api/codex/accounts/enabled", {
      method: "POST",
      body: JSON.stringify({ ids, enabled }),
    }),
  codexDeleteAccounts: (ids: string[]) =>
    apiRequest("/api/codex/accounts/delete", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),
  codexImport: (items: any[]) =>
    apiRequest<{ ok: boolean; imported: number; errors: Array<{ index: number; error: string }> }>(
      "/api/codex/import",
      {
        method: "POST",
        body: JSON.stringify({ accounts: items }),
      },
    ),
  codexExport: () => apiRequest("/api/codex/export"),
  codexProxyDisable: (id: string) =>
    apiRequest<{ ok: boolean; account: CodexAccount }>("/api/codex/proxy/disable", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  codexProxyRecover: (body: { id: string } | { all: true }) =>
    apiRequest<{ ok: boolean; recovered?: number; ids?: string[]; account?: CodexAccount }>(
      "/api/codex/proxy/recover",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
};
