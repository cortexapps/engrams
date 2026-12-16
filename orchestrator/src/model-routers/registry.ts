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

export function selectRouterProtocol(
  router: ModelRouterDefinition,
  harnessProtocols: readonly string[],
): { protocol: RouterProtocol; basePath: string; credentialSecret: string } | null {
  if (!router.operations.includes("session") || !router.credentialSecret) return null;
  for (const protocol of ROUTER_PROTOCOLS) {
    const adapter = router.protocols[protocol];
    if (adapter && harnessProtocols.includes(protocol)) {
      return { protocol, basePath: adapter.basePath, credentialSecret: router.credentialSecret };
    }
  }
  return null;
}
