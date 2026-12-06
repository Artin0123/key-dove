export const D1_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS store (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS key_state (" +
    "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
    "fp TEXT NOT NULL, " +
    "api_key TEXT NOT NULL, " +
    "last_used_at INTEGER, " +
    "fail_count INTEGER NOT NULL DEFAULT 0, " +
    "disabled INTEGER NOT NULL DEFAULT 0, " +
    "updated_at INTEGER NOT NULL, " +
    "UNIQUE (fp, api_key))",
  "CREATE TABLE IF NOT EXISTS proxy_logs (" +
    "id INTEGER PRIMARY KEY, " +
    "ts INTEGER NOT NULL, " +
    "alias TEXT NOT NULL, " +
    "provider_type TEXT NOT NULL, " +
    "method TEXT NOT NULL, " +
    "path TEXT NOT NULL, " +
    "model TEXT, " +
    "stream INTEGER NOT NULL DEFAULT 0, " +
    "status INTEGER NOT NULL, " +
    "ttfb_ms INTEGER, " +
    "duration_ms INTEGER, " +
    "key_id INTEGER, " +
    "api_key TEXT, " +
    "colo TEXT, " +
    "client_ip TEXT, " +
    "user_agent TEXT, " +
    "error TEXT, " +
    "req_body TEXT, " +
    "res_body TEXT)",
  "CREATE TABLE IF NOT EXISTS codex_accounts (" +
    "id TEXT PRIMARY KEY, " +
    "email TEXT NOT NULL DEFAULT '', " +
    "account_id TEXT NOT NULL DEFAULT '', " +
    "plan_type TEXT NOT NULL DEFAULT '', " +
    "id_token TEXT NOT NULL DEFAULT '', " +
    "access_token TEXT NOT NULL, " +
    "refresh_token TEXT NOT NULL, " +
    "expires_at INTEGER NOT NULL DEFAULT 0, " +
    "enabled INTEGER NOT NULL DEFAULT 1, " +
    "proxy_disabled INTEGER NOT NULL DEFAULT 0, " +
    "fail_count INTEGER NOT NULL DEFAULT 0, " +
    "last_used_at INTEGER NOT NULL DEFAULT 0, " +
    "refreshing_until INTEGER NOT NULL DEFAULT 0, " +
    "usage_json TEXT, " +
    "usage_error TEXT, " +
    "last_run_json TEXT, " +
    "updated_at INTEGER NOT NULL)",
];

export const schemaReady = new WeakMap<object, boolean | Promise<void>>();

export function isSchemaReady(db: any): boolean {
  return schemaReady.get(db) === true;
}

export function markSchemaReady(db: any): void {
  schemaReady.set(db, true);
}

const CODEX_ACCOUNT_MIGRATIONS: Array<[string, string]> = [
  [
    "proxy_disabled",
    "ALTER TABLE codex_accounts ADD COLUMN proxy_disabled INTEGER NOT NULL DEFAULT 0",
  ],
  [
    "fail_count",
    "ALTER TABLE codex_accounts ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0",
  ],
  [
    "last_used_at",
    "ALTER TABLE codex_accounts ADD COLUMN last_used_at INTEGER NOT NULL DEFAULT 0",
  ],
];

export async function ensureSchema(db: any): Promise<void> {
  await db.batch(D1_SCHEMA.map((sql: string) => db.prepare(sql)));
  const info = await db.prepare("PRAGMA table_info(codex_accounts)").all();
  const cols = new Set((info?.results || []).map((r: any) => String(r?.name || "")));
  if (cols.size > 0) {
    const alterStmts = CODEX_ACCOUNT_MIGRATIONS
      .filter(([col]) => !cols.has(col))
      .map(([, sql]) => db.prepare(sql));
    if (alterStmts.length) await db.batch(alterStmts);
  }
}

export function ensureSchemaFor(db: any): Promise<void> {
  const cur = schemaReady.get(db);
  if (cur === true) return Promise.resolve();
  if (cur) return cur as Promise<void>;
  const pending = ensureSchema(db)
    .then(() => {
      schemaReady.set(db, true);
    })
    .catch((err) => {
      // Do not memoize a transient failure: the next request should retry.
      schemaReady.delete(db);
      throw err;
    });
  schemaReady.set(db, pending);
  return pending;
}

export function storageBackendName(env: any): string {
  const raw = env?.STORAGE_BACKEND;
  const name = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return name || "d1";
}

export function hasD1(env: any): boolean {
  return !!env?.DB && typeof env.DB.prepare === "function";
}

export function hasKv(env: any): boolean {
  return !!env?.KV_STORE && typeof env.KV_STORE.get === "function";
}

/** Returns a human-readable reason when the configured backend cannot work. */
export function storageConfigError(env: any): string | null {
  const name = storageBackendName(env);
  const raw = typeof env?.STORAGE_BACKEND === "string" ? env.STORAGE_BACKEND.trim() : "";
  if (name !== "d1" && name !== "kv") {
    return `STORAGE_BACKEND=${raw} 无效；只能填 d1 或 kv`;
  }
  if (name === "d1" && !hasD1(env)) {
    return raw
      ? "STORAGE_BACKEND=d1 但没有绑定 D1 数据库 DB"
      : "STORAGE_BACKEND=d1（未设定时的预设值）但没有绑定 D1 数据库 DB";
  }
  if (name === "kv" && !hasKv(env)) {
    return "STORAGE_BACKEND=kv 但没有绑定 KV 命名空间 KV_STORE";
  }
  return null;
}

export interface StorageAdapter {
  get(k: string): Promise<string | null>;
  put(k: string, v: string): Promise<void>;
  delete(k: string): Promise<void>;
  list?(opts?: { prefix?: string; cursor?: string | null; limit?: number }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor: string | null;
  }>;
}

/** KV-shaped adapter over the D1 `store` table: get / put / delete / list. */
export function d1Store(env: any): StorageAdapter {
  if (!hasD1(env)) {
    const err: any = new Error(
      "STORAGE_BACKEND=d1 but no D1 database is bound as DB",
    );
    err.code = "CONFIG_ERROR";
    throw err;
  }
  const db = env.DB;
  return {
    async get(k: string) {
      await ensureSchemaFor(db);
      const row = await db
        .prepare("SELECT v FROM store WHERE k = ?")
        .bind(k)
        .first();
      return row ? row.v : null;
    },
    async put(k: string, v: string) {
      await ensureSchemaFor(db);
      await db
        .prepare(
          "INSERT INTO store (k, v) VALUES (?, ?) " +
            "ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        )
        .bind(k, v)
        .run();
    },
    async delete(k: string) {
      await ensureSchemaFor(db);
      await db.prepare("DELETE FROM store WHERE k = ?").bind(k).run();
    },
    async list({ prefix = "", cursor = null, limit = 1000 } = {}) {
      await ensureSchemaFor(db);
      const n = Math.min(Math.max(Number(limit) || 1000, 1), 1000);
      const rows = await db
        .prepare(
          "SELECT k FROM store " +
            "WHERE (? = '' OR substr(k, 1, length(?)) = ?) " +
            "AND (? IS NULL OR k > ?) " +
            "ORDER BY k LIMIT ?",
        )
        .bind(prefix, prefix, prefix, cursor, cursor, n)
        .all();
      const keys = (rows.results || []).map((r: any) => ({ name: r.k }));
      const complete = keys.length < n;
      return {
        keys,
        list_complete: complete,
        cursor: complete ? null : keys[keys.length - 1].name,
      };
    },
  };
}

export function kvStore(env: any): StorageAdapter {
  if (!hasKv(env)) {
    const err: any = new Error("KV_STORE is not configured");
    err.code = "CONFIG_ERROR";
    throw err;
  }
  return env.KV_STORE;
}

/** The one entry point every handler uses for settings / results / run-status. */
export function store(env: any): StorageAdapter {
  return storageBackendName(env) === "d1" ? d1Store(env) : kvStore(env);
}
