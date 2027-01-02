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
  store: Pick<ModelRouterStore, "replaceCatalog" | "recordFailure">;
  textInventory?: TextWriter;
  now?: () => Date;
  fetch?: typeof runIntegrationOp;
  integration?: RunOpDeps;
}

type RefreshDeps = RouterCatalogDeps & { connection: RouterConnection };

function resolveHost(provider: string, integration?: RunOpDeps) {
  return resolveIntegrationHost(provider, integration).catch(() => {
    throw new Error("could not resolve the catalog host");
  });
}

async function discover(
  { catalog }: ModelRouterDefinition,
  expectedHost: string,
  { integration, connection, fetch = runIntegrationOp }: RefreshDeps,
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

async function publishText(
  router: ModelRouterDefinition,
  host: Promise<string>,
  discovery: Promise<RouterDiscovery>,
  writer: TextWriter,
  startedAt: Date,
): Promise<void> {
  const view = await discovery.catch(() => null);
  const key = {
    routerId: router.id,
    configurationRevision: router.catalog.configurationRevision(await host),
    operation: "generate_text",
  };
  async function fail(code: "discovery_failed" | "invalid_text_metadata" | "inventory_write_failed") {
    // Provider and database exceptions can contain private values.
    log.warn({ routerId: router.id, code }, "model router text inventory refresh failed");
    try {
      await writer.recordFailure(key, code, startedAt);
    } catch {
      log.warn({ routerId: router.id, code }, "could not record the text inventory failure");
    }
    throw new Error(code);
  }

  if (!view) return fail("discovery_failed");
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

export async function refreshRouterCatalog(
  router: ModelRouterDefinition,
  deps: RefreshDeps,
): Promise<RouterCatalogRefreshResult> {
  const { id: routerId, operations } = router;
  const { store } = deps;
  const sessions = operations.includes("session");
  const textInventory = operations.includes("generate_text") && deps.textInventory;
  if (!sessions && !textInventory) throw new Error("router has no catalog to refresh");
  const startedAt = deps.now?.() ?? new Date();
  const host = resolveHost(router.catalog.provider, deps.integration);
  const discovery = host.then((expectedHost) => discover(router, expectedHost, deps));

  async function publishSessions(): Promise<RouterCatalogRefreshResult> {
    try {
      const models = (await discovery).sessions();
      let markedUnavailable: number;
      try {
        ({ markedUnavailable } = await store.replaceCatalog(routerId, models, startedAt));
      } catch {
        throw new Error("could not save the catalog");
      }
      log.info({ routerId, discovered: models.length, markedUnavailable }, "model router catalog refreshed");
      return { discovered: models.length, available: models.length, markedUnavailable };
    } catch (error) {
      const message = errorMessage(error);
      log.warn({ routerId, err: message }, "model router catalog refresh failed");
      try {
        await store.recordFailure(routerId, message, startedAt);
      } catch {
        log.warn({ routerId }, "could not record the session catalog failure");
      }
      throw error;
    }
  }

  if (!textInventory) return publishSessions();
  const text = publishText(router, host, discovery, textInventory, startedAt);
  if (!sessions) {
    await text;
    return { discovered: 0, available: 0, markedUnavailable: 0 };
  }
  // Each operation records its own result even if the other fails or stalls.
  const [result] = await Promise.allSettled([publishSessions(), text]);
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

export class ModelRouterCatalogRefresher {
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: RouterCatalogDeps) {}

  async runOnce(): Promise<void> {
    await Promise.allSettled(
      listModelRouterDefinitions().map(async (router) => {
        const connection = await getRouterConnection(router);
        if (!connection) return;
        return refreshRouterCatalog(router, { ...this.deps, connection });
      }),
    );
  }

  start(): void {
    // The cached catalog stays available during the first refresh.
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
