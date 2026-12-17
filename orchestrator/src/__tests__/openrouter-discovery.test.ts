import { create } from "@bufbuild/protobuf";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { describe, expect, spyOn, test } from "bun:test";

import { orgSecret } from "../control-plane/client.ts";
import type { ModelRouterStore, RouterModelInput } from "../db/model-routers.ts";
import { RunIntegrationOpResponseSchema } from "../gen/engram/app/v1/integration_op_pb.ts";
import { ModelRouterService } from "../gen/engram/app/v1/model_router_pb.ts";
import { ListSecretsResponseSchema } from "../gen/engram/app/v1/org_secret_pb.ts";
import type { IntegrationOpResult, RunOpDeps } from "../integrations/run-op.ts";
import { ModelRouterCatalogRefresher, refreshRouterCatalog } from "../model-routers/catalog.ts";
import { discoverOpenRouter, discoverOpenRouterModels } from "../model-routers/openrouter.ts";
import { getModelRouterDefinition } from "../model-routers/registry.ts";
import { registerModelRouters } from "../rpc/model-routers.ts";

const model = {
  id: "a/model",
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  supported_parameters: ["tools", "reasoning"],
  context_length: null,
};
const noTools = { ...model, id: "a/no-tools", supported_parameters: [] };
const next = "/api/v1/models?offset=500&limit=500";

function response(value: unknown): IntegrationOpResult {
  return {
    status: 200, contentType: "application/json", truncated: false,
    body: new TextEncoder().encode(JSON.stringify(value)),
  };
}

function page(data: unknown[], total_count = data.length, link: string | null = null) {
  return response({ data, total_count, links: { next: link } });
}

function discovery(pages = [
  page([noTools], 4, next),
  page([
    model,
    { ...model, id: "a/model:batch" },
    { ...model, id: "a/image", architecture: { ...model.architecture, output_modalities: ["image"] } },
  ], 4),
]) {
  const paths: string[] = [];
  return {
    paths,
    async get(path: string) {
      paths.push(path);
      const result = pages.shift();
      if (!result) throw new Error("unexpected page");
      return result;
    },
  };
}

const router = getModelRouterDefinition("openrouter");
if (!router) throw new Error("OpenRouter definition is missing");
const { discover, configurationRevision } = router.catalog;

const chat = "/api/v1/chat/completions";
const title = { ...noTools, name: "Title", endpoints: [chat] };
const responses = { ...noTools, id: "a/responses", endpoints: ["/api/v1/responses"] };
const noEligibleModels = "catalog contained no eligible models";
const ineligibleCatalogs: [string, IntegrationOpResult][] = [
  ["empty catalog", page([])],
  ["no session models", page([title])],
];

test("one query supplies independent text and session projections", async () => {
  const { paths, get } = discovery([
    page([title], 5, next),
    page([
      { ...model, name: "Model", endpoints: ["/api/v1/responses", chat] },
      { ...title, id: "a/image", architecture: { ...model.architecture, output_modalities: ["image"] } },
      responses,
      { ...title, id: "a/audio", architecture: { ...model.architecture, input_modalities: ["audio"] } },
    ], 5),
  ]);
  const view = await discover(get);
  expect(view.sessions().map(m => m.modelId)).toEqual(["a/model"]);
  expect(view.generateText?.()).toEqual([
    { id: "a/no-tools", label: "Title", protocols: ["openai_chat_completions"], features: ["text"] },
    { id: "a/model", label: "Model", protocols: ["openai_chat_completions"], features: ["text"] },
  ]);
  expect(paths).toHaveLength(2);
});

test("the inventory revision identifies the resolved host", () => {
  expect(configurationRevision("openrouter.ai")).toBe("openrouter:v1:openrouter.ai");
  expect(configurationRevision("us.openrouter.ai")).toBe("openrouter:v1:us.openrouter.ai");
  expect(configurationRevision("eu.openrouter.ai")).toBe("openrouter:v1:eu.openrouter.ai");
});

test("a projection can fail independently", async () => {
  const titleOnly = await discover(async () => page([title]));
  expect(() => titleOnly.sessions()).toThrow();
  expect(titleOnly.generateText?.().map(m => m.id)).toEqual(["a/no-tools"]);

  for (const endpoints of [undefined, chat, [chat, { key: "private-payload" }]]) {
    const incomplete = await discover(async () => page([title, { ...model, endpoints }]));
    expect(() => incomplete.generateText?.()).toThrow();
    expect(() => incomplete.generateText?.()).not.toThrow("private-payload");
    expect(incomplete.sessions().map(m => m.modelId)).toEqual(["a/model"]);
  }
});

test("even a row without text output must supply endpoint metadata", async () => {
  const view = await discover(async () => page([
    title,
    { ...model, architecture: { ...model.architecture, output_modalities: ["image"] } },
  ]));
  expect(() => view.generateText?.()).toThrow();
});

test("a complete catalog without a chat endpoint has no text targets", async () => {
  const noChat = await discover(async () => page([
    responses,
    { ...model, endpoints: [`${chat}/batch`] },
    { ...noTools, endpoints: [] },
  ]));
  expect(noChat.generateText?.()).toEqual([]);
});

test("an empty catalog cannot supply either projection", async () => {
  await expect(discover(async () => page([]))).rejects.toMatchObject({ message: noEligibleModels });
});

test("the first page need not contain a session model", async () => {
  const { paths, get } = discovery();
  const rows = await discoverOpenRouterModels(get);
  expect(rows.map(m => m.modelId)).toEqual(["a/no-tools", "a/model", "a/model:batch", "a/image"]);
  expect(paths).toEqual([
    "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=0",
    "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=1",
  ]);
});

test("session filters run after discovery", async () => {
  const rows = (await discoverOpenRouter(discovery().get)).sessions();
  expect(rows.map(m => m.modelId)).toEqual(["a/model"]);
  expect(rows[0]).toMatchObject({ contextLength: 0, supportedParameters: ["tools", "reasoning"] });
});

function catalog() {
  const replacements: RouterModelInput[][] = [];
  const failures: string[] = [];
  const store: ModelRouterStore = {
    listModels: async () => [],
    getModel: async () => null,
    getSyncState: async () => null,
    updatePolicy: async () => null,
    replaceCatalog: async (_, rows) => {
      replacements.push(rows);
      return { markedUnavailable: 0 };
    },
    recordFailure: async (_, message) => { failures.push(message); },
  };
  const settings = { api_host: "us.openrouter.ai" };
  const integration: RunOpDeps = {
    connectors: { list: async () => [] },
    settingsFor: async () => settings,
  };
  const connection = { isCurrent: async () => true };
  return { store, integration, settings, replacements, failures, connection };
}

test("a refresh publishes only the eligible rows, once", async () => {
  const calls = catalog();
  const { get } = discovery();
  const result = await refreshRouterCatalog("openrouter", {
    ...calls, fetch: (_, request) => get(request.path),
  });
  expect(result).toEqual({ discovered: 1, available: 1, markedUnavailable: 0 });
  expect(calls.replacements.map(rows => rows.map(m => m.modelId))).toEqual([["a/model"]]);
  expect(calls.failures).toEqual([]);
});

test("a host change during the key recheck stops publication", async () => {
  const calls = catalog();
  calls.connection.isCurrent = async () => {
    calls.settings.api_host = "eu.openrouter.ai";
    return true;
  };
  const { get } = discovery();
  await expect(refreshRouterCatalog("openrouter", {
    ...calls, fetch: (_, request) => get(request.path),
  })).rejects.toThrow("host changed");
  expect(calls.replacements).toEqual([]);
  expect(calls.failures).toHaveLength(1);
});

test("a complete catalog can fill all 64 pages", async () => {
  const calls = catalog();
  let requests = 0;
  const result = await refreshRouterCatalog("openrouter", {
    ...calls,
    fetch: async (_, request) => {
      const offset = requests++ * 100;
      expect(request.path).toBe(`/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=${offset}`);
      const rows = Array.from({ length: 100 }, (_, i) => ({ ...model, id: `a/${offset + i}` }));
      return page(rows, 6400, requests === 64 ? null : next);
    },
  });
  expect(requests).toBe(64);
  expect(result.available).toBe(6400);
  expect(calls.replacements).toHaveLength(1);
  expect(calls.failures).toEqual([]);
});

test.each([[65, 64], [6401, 1]])(
  "a catalog total of %i with one model per page stops after %i requests",
  async (total, allowedRequests) => {
    const calls = catalog();
    const message = "catalog exceeds the 64-page limit";
    let requests = 0;
    await expect(refreshRouterCatalog("openrouter", {
      ...calls,
      fetch: async () => {
        if (++requests > allowedRequests) throw new Error("unexpected request");
        return page([{ ...model, id: `a/${requests}` }], total, next);
      },
    })).rejects.toThrow(message);
    expect(requests).toBe(allowedRequests);
    expect(calls.failures).toEqual([message]);
    expect(calls.replacements).toEqual([]);
  },
);

const key = {
  name: "openrouter.api_key", keyId: "fixture",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-02-01T00:00:00Z",
};
const rotated = { ...key, updatedAt: "2026-03-01T00:00:00Z" };
type Lookup = Partial<typeof key>[] | Error;
const changes: [string, Lookup][] = [
  ["replaced key", [rotated]],
  ["recreated key", [{ ...key, createdAt: key.updatedAt }]],
  ["removed key", []],
  ["different name", [{ ...key, name: "openrouter.api_key.old" }]],
  ["missing creation time", [{ ...key, createdAt: undefined }]],
  ["empty update time", [{ ...key, updatedAt: "" }]],
  ["failed lookup", new Error("openrouter.api_key private-payload")],
];

for (const mode of ["manual", "scheduled"]) {
  describe(`${mode} catalog refresh`, () => {
    function setup(pages: IntegrationOpResult[], metadata: Lookup[]) {
      const calls = catalog();
      const requests: string[] = [];
      calls.integration.integrationOp = {
        async runIntegrationOp(request) {
          if (!request.path) throw new Error("missing catalog path");
          requests.push(request.path);
          const result = pages.shift();
          if (!result) throw new Error("unexpected page");
          return create(RunIntegrationOpResponseSchema, result);
        },
        resolveIntegrationCredential: async () => { throw new Error("unexpected credential resolution"); },
      };
      const { store, integration } = calls;
      const scheduler = new ModelRouterCatalogRefresher({ store, integration });
      const transport = createRouterTransport(router => registerModelRouters(router, {
        store, integration,
        getSession: async () => ({ user: { id: "u1", role: "admin" } }),
      }));
      const admin = createClient(ModelRouterService, transport);
      const refresh = () => mode === "scheduled"
        ? scheduler.runOnce()
        : admin.refreshRouterModels({ routerId: "openrouter" });
      const lookups: number[] = [];
      const lookup = spyOn(orgSecret, "listSecrets").mockImplementation(async () => {
        lookups.push(requests.length);
        const secrets = metadata.shift();
        if (!secrets) throw new Error("unexpected metadata lookup");
        if (secrets instanceof Error) throw secrets;
        return create(ListSecretsResponseSchema, { secrets });
      });
      return { calls, requests, refresh, lookups, lookup };
    }

    test("a single page needs only the initial lookup", async () => {
      const { calls, refresh, lookups, lookup } = setup([page([model])], [[{ name: key.name }]]);
      try {
        await refresh();
        expect(calls.replacements).toHaveLength(1);
        expect(lookups).toEqual([0]);
      } finally {
        lookup.mockRestore();
      }
    });

    test("a stable key permits the session model after 100 tool-free entries", async () => {
      const first = Array.from({ length: 100 }, (_, i) => ({ ...noTools, id: `a/${i}` }));
      const { calls, requests, refresh, lookups, lookup } = setup(
        [page(first, 101, next), page([model], 101)], [[key], [key]],
      );
      try {
        await refresh();
        expect(requests[1]).toBe("/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=100");
        expect(lookups).toEqual([0, 2]);
        expect(calls.replacements.map(rows => rows.map(m => m.modelId))).toEqual([["a/model"]]);
        expect(calls.failures).toEqual([]);
      } finally {
        lookup.mockRestore();
      }
    });

    test.each(ineligibleCatalogs)("session refresh preserves the previous complete set (%s)", async (_, catalogPage) => {
      const { calls, refresh, lookup } = setup([catalogPage], [[{ name: key.name }]]);
      try {
        if (mode === "manual") {
          await expect(refresh()).rejects.toMatchObject({
            code: Code.Unavailable,
            rawMessage: `router catalog refresh failed: ${noEligibleModels}`,
          });
        } else {
          await refresh();
        }
        expect(calls.replacements).toEqual([]);
        expect(calls.failures).toEqual([noEligibleModels]);
      } finally {
        lookup.mockRestore();
      }
    });

    test.each(changes)("a changed key during paging leaves the previous complete set (%s)", async (_, change) => {
      const pages = [page([noTools], 2, next), page([model], 2)];
      const { calls, requests, refresh, lookups, lookup } = setup(
        [...pages, ...pages], [[key], change, [rotated], [rotated]],
      );
      try {
        const privateData = /private-payload|openrouter\.api_key|2026-/;
        const attempt = refresh();
        if (mode === "manual") {
          await expect(attempt).rejects.toMatchObject({ code: Code.Unavailable });
          await expect(attempt).rejects.not.toThrow(privateData);
        } else {
          await attempt;
        }
        expect(requests).toHaveLength(2);
        expect(calls.replacements).toEqual([]);
        expect(lookups).toEqual([0, 2]);
        expect(calls.failures).toHaveLength(1);
        expect(calls.failures[0]).not.toMatch(privateData);

        await refresh();
        expect(lookups).toEqual([0, 2, 2, 4]);
        expect(calls.replacements.map(rows => rows.map(m => m.modelId))).toEqual([["a/model"]]);
        expect(calls.failures).toHaveLength(1);
      } finally {
        lookup.mockRestore();
      }
    });
  });
}

const last = { data: [{ ...model, description: "private-payload" }], total_count: 2, links: { next: null } };
const invalidUtf8 = response(last);
// A forgiving decoder would replace this byte inside a valid JSON string.
invalidUtf8.body[invalidUtf8.body.indexOf("-".charCodeAt(0))] = 0xff;
const oversized = Array.from({ length: 101 }, (_, i) => ({ ...model, id: `a/${i}` }));
const failures: [string, IntegrationOpResult | Error, number?][] = [
  ["HTTP error", { ...response(last), status: 503 }],
  ["partial content", { ...response(last), status: 206 }],
  ["truncation", { ...response(last), truncated: true }],
  ["invalid UTF-8", invalidUtf8],
  ["invalid JSON", { ...response(last), body: new TextEncoder().encode("private-payload") }],
  ["request failed", new Error("private-payload")],
  ["missing total", response({ ...last, total_count: undefined })],
  ["negative total", page([model], -1)],
  ["fractional total", page([model], 2.5)],
  ["unsafe total", page([model], Number.MAX_SAFE_INTEGER + 1)],
  ["missing links", response({ ...last, links: undefined })],
  ["missing next", response({ ...last, links: {} })],
  ["blank next", page([model], 3, " "), 3],
  ["missing data", response({ ...last, data: undefined })],
  ["missing input modalities", page([{ ...model, architecture: { output_modalities: ["text"] } }], 2)],
  ["missing output modalities", page([{ ...model, architecture: { input_modalities: ["text"] } }], 2)],
  ["missing parameters", page([{ ...model, supported_parameters: undefined }], 2)],
  ["empty ID", page([{ ...model, id: "" }], 2)],
  ["blank ID", page([{ ...model, id: " " }], 2)],
  ["padded ID", page([{ ...model, id: " a/model" }], 2)],
  ["duplicate across pages", page([{ ...noTools, id: "a/first" }], 2)],
  ["duplicate within a page", page([model, model], 3), 3],
  ["changed total", page([model], 2), 3],
  ["no progress", page([], 2, next)],
  ["early end", page([model], 3), 3],
  ["link after end", page([model], 2, next)],
  ["too many results", page([model, { ...model, id: "a/extra" }], 2)],
  ["oversized page", page(oversized, 102), 102],
];

test.each(failures)("a failed later page preserves the last complete set (%s)", async (_, second, total = 2) => {
  const calls = catalog();
  let requests = 0;
  const refresh = refreshRouterCatalog("openrouter", {
    ...calls,
    fetch: async () => {
      if (++requests === 1) return page([{ ...model, id: "a/first", context_length: 1024 }], total, next);
      if (requests > 2) throw new Error("unexpected request");
      if (second instanceof Error) throw second;
      return second;
    },
  });
  await expect(refresh).rejects.toThrow();
  await expect(refresh).rejects.not.toThrow("private-payload");
  expect(requests).toBe(2);
  expect(calls.replacements).toEqual([]);
  expect(calls.failures).toHaveLength(1);
  expect(calls.failures[0]).not.toContain("private-payload");
});

test("a request error cannot impersonate a host change", async () => {
  const calls = catalog();
  await expect(refreshRouterCatalog("openrouter", {
    ...calls,
    fetch: async () => { throw new Error('connector "openrouter" host changed'); },
  })).rejects.toThrow("catalog request failed");
  expect(calls.replacements).toEqual([]);
});

test.each([2.5, Number.MAX_SAFE_INTEGER + 1])("invalid total %f stops before the next request", async total => {
  const calls = catalog();
  let requests = 0;
  await expect(refreshRouterCatalog("openrouter", {
    ...calls,
    fetch: async () => {
      if (++requests > 1) throw new Error("unexpected request");
      return page([model], total, next);
    },
  })).rejects.toThrow();
  expect(requests).toBe(1);
  expect(calls.replacements).toEqual([]);
});

test.each(ineligibleCatalogs)("a direct refresh preserves the last complete set (%s)", async (_, catalogPage) => {
  const calls = catalog();
  const refresh = refreshRouterCatalog("openrouter", { ...calls, fetch: async () => catalogPage });
  await expect(refresh).rejects.toMatchObject({ message: noEligibleModels });
  expect(calls.replacements).toEqual([]);
  expect(calls.failures).toEqual([noEligibleModels]);
});

test.each([1, 2])("a refresh stays on one regional host when settings change after page %i", async (after) => {
  const calls = catalog();
  const hosts: (string | undefined)[] = [];
  calls.integration.integrationOp = {
    async runIntegrationOp(request) {
      hosts.push(request.host);
      if (hosts.length === after) calls.settings.api_host = "eu.openrouter.ai";
      const result = hosts.length === 1 ? page([noTools], 2, next) : page([model], 2);
      return create(RunIntegrationOpResponseSchema, result);
    },
    resolveIntegrationCredential: async () => { throw new Error("unexpected credential resolution"); },
  };
  await expect(refreshRouterCatalog("openrouter", calls)).rejects.toThrow("host changed");
  expect(hosts).toEqual(after === 1 ? ["us.openrouter.ai"] : ["us.openrouter.ai", "us.openrouter.ai"]);
  expect(calls.replacements).toEqual([]);
  expect(calls.failures).toHaveLength(1);
});
