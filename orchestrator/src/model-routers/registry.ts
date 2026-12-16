export const ROUTER_PROTOCOLS = ["anthropic_messages", "openai_responses"] as const;
export type RouterProtocol = (typeof ROUTER_PROTOCOLS)[number];

export type RouterOperation = "session" | "generate_text" | "decide";

export interface SecretNameClient {
  listSecrets(req: Record<string, never>): Promise<{ secrets: Array<{ name: string }> }>;
}

export interface ModelRouterDefinition {
  id: string;
  label: string;
  description: string;
  operations: readonly RouterOperation[];
  credentialSecret?: string;
  setupUrl?: string;
  modelUrl?(modelId: string): string;
  checkReadiness(client: SecretNameClient): Promise<boolean>;
  protocols: Readonly<Partial<Record<RouterProtocol, { basePath: string }>>>;
  defaultModel: string;
  compileSession?(input: import("./session.ts").SessionRouteInput): import("./session.ts").CompiledSessionRoute;
  catalog: {
    provider: string;
    path: string;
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
    return secrets.some((secret) => secret.name === this.credentialSecret);
  },
  protocols: {
    anthropic_messages: { basePath: "/api" },
    openai_responses: { basePath: "/api/v1" },
  },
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
    path: "/api/v1/models/user?output_modalities=text&supported_parameters=tools&sort=newest",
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

// The coordinator trims names on write. A padded binding would target a different secret.
export function routerKeyName(router: ModelRouterDefinition): string | undefined {
  const name = router.credentialSecret;
  return name && name === name.trim() ? name : undefined;
}

export function selectRouterProtocol(
  router: ModelRouterDefinition,
  harnessProtocols: readonly string[],
): { protocol: RouterProtocol; basePath: string; credentialSecret: string } | null {
  const credentialSecret = routerKeyName(router);
  if (!router.operations.includes("session") || !credentialSecret) return null;
  for (const protocol of ROUTER_PROTOCOLS) {
    const adapter = router.protocols[protocol];
    if (adapter && harnessProtocols.includes(protocol)) {
      return { protocol, basePath: adapter.basePath, credentialSecret };
    }
  }
  return null;
}
