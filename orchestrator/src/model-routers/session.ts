import { isDeepStrictEqual } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";

import { storedSettingsOf, type CustomConnectorSource, type IntegrationSecretJson } from "../connectors/registry.ts";
import { orgSecret } from "../control-plane/client.ts";
import type { IntegrationConnectionStore } from "../db/integration-connections.ts";
import { makeModelRouterStore, type ModelRouterStore, type RouterModelRow } from "../db/model-routers.ts";
import type { SessionRouteBinding } from "../db/session-routes.ts";
import { resolveIntegrationHost } from "../integrations/run-op.ts";
import { log as rootLog } from "../log.ts";
import {
  getModelRouterDefinition,
  isSessionIdentifier,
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
  if (modelId !== undefined && !isSessionIdentifier(modelId)) {
    throw new ConnectError("Select a nonempty model ID without leading or trailing spaces.", Code.InvalidArgument);
  }
  return { routerId, modelId };
}

// Change the revision when the deployment rules change.
const sessionPolicy = Object.freeze({
  revision: "session:v1",
  allowedRouters: Object.freeze(["openrouter"]),
  allowNativeProviders: true,
});

export interface SessionRouteRequest {
  routerId?: string;
  modelId?: string;
  harness: string;
  protocols: readonly string[];
  human: boolean;
  nativeModels: readonly { id: string; default: boolean }[];
  expectedRoute?: SessionRouteBinding;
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

export function savedRouteUnavailable(): ConnectError {
  return new ConnectError("The saved session route is no longer available.", Code.FailedPrecondition);
}

function checkExpectedRoute(binding: SessionRouteBinding, expected?: SessionRouteBinding): void {
  if (expected !== undefined && !isDeepStrictEqual(binding, expected)) throw savedRouteUnavailable();
}

function nativeModelId({ nativeModels, modelId, harness }: SessionRouteRequest): string | null {
  if (modelId === undefined) {
    const option = nativeModels.find((model) => model.default) ?? nativeModels[0];
    if (!option) return null;
    if (!isSessionIdentifier(option.id)) {
      throw new ConnectError("The harness has an invalid model ID.", Code.InvalidArgument);
    }
    return option.id;
  }
  if (isSessionIdentifier(modelId) && nativeModels.some((model) => model.id === modelId)) {
    return modelId;
  }
  throw new ConnectError(`model \`${modelId}\` is not valid for harness \`${harness}\``, Code.InvalidArgument);
}

/** A saved route can constrain a new authorization but cannot grant access. */
export async function resolveSessionRoute(
  request: SessionRouteRequest,
  deps: SessionRouteDeps,
): Promise<{ binding: SessionRouteBinding; route: CompiledSessionRoute | null }> {
  const { routerId, harness, protocols, human, expectedRoute } = request;
  if (!isSessionIdentifier(harness)) throw inconsistentRoute();
  const audience = human ? "human" : "programmatic";
  const common = {
    version: 1, operation: "session", harness, policyRevision: `${sessionPolicy.revision}:${audience}`,
  } as const;

  if (routerId === undefined) {
    if (!sessionPolicy.allowNativeProviders) {
      throw new ConnectError("Native providers are not permitted for sessions.", Code.PermissionDenied);
    }
    const binding = { ...common, kind: "native", modelId: nativeModelId(request) } satisfies SessionRouteBinding;
    checkExpectedRoute(binding, expectedRoute);
    return { binding, route: null };
  }

  const definition = getModelRouterDefinition(routerId);
  if (!definition) {
    throw new ConnectError(`model router \`${routerId}\` is not registered`, Code.InvalidArgument);
  }
  if (definition.id !== routerId) throw inconsistentRoute();
  if (!sessionPolicy.allowedRouters.includes(routerId)) {
    throw new ConnectError("This model router is not permitted for sessions.", Code.PermissionDenied);
  }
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
  if (!isSessionIdentifier(modelId)) throw new ConnectError("a routed launch requires a model", Code.InvalidArgument);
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

  const { protocol, basePath, credentialSecret, apiOperation, adapterVersion } = adapter;
  const configurationRevision = definition.catalog.configurationRevision(host);
  if (!isSessionIdentifier(configurationRevision)) throw inconsistentRoute();
  const binding = {
    ...common, kind: "routed", routerId, modelId, protocol, apiOperation, adapterVersion, configurationRevision,
  } satisfies SessionRouteBinding;
  checkExpectedRoute(binding, expectedRoute);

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
    { routerId, modelId, harness, principal: audience },
    "model router authorization passed",
  );
  return { binding, route };
}
