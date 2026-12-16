import type { ModelRouterStore } from "../db/model-routers.ts";
import {
  IntegrationHostChangedError,
  resolveIntegrationHost,
  runIntegrationOp,
  type RunOpDeps,
} from "../integrations/run-op.ts";
import { errorMessage, log } from "../log.ts";
import { getModelRouterDefinition, listModelRouterDefinitions } from "./registry.ts";
import { isRouterConnected } from "./connected.ts";

export interface RouterCatalogRefreshResult {
  discovered: number;
  available: number;
  markedUnavailable: number;
}

export interface RouterCatalogDeps {
  store: ModelRouterStore;
  now?: () => Date;
  fetch?: typeof runIntegrationOp;
  integration?: RunOpDeps;
}

export async function refreshRouterCatalog(
  routerId: string,
  deps: RouterCatalogDeps,
): Promise<RouterCatalogRefreshResult> {
  const router = getModelRouterDefinition(routerId);
  if (!router) throw new Error(`unknown model router "${routerId}"`);
  const now = (deps.now ?? (() => new Date()))();
  try {
    const { provider } = router.catalog;
    const resolveHost = () => resolveIntegrationHost(provider, deps.integration).catch(() => {
      throw new Error("could not resolve the catalog host");
    });
    const expectedHost = await resolveHost();
    const fetch = deps.fetch ?? runIntegrationOp;
    const models = await router.catalog.discoverSessions(async (path) => {
      try {
        return await fetch(provider, { method: "GET", path, expectedHost }, deps.integration);
      } catch (error) {
        if (error instanceof IntegrationHostChangedError) throw new Error("catalog host changed");
        throw new Error("catalog request failed");
      }
    });
    if ((await resolveHost()) !== expectedHost) throw new Error("catalog host changed");
    const { markedUnavailable } = await deps.store.replaceCatalog(routerId, models, now).catch(() => {
      throw new Error("could not save the catalog");
    });
    log.info(
      { routerId, discovered: models.length, markedUnavailable },
      "model router catalog refreshed",
    );
    return { discovered: models.length, available: models.length, markedUnavailable };
  } catch (error) {
    const message = errorMessage(error);
    await deps.store.recordFailure(routerId, message, now);
    log.warn({ routerId, err: message }, "model router catalog refresh failed; using stale cache");
    throw error;
  }
}

export class ModelRouterCatalogRefresher {
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: RouterCatalogDeps) {}

  async runOnce(): Promise<void> {
    await Promise.allSettled(
      listModelRouterDefinitions().map(async (router) => {
        if (!(await isRouterConnected(router.id))) return;
        return refreshRouterCatalog(router.id, this.deps);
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
