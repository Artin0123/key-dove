import { Hono } from "hono";
import { json, text } from "./utils";
import { storageConfigError } from "./storage";
import { handleLogin, handleLogout } from "./auth";
import { handleGetSettings, handlePostSettings } from "./settings-handlers";
import { handleGetResults, handlePostResults } from "./results";
import {
  handleGetRunStatus,
  handlePostRunStatus,
  handleDeleteRunStatus,
} from "./run-status";
import { handleGetDeadKeys } from "./dead-keys";
import {
  handleGetProxyState,
  handleProxyTest,
  handleProxyTestCommit,
  handleProxyRecover,
  handleProxyDisable,
  handleProxyTestModel,
} from "./proxy-handlers";
import { handleGetProxyLogs } from "./proxy-logs";
import { handleProxy } from "./proxy";
import { proxyTestHooks } from "./proxy-state";
import {
  handleGetCodexAccounts,
  handleCodexSetEnabled,
  handleCodexDeleteAccounts,
  handleCodexImport,
  handleCodexExport,
  handleCodexProxyDisable,
  handleCodexProxyRecover,
  handleGetCodexSync,
  handleCodexRefresh,
  handleCodexOauth,
  handleCodexStatus,
  handleCodexLogs,
  codexTestHooks,
} from "./codex-handlers";

const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' https://discord.com https://discordapp.com",
].join("; ");

const SECURITY_HEADERS = {
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy":
    "accelerometer=(), camera=(), geolocation=(), gyroscope=(), " +
    "magnetometer=(), microphone=(), payment=(), usb=()",
};

function withSecurityHeaders(response: Response): Response {
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    out.headers.set(name, value);
  }
  return out;
}

const app = new Hono<{ Bindings: any }>();

// Security headers wrapper for all outgoing responses
app.use("*", async (c, next) => {
  await next();
  c.res = withSecurityHeaders(c.res);
});

// Error handling
app.onError((err: any, c) => {
  if (err && err.code === "CONFIG_ERROR") {
    return json(
      { error: storageConfigError(c.env) || "Storage configuration error" },
      500,
    );
  }
  console.error(err);
  return json({ error: "Internal Server Error" }, 500);
});

// Storage config guard on /api/*
app.use("/api/*", async (c, next) => {
  const configError = storageConfigError(c.env);
  if (configError) {
    return json({ error: configError, code: "CONFIG_ERROR" }, 500);
  }
  await next();
});

// Auth endpoints
app.post("/api/login", (c) => handleLogin(c.req.raw, c.env));
app.post("/api/logout", () => handleLogout());

// Settings endpoints
app.get("/api/settings", (c) => handleGetSettings(c.req.raw, c.env));
app.post("/api/settings", (c) => handlePostSettings(c.req.raw, c.env));

// Results endpoints
app.get("/api/results", (c) =>
  handleGetResults(c.req.raw, c.env, new URL(c.req.url)),
);
app.post("/api/results", (c) => handlePostResults(c.req.raw, c.env));

// Run status endpoints
app.get("/api/run-status", (c) => handleGetRunStatus(c.req.raw, c.env));
app.post("/api/run-status", (c) => handlePostRunStatus(c.req.raw, c.env));
app.delete("/api/run-status", (c) => handleDeleteRunStatus(c.req.raw, c.env));

// Dead keys endpoints
app.get("/api/dead-keys", (c) => handleGetDeadKeys(c.req.raw, c.env));

// Proxy state & control endpoints
app.get("/api/proxy/state", (c) =>
  handleGetProxyState(c.req.raw, c.env, new URL(c.req.url), c.executionCtx),
);
app.post("/api/proxy/test", (c) =>
  handleProxyTest(c.req.raw, c.env, new URL(c.req.url), c.executionCtx),
);
app.post("/api/proxy/test-commit", (c) =>
  handleProxyTestCommit(c.req.raw, c.env, new URL(c.req.url), c.executionCtx),
);
app.post("/api/proxy/recover", (c) =>
  handleProxyRecover(c.req.raw, c.env, new URL(c.req.url), c.executionCtx),
);
app.post("/api/proxy/disable", (c) =>
  handleProxyDisable(c.req.raw, c.env, new URL(c.req.url), c.executionCtx),
);
app.post("/api/proxy/test-model", (c) =>
  handleProxyTestModel(c.req.raw, c.env, new URL(c.req.url), c.executionCtx),
);
app.get("/api/proxy/logs", (c) =>
  handleGetProxyLogs(c.req.raw, c.env, new URL(c.req.url), c.executionCtx),
);

// Codex account endpoints (D1-only)
app.get("/api/codex/accounts", (c) =>
  handleGetCodexAccounts(c.req.raw, c.env),
);
app.post("/api/codex/accounts/enabled", (c) =>
  handleCodexSetEnabled(c.req.raw, c.env),
);
app.post("/api/codex/accounts/delete", (c) =>
  handleCodexDeleteAccounts(c.req.raw, c.env),
);
app.post("/api/codex/accounts/oauth", (c) =>
  handleCodexOauth(c.req.raw, c.env),
);
app.post("/api/codex/accounts/:id/refresh", (c) =>
  handleCodexRefresh(c.req.raw, c.env, c.req.param("id")),
);
app.post("/api/codex/import", (c) => handleCodexImport(c.req.raw, c.env));
app.get("/api/codex/export", (c) =>
  handleCodexExport(c.req.raw, c.env),
);
app.post("/api/codex/proxy/disable", (c) =>
  handleCodexProxyDisable(c.req.raw, c.env),
);
app.post("/api/codex/proxy/recover", (c) =>
  handleCodexProxyRecover(c.req.raw, c.env),
);
app.get("/api/codex/sync", (c) => handleGetCodexSync(c.req.raw, c.env));
app.post("/api/codex/status", (c) => handleCodexStatus(c.req.raw, c.env));
app.post("/api/codex/logs", (c) => handleCodexLogs(c.req.raw, c.env));

// Proxy forwarding
app.all("/proxy/*", async (c) => {
  try {
    return await handleProxy(
      c.req.raw,
      c.env,
      new URL(c.req.url),
      c.executionCtx,
    );
  } catch (err: any) {
    if (err && err.code === "CONFIG_ERROR") {
      return json(
        { error: storageConfigError(c.env) || "Storage configuration error" },
        500,
      );
    }
    console.error(err);
    return json({ error: "Internal Server Error" }, 500);
  }
});

// Static assets fallback and 404
app.notFound(async (c) => {
  const url = new URL(c.req.url);
  const isApi = url.pathname.startsWith("/api/");
  const isProxy = url.pathname.startsWith("/proxy/");

  if (!isApi && !isProxy && c.env?.ASSETS?.fetch) {
    return await c.env.ASSETS.fetch(c.req.raw);
  }
  return text("Not Found", 404);
});

export type AppType = typeof app;

export default {
  fetch(request: Request, env: any, ctx: any) {
    return app.fetch(request, env, ctx);
  },
  __test: { ...proxyTestHooks(), ...codexTestHooks() },
};
