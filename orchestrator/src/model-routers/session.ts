import { isDeepStrictEqual } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";

import { storedSettingsOf, type CustomConnectorSource, type IntegrationSecretJson } from "../connectors/registry.ts";
import { orgSecret } from "../control-plane/client.ts";
import type { IntegrationConnectionStore } from "../db/integration-connections.ts";
import { makeModelRouterStore, type ModelRouterStore, type RouterModelRow } from "../db/model-routers.ts";
import { resolveIntegrationHost } from "../integrations/run-op.ts";
import { log as rootLog } from "../log.ts";
import {
  getModelRouterDefinition,
  selectRouterProtocol,
  type RouterProtocol,
  type SecretNameClient,
} from "./registry.ts";

const log = rootLog.child({ component: "task" });

/** An omitted router inherits the profile route. An empty router selects native login. */
export function normalizeSessionSelection(
  profile: { modelRouter?: string | null; model?: string | null },
  overrides: { modelRouter?: string; model?: string },
): { routerId: string | undefined; modelId: string | undefined } {
  const profileRouter = profile.modelRouter || undefined;
  const routerId = (overrides.modelRouter ?? profileRouter) || undefined;
  if (routerId !== profileRouter && overrides.model === undefined) {
    if (routerId && profile.model != null) {
      throw new ConnectError("Select a model when you change the model router.", Code.InvalidArgument);
    }
    return { routerId, modelId: undefined };
  }

  const modelId = overrides.model ?? profile.model ?? undefined;
  if (modelId !== undefined && (!modelId || modelId !== modelId.trim())) {
    throw new ConnectError("Select a nonempty model ID without leading or trailing spaces.", Code.InvalidArgument);
  }
  return { routerId, modelId };
}

export interface SessionRouteRequest {
  routerId: string;
  modelId?: string;
  harness: string;
  protocols: readonly string[];
  human: boolean;
}

export interface SessionRouteDeps {
  connectors: CustomConnectorSource;
  connections: IntegrationConnectionStore;
  modelRouters?: ModelRouterStore;
  orgSecret?: SecretNameClient;
}

export interface SessionRouteInput {
  routerId: string;
  modelId: string;
  host: string;
  protocol: RouterProtocol;
  basePath: string;
  credentialSecret: string;
  model: RouterModelRow;
}

export interface CompiledSessionRoute {
  routerId: string;
  modelId: string;
  host: string;
  protocol: RouterProtocol;
  supportsEffort: boolean;
  harnessEnv: {
    ENGRAM_MODEL_ROUTER_ID: string;
    ENGRAM_MODEL_ROUTER_MODEL: string;
    ENGRAM_MODEL_ROUTER_BASE_URL: string;
    ENGRAM_MODEL_ROUTER_PROTOCOL: RouterProtocol;
    ENGRAM_MODEL_ROUTER_PRICING?: string;
  };
  grant: IntegrationSecretJson;
}

const routerKeyEnv = "ENGRAM_MODEL_ROUTER_API_KEY";
const routerOutputs = [
  "ENGRAM_MODEL_ROUTER_ID",
  "ENGRAM_MODEL_ROUTER_PROTOCOL",
  "ENGRAM_MODEL_ROUTER_MODEL",
  "ENGRAM_MODEL_ROUTER_BASE_URL",
  "ENGRAM_MODEL_ROUTER_PRICING",
] as const satisfies readonly (keyof CompiledSessionRoute["harnessEnv"])[];

export function isRouterEnv(name: string): boolean {
  return name === routerKeyEnv || routerOutputs.some((output) => output === name);
}

/** Only the coordinator can set the broker placeholder. Native login has no route fields. */
export function applySessionRoute(harness: Record<string, string>, route: CompiledSessionRoute | null): void {
  delete harness[routerKeyEnv];
  for (const name of routerOutputs) {
    const value = route?.harnessEnv[name];
    if (value === undefined) delete harness[name];
    else harness[name] = value;
  }
}

function inconsistentRoute(): ConnectError {
  return new ConnectError("model router returned an inconsistent session configuration", Code.FailedPrecondition);
}

/** Authorize one catalog entry before the router builds its session settings. */
export async function resolveSessionRoute(
  request: SessionRouteRequest,
  deps: SessionRouteDeps,
): Promise<CompiledSessionRoute> {
  const { routerId, harness, protocols, human } = request;
  const definition = getModelRouterDefinition(routerId);
  if (!definition) {
    throw new ConnectError(`model router \`${routerId}\` is not registered`, Code.InvalidArgument);
  }
  if (definition.id !== routerId) throw inconsistentRoute();
  const adapter = selectRouterProtocol(definition, protocols);
  if (!adapter || !definition.compileSession) {
    throw new ConnectError(
      `harness \`${harness}\` has no protocol adapter for model router \`${routerId}\``,
      Code.FailedPrecondition,
    );
  }
  const host = await resolveIntegrationHost(definition.catalog.provider, {
    connectors: deps.connectors,
    settingsFor: async (provider) =>
      storedSettingsOf((await deps.connections.getDefault(provider))?.config),
  });
  const modelId = request.modelId ?? definition.defaultModel;
  if (!modelId) throw new ConnectError("a routed launch requires a model", Code.InvalidArgument);
  const [model, ready] = await Promise.all([
    (deps.modelRouters ?? makeModelRouterStore()).getModel(routerId, modelId),
    definition.checkReadiness(deps.orgSecret ?? orgSecret),
  ]);
  if (model && (model.routerId !== routerId || model.modelId !== modelId)) throw inconsistentRoute();
  if (!model?.available) {
    throw new ConnectError(`router model \`${modelId}\` is unavailable`, Code.FailedPrecondition);
  }
  if (!model.enabled || (human && !model.userEnabled)) {
    log.warn({ routerId, modelId, human }, "model router policy rejected launch");
    throw new ConnectError(`router model \`${modelId}\` is not enabled for this principal`, Code.PermissionDenied);
  }
  if (!ready) {
    throw new ConnectError(
      `${definition.label} is not connected. Ask an administrator to configure it in Settings.`,
      Code.FailedPrecondition,
    );
  }

  const { protocol, basePath, credentialSecret } = adapter;
  const route = definition.compileSession({ routerId, modelId, host, protocol, basePath, credentialSecret, model });
  const env = route.harnessEnv;
  if (
    route.routerId !== routerId ||
    route.modelId !== modelId ||
    route.host !== host ||
    route.protocol !== protocol ||
    env.ENGRAM_MODEL_ROUTER_ID !== routerId ||
    env.ENGRAM_MODEL_ROUTER_MODEL !== modelId ||
    env.ENGRAM_MODEL_ROUTER_PROTOCOL !== protocol ||
    env.ENGRAM_MODEL_ROUTER_BASE_URL !== `https://${host}${basePath}` ||
    !isDeepStrictEqual(route.grant, {
      secret_ref: credentialSecret,
      env_var: routerKeyEnv,
      mode: "broker",
      allow_hosts: [host],
      allow_host_patterns: [],
    })
  ) {
    throw inconsistentRoute();
  }
  log.info(
    { routerId, modelId, harness, principal: human ? "human" : "programmatic" },
    "model router launch accepted",
  );
  return route;
}
