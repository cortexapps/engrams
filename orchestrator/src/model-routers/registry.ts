import type { z } from "zod";
import type { getDb } from "../db/client.ts";
import type { RouterModelInput } from "../db/model-routers.ts";
import type { InventoryTarget } from "../db/router-inventory.ts";
import type { IntegrationOpResult } from "../integrations/run-op.ts";
import { discoverOpenRouter } from "./openrouter.ts";

export const allowedRouters = Object.freeze(["openrouter"]);

export const ROUTER_PROTOCOLS = ["anthropic_messages", "openai_responses"] as const;
export type RouterProtocol = (typeof ROUTER_PROTOCOLS)[number];

export type RouterOperation = "session" | "generate_text" | "decide";

export interface SecretNameClient {
  listSecrets(req: Record<string, never>): Promise<{
    secrets: Array<{ name: string; createdAt?: string; updatedAt?: string }>;
  }>;
}

export interface RouterConnection {
  isCurrent(): Promise<boolean>;
}

export interface RouterDiscovery {
  sessions(): RouterModelInput[];
  generateText?(): InventoryTarget[];
}

interface SessionAdapter {
  basePath: string;
  apiOperation: string;
  adapterVersion: string;
}

export interface TextInput<T extends object> {
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
}

interface TextRequest<T extends object> extends TextInput<T> {
  db: ReturnType<typeof getDb>;
  modelId: string;
  configurationRevision: string;
  /** Call after credential lookup, before sending the prompt. */
  canSend(): Promise<boolean>;
}

export type TextResult<T> =
  | { ok: true; object: T; usage: { inputTokens?: number; outputTokens?: number }; cost?: number }
  | { ok: false; retryable: boolean };

export interface TextAdapter {
  protocol: string;
  apiOperation: string;
  adapterVersion: string;
  requiredFeatures: readonly string[];
  configurationRevision(db: ReturnType<typeof getDb>): Promise<string>;
  supportsOriginalTitle?(modelId: string): boolean;
  generate<T extends object>(request: TextRequest<T>): Promise<TextResult<T>>;
}

export interface ModelRouterDefinition {
  id: string;
  label: string;
  description: string;
  operations: readonly RouterOperation[];
  credentialSecret?: string;
  setupUrl?: string;
  modelUrl?(modelId: string): string;
  checkReadiness(client: SecretNameClient): Promise<RouterConnection | null>;
  protocols: Readonly<Partial<Record<RouterProtocol, SessionAdapter>>>;
  text?(): Promise<TextAdapter>;
  defaultModel: string;
  compileSession?(input: import("./session.ts").SessionRouteInput): import("./session.ts").CompiledSessionRoute;
  catalog: {
    provider: string;
    discover(get: (path: string) => Promise<IntegrationOpResult>): Promise<RouterDiscovery>;
    configurationRevision(host: string): string;
    refreshIntervalMs: number;
  };
}

const OPENROUTER: ModelRouterDefinition = {
  id: "openrouter",
  label: "OpenRouter",
  description: "Shared access to tool-capable models through OpenRouter.",
  operations: ["session", "generate_text", "decide"],
  credentialSecret: "openrouter.api_key",
  modelUrl: (modelId) => `https://openrouter.ai/${modelId}`,
  async checkReadiness(client) {
    const { secrets } = await client.listSecrets({});
    const key = secrets.find((secret) => secret.name === this.credentialSecret);
    if (!key) return null;
    const { name, createdAt, updatedAt } = key;
    return {
      async isCurrent() {
        // The sealing key can stay the same when the saved value changes.
        const current = await client.listSecrets({});
        if (!createdAt?.trim() || !updatedAt?.trim()) return false;
        return current.secrets.some((secret) =>
          secret.name === name && secret.createdAt === createdAt && secret.updatedAt === updatedAt
        );
      },
    };
  },
  protocols: {
    anthropic_messages: { basePath: "/api", apiOperation: "messages", adapterVersion: "1" },
    openai_responses: { basePath: "/api/v1", apiOperation: "responses", adapterVersion: "1" },
  },
  text: async () => (await import("./openrouter-text.ts")).openRouterText,
  defaultModel: "deepseek/deepseek-v4-pro-0813",
  compileSession({ routerId, modelId, host, protocol, basePath, credentialSecret, model }) {
    const { supportedParameters } = model;
    const { pricing } = model.upstream;
    return {
      routerId,
      modelId,
      host,
      protocol,
      supportsEffort:
        supportedParameters.includes("reasoning") || supportedParameters.includes("reasoning_effort"),
      harnessEnv: {
        ENGRAM_MODEL_ROUTER_ID: routerId,
        ENGRAM_MODEL_ROUTER_MODEL: modelId,
        ENGRAM_MODEL_ROUTER_BASE_URL: `https://${host}${basePath}`,
        ENGRAM_MODEL_ROUTER_PROTOCOL: protocol,
        ...(pricing && typeof pricing === "object"
          ? { ENGRAM_MODEL_ROUTER_PRICING: JSON.stringify(pricing) }
          : {}),
      },
      grant: {
        secret_ref: credentialSecret,
        env_var: "ENGRAM_MODEL_ROUTER_API_KEY",
        mode: "broker",
        allow_hosts: [host],
        allow_host_patterns: [],
      },
    };
  },
  catalog: {
    provider: "openrouter",
    discover: discoverOpenRouter,
    configurationRevision: host => `openrouter:v1:${host}`,
    refreshIntervalMs: 6 * 60 * 60 * 1000,
  },
};

const REGISTRY = new Map([[OPENROUTER.id, OPENROUTER]]);

export function listModelRouterDefinitions(): ModelRouterDefinition[] {
  return [...REGISTRY.values()];
}

export function getModelRouterDefinition(id: string): ModelRouterDefinition | null {
  return REGISTRY.get(id) ?? null;
}

export function isSessionIdentifier(value: string | undefined): value is string {
  return !!value && value === value.trim();
}

// The coordinator trims names on write. A padded binding would target a different secret.
export function routerKeyName(router: ModelRouterDefinition): string | undefined {
  const name = router.credentialSecret;
  return isSessionIdentifier(name) ? name : undefined;
}

export function selectRouterProtocol(
  router: ModelRouterDefinition,
  harnessProtocols: readonly string[],
): (SessionAdapter & { protocol: RouterProtocol; credentialSecret: string }) | null {
  const credentialSecret = routerKeyName(router);
  if (!router.operations.includes("session") || !credentialSecret) return null;
  for (const protocol of ROUTER_PROTOCOLS) {
    const adapter = router.protocols[protocol];
    if (!adapter || !harnessProtocols.includes(protocol)) continue;
    const { basePath, apiOperation, adapterVersion } = adapter;
    if (![basePath, apiOperation, adapterVersion].every(isSessionIdentifier)) return null;
    return { protocol, basePath, apiOperation, adapterVersion, credentialSecret };
  }
  return null;
}
