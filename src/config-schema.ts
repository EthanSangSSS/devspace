import * as z from "zod/v4";
import { subagentsConfigSchema } from "./local-agent-config.js";

export const DEVSPACE_CONFIG_VERSION = 1 as const;
export const DEVSPACE_CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/Waishnav/devspace/main/schema/v1/devspace.schema.json";

const serverConfigSchema = z.object({
  host: z.string().trim().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65_535).default(7676),
  publicBaseUrl: z.string().url().nullable().default(null),
  allowedHosts: z.array(z.string().trim().min(1)).default([]),
  trustProxy: z.boolean().default(false),
  mcpMaxSessions: z.number().int().positive().default(64),
  mcpSessionIdleTimeoutMs: z.number().int().positive().default(30_000),
  mcpSessionCleanupIntervalMs: z.number().int().positive().default(5_000),
}).strict().prefault({});

const workspacesConfigSchema = z.object({
  allowedRoots: z.array(z.string().trim().min(1)).default([]),
  worktreeRoot: z.string().trim().min(1).default("~/.devspace/worktrees"),
  legacyWorktreeRoots: z.array(z.string().trim().min(1)).default([]),
  requireExistingWorktreeRoot: z.boolean().default(false),
  managedWorktreeSourceRoots: z.array(z.string().trim().min(1)).default([]),
  managedWorktreeMountPoint: z.string().trim().default(""),
  managedWorktreeVolumeUuid: z.string().trim().default(""),
}).strict().prefault({});

const storageConfigSchema = z.object({
  stateDir: z.string().trim().min(1).default("~/.local/share/devspace"),
}).strict().prefault({});

const toolsConfigSchema = z.object({
  mode: z.enum(["claude", "codex"]).default("codex"),
}).strict().prefault({});

const uiConfigSchema = z.object({
  enabled: z.boolean().default(true),
}).strict().prefault({});

const artifactsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  maxFileBytes: z.number().int().positive().default(100 * 1024 * 1024),
}).strict().prefault({});

const skillsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  paths: z.array(z.string().trim().min(1)).default([]),
  agentDir: z.string().trim().min(1).default("~/.codex"),
}).strict().prefault({});

const agyDelegationConfigSchema = z.object({
  enabled: z.boolean().default(false),
  agyPath: z.string().trim().min(1).default("~/.local/bin/agy"),
  cuaDriverPath: z.string().trim().min(1).default("~/.local/bin/cua-driver"),
  settingsPath: z.string().trim().min(1).default("~/.gemini/antigravity-cli/settings.json"),
  model: z.string().min(1).regex(/\S/).default("gemini-3.8-flash-high"),
  effort: z.string().min(1).regex(/\S/).default("high"),
  compatibleVersions: z.string().min(1).regex(/\S/).default(">=1.1.22 <1.2.0"),
  guiForegroundPolicy: z.enum(["deny", "allow-restore"]).default("deny"),
}).strict().prefault({});

const loggingConfigSchema = z.object({
  level: z.enum(["silent", "error", "warn", "info", "debug"]).default("info"),
  format: z.enum(["json", "pretty"]).default("json"),
  requests: z.boolean().default(true),
  assets: z.boolean().default(false),
  toolCalls: z.boolean().default(true),
  shellCommands: z.boolean().default(false),
}).strict().prefault({});

const oauthConfigSchema = z.object({
  accessTokenTtlSeconds: z.number().int().positive().default(60 * 60),
  refreshTokenTtlSeconds: z.number().int().positive().default(30 * 24 * 60 * 60),
  scopes: z.array(z.string().trim().min(1)).min(1).default(["devspace"]),
  allowedRedirectHosts: z.array(z.string().trim().min(1)).min(1).default([
    "chatgpt.com",
    "localhost",
    "127.0.0.1",
  ]),
  persistentLinkingRedirectOrigins: z.array(z.url().refine((value) => {
    const url = URL.parse(value);
    return url?.protocol === "https:" && url.origin === value;
  }, "Use an exact HTTPS origin without a path")).default([])
    .describe("Opt-in origins for persistent linking of newly registered confidential clients."),
}).strict().prefault({});

export const devspaceConfigSchema = z.object({
  $schema: z.string().url().default(DEVSPACE_CONFIG_SCHEMA_URL),
  configVersion: z.literal(DEVSPACE_CONFIG_VERSION),
  server: serverConfigSchema,
  workspaces: workspacesConfigSchema,
  storage: storageConfigSchema,
  tools: toolsConfigSchema,
  ui: uiConfigSchema,
  artifacts: artifactsConfigSchema,
  skills: skillsConfigSchema,
  subagents: subagentsConfigSchema.default({ enabled: false, providers: [] }),
  agyDelegation: agyDelegationConfigSchema,
  logging: loggingConfigSchema,
  oauth: oauthConfigSchema,
}).strict();

export type DevspaceConfig = z.output<typeof devspaceConfigSchema>;
export type DevspaceConfigInput = z.input<typeof devspaceConfigSchema>;
export type ToolMode = DevspaceConfig["tools"]["mode"];

export function defaultDevspaceConfig(): DevspaceConfig {
  return devspaceConfigSchema.parse({ configVersion: DEVSPACE_CONFIG_VERSION });
}

export function devspaceConfigJsonSchema(): object {
  return {
    $id: DEVSPACE_CONFIG_SCHEMA_URL,
    title: "DevSpace configuration",
    description: "Versioned configuration for a local DevSpace MCP server.",
    ...z.toJSONSchema(devspaceConfigSchema, {
      target: "draft-2020-12",
      io: "input",
    }),
  };
}
