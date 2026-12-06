import { z } from "zod";

export const loginBodySchema = z.object({
  password: z.string().min(1, "Unauthorized"),
});

export const runStatusBodySchema = z.object({
  running: z.boolean().optional(),
  fingerprint: z.string().optional(),
  current_host: z.string().optional(),
  progress: z.any().optional(),
});

export const resultsBodySchema = z
  .object({
    provider_type: z
      .string({ message: "provider_type required" })
      .min(1, "provider_type required"),
    api_base: z
      .string({ message: "api_base required" })
      .min(1, "api_base required"),
    valid_keys: z.array(z.string(), { message: "Invalid results schema" }),
    invalid_groups: z.array(z.any(), { message: "Invalid results schema" }),
    proven_working_models: z.array(z.string(), {
      message: "Invalid results schema",
    }),
    failed_models: z.array(z.string(), { message: "Invalid results schema" }),
  })
  .passthrough();

export const proxyRecoverSchema = z.object({
  fp: z.string().min(1, "Missing fp"),
  id: z.string().optional(),
  key: z.string().optional(),
  all: z.boolean().optional(),
});

export const proxyDisableSchema = z
  .object({
    fp: z.string().min(1, "Missing fp or key"),
    id: z.string().optional(),
    key: z.string().optional(),
  })
  .refine((d) => Boolean(d.id || d.key), {
    message: "Missing fp or key",
  });

export const proxyTestModelSchema = z.object({
  fp: z.string().min(1, "Missing fp"),
  model: z.string().optional(),
});

export const proxyTestCommitSchema = z.object({
  fp: z.string().min(1, "Missing fp"),
  records: z.array(z.any(), {
    message: "Missing records",
  }),
});

export const customHeaderSchema = z.object({
  key: z.string().optional(),
  value: z.string().optional(),
});

export const providerInputSchema = z.object({
  enabled: z.boolean().optional(),
  provider_type: z.string().optional(),
  api_base: z.string().optional(),
  test_path: z.string().optional(),
  keys: z.string().optional(),
  models: z.string().optional(),
  extra_body: z.string().optional(),
  custom_headers: z.array(customHeaderSchema).optional(),
  max_concurrency: z.number().nullable().optional(),
  alias: z.string().optional(),
});

export const postSettingsBodySchema = z.object({
  providers: z.array(providerInputSchema).optional(),
  github_url: z.string().optional(),
  discord_webhook_url: z.string().optional(),
  proxy_password: z.string().optional(),
  proxy_fail_threshold: z.union([z.number(), z.string()]).optional(),
  proxy_max_retries: z.union([z.number(), z.string()]).optional(),
  codex_local_port: z.union([z.number(), z.string()]).optional(),
  codex_test_model: z.string().optional(),
  version: z.number().optional(),
});

// ── Codex 帳號端點（docs/codex-integration-plan-1205.md 第 6.2 節契約）──

export const codexIdsSchema = z.object({
  ids: z
    .array(z.string().min(1))
    .min(1, "ids 不能为空"),
});

export const codexEnabledSchema = z.object({
  ids: z.array(z.string().min(1)).min(1, "ids 不能为空"),
  enabled: z.boolean(),
});

export const codexRefreshSchema = z.object({
  force: z.boolean().optional(),
});

export const codexProxyDisableSchema = z.object({
  id: z.string().min(1, "Missing id"),
});

export const codexProxyRecoverSchema = z.union([
  z.object({ all: z.literal(true) }),
  z.object({ id: z.string().min(1, "Missing id") }),
]);

export const codexStatusUpdateSchema = z.object({
  id: z.string().min(1, "Missing id"),
  usage: z.any().optional(),
  usage_error: z.string().nullable().optional(),
  last_run: z.any().optional(),
  proxy_disabled: z.boolean().optional(),
  fail_count: z.number().int().min(0).optional(),
  last_used_at: z.number().int().min(0).optional(),
  recover_if_ok: z.boolean().optional(),
});

export const codexStatusSchema = z.object({
  updates: z
    .array(codexStatusUpdateSchema)
    .min(1, "updates 不能为空"),
});

export const codexLogsSchema = z.object({
  ts: z.number().optional(),
  method: z.string().min(1, "Missing method"),
  path: z.string().min(1, "Missing path"),
  model: z.string().nullable().optional(),
  stream: z.boolean().optional(),
  status: z.number().int("status 必须是整数"),
  ttfb_ms: z.number().nullable().optional(),
  duration_ms: z.number().nullable().optional(),
  account_id: z.string().nullable().optional(),
  account_label: z.string().min(1, "Missing account_label"),
  user_agent: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  req_body: z.string().nullable().optional(),
  res_body: z.string().nullable().optional(),
});
