import { expect, spyOn, test } from "bun:test";

import type { ModelRouterStore, RouterModelInput } from "../db/model-routers.ts";
import type { InventoryKey, InventoryTarget } from "../db/router-inventory.ts";
import type { IntegrationOpResult, RunOpDeps } from "../integrations/run-op.ts";
import { log } from "../log.ts";
import {
  ModelRouterCatalogRefresher,
  refreshRouterCatalog,
  refreshRouterTextInventory,
  type RouterCatalogDeps,
} from "../model-routers/catalog.ts";
import * as registry from "../model-routers/registry.ts";

const router = registry.getModelRouterDefinition("openrouter")!;
const startedAt = new Date("2026-01-01T00:00:00Z");
const key = {
  routerId: "openrouter",
  configurationRevision: "openrouter:v1:us.openrouter.ai",
  operation: "generate_text",
};
const model = {
  id: "a/model",
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  supported_parameters: ["tools"],
  endpoints: ["/api/v1/chat/completions"],
};
const title = { ...model, id: "a/no-tools", supported_parameters: [] };

function page(data: unknown[], total_count = data.length, next: string | null = null): IntegrationOpResult {
  return {
    status: 200, contentType: "application/json", truncated: false,
    body: new TextEncoder().encode(JSON.stringify({ data, total_count, links: { next } })),
  };
}

const pages = [page([title], 2, "/api/v1/models?offset=1"), page([model], 2)];

function textFixture(responses = pages) {
  const textWrites: { key: InventoryKey; targets: readonly InventoryTarget[]; time: Date }[] = [];
  const textFailures: { key: InventoryKey; code: string; time: Date }[] = [];
  const textInventory: NonNullable<RouterCatalogDeps["textInventory"]> = {
    async publish(key, targets, time) { textWrites.push({ key, targets, time }); },
    async recordFailure(key, code, time) { textFailures.push({ key, code, time }); },
  };
  const settings = { api_host: "us.openrouter.ai" };
  const integration: RunOpDeps = {
    connectors: { list: async () => [] },
    settingsFor: async () => settings,
  };
  const paths: string[] = [];
  const fetch: NonNullable<RouterCatalogDeps["fetch"]> = async (provider, request) => {
    paths.push(request.path);
    if (provider !== "openrouter" || request.method !== "GET" || request.expectedHost !== "us.openrouter.ai") {
      throw new Error("unexpected catalog request");
    }
    const response = responses[paths.length - 1];
    if (!response) throw new Error("private-payload");
    return response;
  };
  const connection = { isCurrent: async () => true };
  const deps = { textInventory, connection, integration, fetch, now: () => startedAt };
  return { deps, settings, paths, textWrites, textFailures };
}

function fixture(responses = pages) {
  const text = textFixture(responses);
  const sessionWrites: RouterModelInput[][] = [];
  const sessionFailures: string[] = [];
  const store: ModelRouterStore = {
    listModels: async () => [],
    getModel: async () => null,
    getSyncState: async () => null,
    updatePolicy: async () => null,
    async replaceCatalog(_, rows, time) {
      expect(time).toEqual(startedAt);
      sessionWrites.push(rows);
      return { markedUnavailable: 0 };
    },
    async recordFailure(_, message) { sessionFailures.push(message); },
  };
  return { ...text, sessionWrites, sessionFailures, deps: { ...text.deps, store } };
}

test("one scheduled scan writes different views from one GET sequence", async () => {
  const { deps, paths, sessionWrites, textWrites } = fixture();
  const check = spyOn(router, "checkReadiness").mockResolvedValue(deps.connection);
  const current = spyOn(deps.connection, "isCurrent");
  const now = spyOn(deps, "now");
  try {
    await new ModelRouterCatalogRefresher(deps).runOnce();
    expect(check).toHaveBeenCalledTimes(1);
    expect(now).toHaveBeenCalledTimes(1);
    expect(current).toHaveBeenCalledTimes(1);
    expect(paths).toHaveLength(2);
    expect(sessionWrites.map(rows => rows.map(m => m.modelId))).toEqual([["a/model"]]);
    expect(textWrites).toHaveLength(1);
    expect(textWrites[0].key).toEqual(key);
    expect(textWrites[0].targets.map(m => m.id)).toEqual(["a/no-tools", "a/model"]);
    expect(textWrites[0].time).toEqual(startedAt);
  } finally {
    check.mockRestore();
    current.mockRestore();
    now.mockRestore();
  }
});

test("a text-only refresh needs no session store", async () => {
  const { deps, textWrites } = textFixture([page([title])]);
  await refreshRouterTextInventory(router.id, deps);
  expect(textWrites).toHaveLength(1);
  expect(textWrites[0].targets.map(m => m.id)).toEqual(["a/no-tools"]);
});

test("manual session refresh keeps the session counts and skips text publication", async () => {
  const { deps, sessionWrites, textWrites } = fixture();
  const { store, connection, integration, fetch, now } = deps;
  const result = await refreshRouterCatalog(router.id, { store, connection, integration, fetch, now });
  expect(result).toEqual({ discovered: 1, available: 1, markedUnavailable: 0 });
  expect(sessionWrites).toHaveLength(1);
  expect(textWrites).toEqual([]);
});

test.each(["projection", "write"])("a failed text %s leaves the session result intact", async failure => {
  const writeFailed = failure === "write";
  const data = writeFailed ? model : { ...model, endpoints: undefined };
  const { deps, sessionWrites, sessionFailures, textWrites, textFailures } = fixture([page([data])]);
  if (writeFailed) deps.textInventory.publish = async () => { throw new Error("private-payload"); };
  const result = await refreshRouterCatalog(router.id, deps);
  expect(result.available).toBe(1);
  expect(sessionWrites).toHaveLength(1);
  expect(sessionFailures).toEqual([]);
  expect(textWrites).toEqual([]);
  expect(textFailures.map(f => f.code)).toEqual([writeFailed ? "inventory_write_failed" : "invalid_text_metadata"]);
});

test.each(["projection", "write"])("a failed session %s permits a complete text set", async failure => {
  const data = failure === "projection" ? [title] : [title, model];
  const { deps, sessionWrites, sessionFailures, textWrites, textFailures } = fixture([page(data)]);
  if (failure === "write") deps.store.replaceCatalog = async () => { throw new Error("private-payload"); };
  await expect(refreshRouterCatalog(router.id, deps)).rejects.toThrow();
  expect(sessionWrites).toEqual([]);
  expect(sessionFailures).toHaveLength(1);
  expect(sessionFailures[0]).not.toContain("private-payload");
  expect(textFailures).toEqual([]);
  expect(textWrites[0].targets.map(m => m.id)).toEqual(data.map(m => m.id));
});

test.each(["second page", "host", "key"])("a failed %s check stops both writes", async failure => {
  const { deps, settings, paths, sessionWrites, textWrites, sessionFailures, textFailures } =
    fixture(failure === "second page" ? pages.slice(0, 1) : pages);
  deps.connection.isCurrent = async () => {
    if (failure === "host") settings.api_host = "eu.openrouter.ai";
    return failure !== "key";
  };
  await expect(refreshRouterCatalog(router.id, deps)).rejects.toThrow();
  expect(paths).toHaveLength(2);
  expect(textFailures).toEqual([{ key, code: "discovery_failed", time: startedAt }]);
  expect(sessionFailures).toHaveLength(1);
  expect(sessionFailures[0]).not.toContain("private-payload");
  expect([...sessionWrites, ...textWrites]).toEqual([]);
});

test("a failed initial host lookup cannot select an inventory revision", async () => {
  const { deps, paths, sessionFailures, textWrites, textFailures } = fixture();
  deps.integration.settingsFor = async () => { throw new Error("private-payload"); };
  await expect(refreshRouterCatalog(router.id, deps)).rejects.toThrow("could not resolve");
  expect(sessionFailures).toHaveLength(1);
  expect([...paths, ...textWrites, ...textFailures]).toEqual([]);
});

test("a disconnected router skips both inventories", async () => {
  const { deps, paths, sessionWrites, textWrites, sessionFailures, textFailures } = fixture();
  const check = spyOn(router, "checkReadiness").mockResolvedValue(null);
  try {
    await new ModelRouterCatalogRefresher(deps).runOnce();
    expect(paths).toEqual([]);
    expect([...sessionWrites, ...textWrites, ...sessionFailures, ...textFailures]).toEqual([]);
  } finally {
    check.mockRestore();
  }
});

test("a router without text support skips scheduled text writes and rejects direct requests", async () => {
  const { deps, paths, sessionWrites, textWrites, textFailures } = fixture();
  const unsupported: registry.ModelRouterDefinition = {
    ...router, id: "fixture", operations: ["session"], checkReadiness: async () => deps.connection,
  };
  const list = spyOn(registry, "listModelRouterDefinitions").mockReturnValue([unsupported]);
  const get = spyOn(registry, "getModelRouterDefinition").mockReturnValue(unsupported);
  try {
    await expect(refreshRouterTextInventory(unsupported.id, deps)).rejects.toThrow();
    expect(paths).toEqual([]);
    await new ModelRouterCatalogRefresher(deps).runOnce();
    expect(sessionWrites).toHaveLength(1);
    expect([...textWrites, ...textFailures]).toEqual([]);
  } finally {
    get.mockRestore();
    list.mockRestore();
  }
});

test("a missing text projection is an operation failure", async () => {
  const { deps, sessionWrites, textWrites, textFailures } = fixture();
  const discover = router.catalog.discover;
  const stub = spyOn(router.catalog, "discover").mockImplementation(async get => {
    const { sessions } = await discover(get);
    return { sessions };
  });
  try {
    await refreshRouterCatalog(router.id, deps);
    expect(sessionWrites).toHaveLength(1);
    expect(textWrites).toEqual([]);
    expect(textFailures.map(f => f.code)).toEqual(["invalid_text_metadata"]);
  } finally {
    stub.mockRestore();
  }
});

test("a failed text error record cannot expose details or replace the session outcome", async () => {
  const { deps, sessionFailures } = fixture([page([model]), page([model])]);
  deps.textInventory.publish = async () => { throw new Error("private-payload"); };
  deps.textInventory.recordFailure = async () => { throw new Error("private-database"); };
  const warn = spyOn(log, "warn");
  try {
    await expect(refreshRouterTextInventory(router.id, deps)).rejects.toThrow("inventory_write_failed");
    expect((await refreshRouterCatalog(router.id, deps)).available).toBe(1);
    expect(sessionFailures).toEqual([]);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-");
  } finally {
    warn.mockRestore();
  }
});

test("a slow text write does not delay the session failure, but the refresh waits for both", async () => {
  const { deps, sessionFailures } = fixture([page([title])]);
  const writing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  deps.textInventory.publish = async () => {
    writing.resolve();
    await finish.promise;
  };
  let completed = false;
  const refresh = refreshRouterCatalog(router.id, deps).catch(error => error).finally(() => { completed = true; });
  try {
    await writing.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sessionFailures).toHaveLength(1);
    expect(completed).toBe(false);
  } finally {
    finish.resolve();
    expect(await refresh).toBeInstanceOf(Error);
  }
});

test("a failed session error record cannot replace a safe discovery error", async () => {
  const { deps, textFailures } = fixture([]);
  deps.store.recordFailure = async () => { throw new Error("private-database"); };
  await expect(refreshRouterCatalog(router.id, deps)).rejects.toThrow("catalog request failed");
  expect(textFailures).toEqual([{ key, code: "discovery_failed", time: startedAt }]);
});
