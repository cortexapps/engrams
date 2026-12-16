import type { ModelRouterStore } from "../db/model-routers.ts";
import type { InventoryTarget, makeRouterInventoryStore } from "../db/router-inventory.ts";
import {
  IntegrationHostChangedError,
  resolveIntegrationHost,
  runIntegrationOp,
  type RunOpDeps,
} from "../integrations/run-op.ts";
import { errorMessage, log } from "../log.ts";
import {
  getModelRouterDefinition,
  listModelRouterDefinitions,
  type ModelRouterDefinition,
  type RouterConnection,
  type RouterDiscovery,
} from "./registry.ts";
import { getRouterConnection } from "./connected.ts";

export interface RouterCatalogRefreshResult {
  discovered: number;
  available: number;
  markedUnavailable: number;
}

type TextWriter = Pick<ReturnType<typeof makeRouterInventoryStore>, "publish" | "recordFailure">;

export interface RouterCatalogDeps {
  store: ModelRouterStore;
  textInventory?: TextWriter;
  now?: () => Date;
  fetch?: typeof runIntegrationOp;
  integration?: RunOpDeps;
}

type DiscoveryDeps = Omit<RouterCatalogDeps, "store" | "textInventory"> & { connection: RouterConnection };

function getRouter(routerId: string) {
  const router = getModelRouterDefinition(routerId);
  if (!router) throw new Error(`unknown model router "${routerId}"`);
  return router;
}

function resolveHost(provider: string, integration?: RunOpDeps) {
  return resolveIntegrationHost(provider, integration).catch(() => {
    throw new Error("could not resolve the catalog host");
  });
}

async function discover(
  { catalog }: ModelRouterDefinition,
  expectedHost: string,
  { integration, connection, fetch = runIntegrationOp }: DiscoveryDeps,
): Promise<RouterDiscovery> {
  const { provider } = catalog;
  let pages = 0;
  const discovery = await catalog.discover(async path => {
    pages++;
    try {
      return await fetch(provider, { method: "GET", path, expectedHost }, integration);
    } catch (error) {
      if (error instanceof IntegrationHostChangedError) throw new Error("catalog host changed");
      throw new Error("catalog request failed");
    }
  });
  // The coordinator resolves the saved key separately for each request.
  if (pages > 1 && !(await connection.isCurrent().catch(() => false))) {
    throw new Error("could not verify the same connection across catalog pages");
  }
  if ((await resolveHost(provider, integration)) !== expectedHost) throw new Error("catalog host changed");
  return discovery;
}

interface RefreshAttempt {
  router: ModelRouterDefinition;
  startedAt: Date;
  expectedHost: string;
  discovery: Promise<RouterDiscovery>;
}

async function beginRefresh(router: ModelRouterDefinition, deps: DiscoveryDeps, startedAt: Date): Promise<RefreshAttempt> {
  const expectedHost = await resolveHost(router.catalog.provider, deps.integration);
  return { router, startedAt, expectedHost, discovery: discover(router, expectedHost, deps) };
}

async function publishText(
  { router, startedAt, expectedHost, discovery }: RefreshAttempt,
  writer: TextWriter,
): Promise<void> {
  const key = {
    routerId: router.id,
    configurationRevision: router.catalog.configurationRevision(expectedHost),
    operation: "generate_text",
  };
  async function fail(code: "discovery_failed" | "invalid_text_metadata" | "inventory_write_failed"): Promise<never> {
    try {
      await writer.recordFailure(key, code, startedAt);
    } catch {
      log.warn({ routerId: router.id, code }, "could not record the text inventory failure");
    }
    log.warn({ routerId: router.id, code }, "model router text inventory refresh failed");
    throw new Error(code);
  }

  const view = await discovery.catch(() => fail("discovery_failed"));
  if (!view.generateText) return fail("invalid_text_metadata");
  let targets: InventoryTarget[];
  try {
    targets = view.generateText();
  } catch {
    return fail("invalid_text_metadata");
  }
  try {
    await writer.publish(key, targets, startedAt);
  } catch {
    return fail("inventory_write_failed");
  }
}

export async function refreshRouterTextInventory(
  routerId: string,
  deps: DiscoveryDeps & { textInventory: TextWriter },
): Promise<void> {
  const router = getRouter(routerId);
  if (!router.operations.includes("generate_text")) throw new Error("router does not support text generation");
  const attempt = await beginRefresh(router, deps, deps.now?.() ?? new Date());
  await publishText(attempt, deps.textInventory);
}

async function publishSessions(
  { router: { id: routerId }, discovery, startedAt }: RefreshAttempt,
  store: ModelRouterStore,
): Promise<RouterCatalogRefreshResult> {
  const models = (await discovery).sessions();
  const { markedUnavailable } = await store.replaceCatalog(routerId, models, startedAt).catch(() => {
    throw new Error("could not save the catalog");
  });
  log.info({ routerId, discovered: models.length, markedUnavailable }, "model router catalog refreshed");
  return { discovered: models.length, available: models.length, markedUnavailable };
}

export async function refreshRouterCatalog(
  routerId: string,
  deps: RouterCatalogDeps & { connection: RouterConnection },
): Promise<RouterCatalogRefreshResult> {
  const router = getRouter(routerId);
  const startedAt = deps.now?.() ?? new Date();
  const attempt = beginRefresh(router, deps, startedAt);
  const sessions = attempt.then(scan => publishSessions(scan, deps.store)).catch(async error => {
    const message = errorMessage(error);
    try {
      await deps.store.recordFailure(routerId, message, startedAt);
    } catch {
      log.warn({ routerId }, "could not record the session catalog failure");
    }
    log.warn({ routerId, err: message }, "model router catalog refresh failed");
    throw error;
  });
  const { textInventory } = deps;
  if (!textInventory || !router.operations.includes("generate_text")) return sessions;
  const text = attempt.then(scan => publishText(scan, textInventory));
  const [result] = await Promise.allSettled([sessions, text]);
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

export class ModelRouterCatalogRefresher {
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: RouterCatalogDeps) {}

  async runOnce(): Promise<void> {
    await Promise.allSettled(
      listModelRouterDefinitions().map(async (router) => {
        const connection = await getRouterConnection(router.id);
        if (!connection) return;
        return refreshRouterCatalog(router.id, { ...this.deps, connection });
      }),
    );
  }

  start(): void {
    // Catalog availability must not delay readiness. The seeded or stale cache
    // remains usable while the first refresh runs.
    void this.runOnce();
    const interval = Math.min(
      ...listModelRouterDefinitions().map((router) => router.catalog.refreshIntervalMs),
    );
    this.#timer = setInterval(() => void this.runOnce(), interval);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
