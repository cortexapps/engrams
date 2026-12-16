import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";

import type { ModelRouterStore, RouterModelInput } from "../db/model-routers.ts";
import { RunIntegrationOpResponseSchema } from "../gen/engram/app/v1/integration_op_pb.ts";
import type { IntegrationOpResult, RunOpDeps } from "../integrations/run-op.ts";
import { refreshRouterCatalog } from "../model-routers/catalog.ts";
import { discoverOpenRouterModels, discoverOpenRouterSessions } from "../model-routers/openrouter.ts";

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

function discovery() {
  const paths: string[] = [];
  const pages = [
    page([noTools], 4, next),
    page([
      model,
      { ...model, id: "a/model:batch" },
      { ...model, id: "a/image", architecture: { ...model.architecture, output_modalities: ["image"] } },
    ], 4),
  ];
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
  const rows = await discoverOpenRouterSessions(discovery().get);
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
  return { store, integration, settings, replacements, failures };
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

test("empty or ineligible results preserve the last complete set", async () => {
  for (const data of [[], [noTools]]) {
    const calls = catalog();
    await expect(refreshRouterCatalog("openrouter", { ...calls, fetch: async () => page(data) })).rejects.toThrow();
    expect(calls.replacements).toEqual([]);
    expect(calls.failures).toHaveLength(1);
  }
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
