import { resolveIntegrationHost, type RunOpDeps } from "../integrations/run-op.ts";
import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";

import { getDb } from "../db/client.ts";
import {
  makeModelRouterStore,
  type ModelRouterStore,
  type RouterModelAudience as StoreAudience,
  type RouterModelRow,
} from "../db/model-routers.ts";
import { getSessionFromHeaders } from "../auth/session.ts";
import { orgSecret as defaultOrgSecret } from "../control-plane/client.ts";
import {
  ModelRouterService,
  RouterModelAudience,
  type ModelRouterCapabilities,
} from "../gen/engram/app/v1/model_router_pb.ts";
import { supportedOperations } from "../model-routers/operations.ts";
import { refreshRouterCatalog } from "../model-routers/catalog.ts";
import {
  getModelRouterDefinition,
  listModelRouterDefinitions,
  ROUTER_PROTOCOLS,
  routerKeyName,
  type SecretNameClient,
  type ModelRouterDefinition,
} from "../model-routers/registry.ts";
import { requireAdmin, requireUser, type GetSession } from "./require.ts";

export interface ModelRouterServiceDeps {
  getSession?: GetSession;
  integration?: RunOpDeps;
  store?: ModelRouterStore;
  orgSecret?: SecretNameClient;
  refresh?: typeof refreshRouterCatalog;
}

function setupFor(definition: ModelRouterDefinition): ModelRouterCapabilities["setup"] {
  const keyName = routerKeyName(definition);
  if (keyName) return { case: "apiKeySecret", value: keyName };
  if (definition.setupUrl) return { case: "setupUrl", value: definition.setupUrl };
  return { case: undefined };
}

function modelToProto(row: RouterModelRow, definition: ModelRouterDefinition) {
  return {
    routerId: row.routerId,
    id: row.modelId,
    canonicalSlug: row.canonicalSlug,
    name: row.name,
    author: row.author ?? undefined,
    description: row.description ?? undefined,
    contextLength: BigInt(row.contextLength),
    promptPrice: row.promptPrice ?? undefined,
    completionPrice: row.completionPrice ?? undefined,
    inputModalities: row.inputModalities,
    outputModalities: row.outputModalities,
    supportedParameters: row.supportedParameters,
    huggingFaceId: row.huggingFaceId ?? undefined,
    available: row.available,
    enabled: row.enabled,
    userEnabled: row.userEnabled,
    upstreamUrl: definition.modelUrl?.(row.modelId) ?? "",
    updatedAt: row.updatedAt.toISOString(),
    supportsReasoning:
      row.supportedParameters.includes("reasoning") ||
      row.supportedParameters.includes("reasoning_effort"),
  };
}

export function registerModelRouters(router: ConnectRouter, deps?: ModelRouterServiceDeps): void {
  const getSession = deps?.getSession ?? getSessionFromHeaders;
  const store = deps?.store ?? makeModelRouterStore(getDb());
  const secrets = deps?.orgSecret ?? defaultOrgSecret;
  const refresh = deps?.refresh ?? refreshRouterCatalog;

  router.service(ModelRouterService, {
    async listModelRouters(_req, ctx) {
      const user = await requireUser(ctx, getSession);
      const isAdmin = user.role === "admin";
      const routers = await Promise.all(
        listModelRouterDefinitions().map(async (definition) => {
          const credentialConfigured = (await definition.checkReadiness(secrets)) !== null;
          if (!isAdmin && !credentialConfigured) return null;

          const [models, state, host] = await Promise.all([
            store.listModels(definition.id, "admin"),
            store.getSyncState(definition.id),
            resolveIntegrationHost(definition.catalog.provider, deps?.integration),
          ]);
          const setup = isAdmin ? setupFor(definition) : undefined;
          return {
            id: definition.id,
            label: definition.label,
            description: definition.description,
            protocols: ROUTER_PROTOCOLS.filter((protocol) => definition.protocols[protocol]),
            credentialSecret: setup?.case === "apiKeySecret" ? setup.value : "",
            capabilities: { operations: supportedOperations(definition), setup },
            egressHosts: [host],
            credentialConfigured,
            lastSuccessfulSyncAt: state?.lastSuccessfulSyncAt?.toISOString(),
            lastSyncError: isAdmin ? state?.lastError ?? undefined : undefined,
            modelCount: models.length,
            availableModelCount: models.filter((model) => model.available).length,
            enabledModelCount: models.filter((model) => model.enabled).length,
            defaultModel: definition.defaultModel,
          };
        }),
      );
      return { routers: routers.filter((router) => router !== null) };
    },

    async listRouterModels(req, ctx) {
      const user = await requireUser(ctx, getSession);
      const definition = getModelRouterDefinition(req.routerId);
      if (!definition) {
        throw new ConnectError("model router not found", Code.NotFound);
      }
      // A cached router ID gives no access after key removal.
      if (user.role !== "admin" && !(await definition.checkReadiness(secrets))) {
        throw new ConnectError("model router not found", Code.NotFound);
      }
      let audience: StoreAudience;
      switch (req.audience) {
        case RouterModelAudience.ADMIN_CATALOG:
          if (user.role !== "admin") throw new ConnectError("forbidden", Code.PermissionDenied);
          audience = "admin";
          break;
        case RouterModelAudience.PROGRAMMATIC:
          if (user.role !== "admin") throw new ConnectError("forbidden", Code.PermissionDenied);
          audience = "programmatic";
          break;
        case RouterModelAudience.UNSPECIFIED:
        case RouterModelAudience.USER:
          audience = "user";
          break;
        default:
          throw new ConnectError("invalid audience", Code.InvalidArgument);
      }
      const rows = await store.listModels(req.routerId, audience, req.search);
      return { models: rows.map((row) => modelToProto(row, definition)) };
    },

    async refreshRouterModels(req, ctx) {
      await requireAdmin(ctx, getSession);
      const definition = getModelRouterDefinition(req.routerId);
      if (!definition) {
        throw new ConnectError("model router not found", Code.NotFound);
      }
      const connection = await definition.checkReadiness(secrets);
      if (!connection) {
        throw new ConnectError(
          routerKeyName(definition)
            ? `save the ${definition.label} key first — the catalog cannot be fetched without it`
            : `configure ${definition.label} before refreshing the catalog`,
          Code.FailedPrecondition,
        );
      }
      try {
        return await refresh(req.routerId, { store, connection, integration: deps?.integration });
      } catch (error) {
        throw new ConnectError(
          `router catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`,
          Code.Unavailable,
        );
      }
    },

    async updateRouterModelPolicy(req, ctx) {
      await requireAdmin(ctx, getSession);
      if (req.userEnabled && !req.enabled) {
        throw new ConnectError("available to users requires enabled", Code.InvalidArgument);
      }
      const definition = getModelRouterDefinition(req.routerId);
      if (!definition) throw new ConnectError("model router not found", Code.NotFound);
      const model = await store.updatePolicy(req.routerId, req.modelId, req.enabled, req.userEnabled);
      if (!model) throw new ConnectError("router model not found", Code.NotFound);
      return { model: modelToProto(model, definition) };
    },
  });
}
