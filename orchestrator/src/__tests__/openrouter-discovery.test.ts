import { create } from "@bufbuild/protobuf";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { expect, spyOn, test } from "bun:test";

import { orgSecret } from "../control-plane/client.ts";
import type { ModelRouterStore, RouterModelInput } from "../db/model-routers.ts";
import { RunIntegrationOpResponseSchema } from "../gen/engram/app/v1/integration_op_pb.ts";
import { ModelRouterService } from "../gen/engram/app/v1/model_router_pb.ts";
import { ListSecretsResponseSchema } from "../gen/engram/app/v1/org_secret_pb.ts";
import type { IntegrationOpResult, RunOpDeps } from "../integrations/run-op.ts";
import { ModelRouterCatalogRefresher, refreshRouterCatalog } from "../model-routers/catalog.ts";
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

const router = getModelRouterDefinition("openrouter")!;
const { discover, configurationRevision } = router.catalog;

const chat = "/api/v1/chat/completions";
const title = { ...noTools, name: "Title", endpoints: [chat] };
const responses = { ...noTools, id: "a/responses", endpoints: ["/api/v1/responses"] };
const noEligibleModels = "catalog contained no eligible models";
test("one query supplies independent text and session projections", async () => {
  const pages = [
    page([title], 6, next),
    page(
      [
        {
          ...model,
          name: "Model",
          canonical_slug: "a/canonical",
          hugging_face_id: "a/hf",
          pricing: { prompt: "0.000001", completion: "0.000002" },
          endpoints: ["/api/v1/responses", chat],
        },
        {
          ...model,
          id: "a/image",
          endpoints: [chat],
          architecture: { ...model.architecture, output_modalities: ["image"] },
        },
        responses,
        {
          ...title,
          id: "a/audio",
          architecture: { ...model.architecture, input_modalities: ["audio"] },
        },
        { ...model, id: "a/batch:batch", endpoints: [] },
      ],
      6,
    ),
  ];
  const paths: string[] = [];
  const view = await discover(async (path) => {
    paths.push(path);
    return pages.shift()!;
  });
  expect(view.sessions().map((entry) => entry.modelId)).toEqual(["a/model"]);
  expect(view.sessions()[0]).toMatchObject({
    routerId: "openrouter",
    modelId: "a/model",
    canonicalSlug: "a/canonical",
    huggingFaceId: "a/hf",
    contextLength: 0,
    supportedParameters: ["tools", "reasoning"],
    promptPrice: "0.000001",
    completionPrice: "0.000002",
    inputModalities: ["text"],
    outputModalities: ["text"],
  });
  expect(view.generateText?.()).toEqual([
    { id: "a/no-tools", label: "Title", protocols: ["openai_chat_completions"], features: ["text"] },
    { id: "a/model", label: "Model", protocols: ["openai_chat_completions"], features: ["text"] },
  ]);
  expect(paths).toEqual([
    "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=0",
    "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=1",
  ]);
});

test("the inventory revision identifies the resolved host", () => {
  expect(configurationRevision("openrouter.ai")).toBe("openrouter:v1:openrouter.ai");
  expect(configurationRevision("us.openrouter.ai")).toBe("openrouter:v1:us.openrouter.ai");
  expect(configurationRevision("eu.openrouter.ai")).toBe("openrouter:v1:eu.openrouter.ai");
});

test("a projection can fail independently", async () => {
  for (const endpoints of [undefined, chat, [chat, { key: "private-payload" }]]) {
    const incomplete = await discover(async () => page([title, { ...model, endpoints }]));
    expect(() => incomplete.generateText?.()).toThrow(/^invalid OpenRouter catalog endpoints$/);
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

function catalog(markedUnavailable = 0) {
  const replacements: RouterModelInput[][] = [];
  const failures: string[] = [];
  const store: ModelRouterStore = {
    listModels: async () => [],
    getModel: async () => null,
    getSyncState: async () => null,
    updatePolicy: async () => null,
    replaceCatalog: async (_, rows) => {
      replacements.push(rows);
      return { markedUnavailable };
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

test("a complete catalog can fill all 64 pages", async () => {
  const calls = catalog();
  let requests = 0;
  const result = await refreshRouterCatalog(router, {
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

test.each([
  [65, 64],
  [6401, 1],
])("a catalog total of %i with one model per page stops after %i requests", async (total, allowedRequests) => {
  const calls = catalog();
  const message = "catalog exceeds the 64-page limit";
  let requests = 0;
  await expect(
    refreshRouterCatalog(router, {
      ...calls,
      fetch: async () => {
        if (++requests > allowedRequests) throw new Error("unexpected request");
        return page([{ ...model, id: `a/${requests}` }], total, next);
      },
    }),
  ).rejects.toThrow(message);
  expect(requests).toBe(allowedRequests);
  expect(calls.failures).toEqual([message]);
  expect(calls.replacements).toEqual([]);
});

const key = {
  name: "openrouter.api_key", keyId: "fixture",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-02-01T00:00:00Z",
};
const rotated = { ...key, updatedAt: "2026-03-01T00:00:00Z" };
type Lookup = Partial<typeof key>[] | Error;
const changedKey = "could not verify the same connection across catalog pages";
const changes: [string, Lookup][] = [
  ["replaced key", [rotated]],
  ["recreated key", [{ ...key, createdAt: key.updatedAt }]],
  ["removed key", []],
  ["different name", [{ ...key, name: "openrouter.api_key.old" }]],
  ["missing creation time", [{ ...key, createdAt: undefined }]],
  ["empty update time", [{ ...key, updatedAt: "" }]],
  ["failed lookup", new Error("openrouter.api_key private-payload")],
];

function manual(pages: IntegrationOpResult[], metadata: Lookup[]) {
  const calls = catalog(4);
  let requests = 0;
  const lookups: number[] = [];
  calls.integration.integrationOp = {
    async runIntegrationOp(request) {
      expect(request.host).toBe("us.openrouter.ai");
      requests++;
      const page = pages.shift();
      if (!page) throw new Error("unexpected catalog request");
      return create(RunIntegrationOpResponseSchema, page);
    },
    resolveIntegrationCredential: async () => {
      throw new Error("unexpected credential resolution");
    },
  };
  const admin = createClient(
    ModelRouterService,
    createRouterTransport((routes) =>
      registerModelRouters(routes, {
        store: calls.store,
        integration: calls.integration,
        getSession: async () => ({ user: { id: "u1", role: "admin" } }),
        orgSecret: {
          async listSecrets() {
            lookups.push(requests);
            const secrets = metadata.shift();
            if (!secrets) throw new Error("unexpected metadata lookup");
            if (secrets instanceof Error) throw secrets;
            return create(ListSecretsResponseSchema, { secrets });
          },
        },
      }),
    ),
  );
  return { ...calls, lookups, refresh: () => admin.refreshRouterModels({ routerId: router.id }) };
}

test("manual refresh uses the regional host and counts all session models", async () => {
  const data = [model, { ...model, id: "free/router:free" }];
  const calls = manual([page(data)], [[{ name: key.name }]]);
  expect(await calls.refresh()).toMatchObject({ discovered: 2, available: 2, markedUnavailable: 4 });
  expect(calls.lookups).toEqual([0]);
  expect(calls.replacements.map((rows) => rows.map((m) => m.modelId))).toEqual([data.map((m) => m.id)]);
  expect(calls.failures).toEqual([]);
});

test.each([
  ["empty catalog", []],
  ["no session models", [title]],
] as const)("manual refresh keeps the last complete set (%s)", async (_, data) => {
  const calls = manual([page([...data])], [[key]]);
  await expect(calls.refresh()).rejects.toMatchObject({
    code: Code.Unavailable,
    rawMessage: `router catalog refresh failed: ${noEligibleModels}`,
  });
  expect(calls.replacements).toEqual([]);
  expect(calls.failures).toEqual([noEligibleModels]);
});

test.each(changes)("manual refresh rejects a changed key (%s)", async (_, change) => {
  const calls = manual([page([noTools], 2, next), page([model], 2)], [[key], change]);
  await expect(calls.refresh()).rejects.toMatchObject({
    code: Code.Unavailable,
    rawMessage: `router catalog refresh failed: ${changedKey}`,
  });
  expect(calls.lookups).toEqual([0, 2]);
  expect(calls.replacements).toEqual([]);
  expect(calls.failures).toEqual([changedKey]);
});

test("scheduled refresh skips missing or unreadable keys and recovers after rotation", async () => {
  const calls = catalog();
  const first = Array.from({ length: 100 }, (_, i) => ({ ...noTools, id: `a/${i}` }));
  const paths: string[] = [];
  const scheduler = new ModelRouterCatalogRefresher({
    ...calls,
    fetch: async (_, request) => {
      paths.push(request.path);
      return paths.length % 2 ? page(first, 101, next) : page([model], 101);
    },
  });
  const lookup = spyOn(orgSecret, "listSecrets")
    .mockResolvedValueOnce(create(ListSecretsResponseSchema, { secrets: [] }))
    .mockRejectedValueOnce(new Error("private-payload"))
    .mockResolvedValueOnce(create(ListSecretsResponseSchema, { secrets: [key] }))
    .mockResolvedValue(create(ListSecretsResponseSchema, { secrets: [rotated] }));
  try {
    await scheduler.runOnce();
    await scheduler.runOnce();
    expect(paths).toEqual([]);
    expect(calls.failures).toEqual([]);
    await scheduler.runOnce();
    expect(paths).toHaveLength(2);
    expect(calls.replacements).toEqual([]);
    expect(calls.failures).toEqual([changedKey]);
    await scheduler.runOnce();
    expect(lookup).toHaveBeenCalledTimes(6);
    expect(paths).toHaveLength(4);
    expect(paths[3]).toBe("/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=100");
    expect(calls.replacements.map((rows) => rows.map((m) => m.modelId))).toEqual([["a/model"]]);
    expect(calls.failures).toEqual([changedKey]);
  } finally {
    lookup.mockRestore();
  }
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
  const refresh = refreshRouterCatalog(router, {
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
  await expect(
    refreshRouterCatalog(router, {
      ...calls,
      fetch: async () => {
        throw new Error('connector "openrouter" host changed');
      },
    }),
  ).rejects.toThrow("catalog request failed");
  expect(calls.replacements).toEqual([]);
});

test.each([2.5, Number.MAX_SAFE_INTEGER + 1])("invalid total %f stops before the next request", async (total) => {
  const calls = catalog();
  let requests = 0;
  await expect(
    refreshRouterCatalog(router, {
      ...calls,
      fetch: async () => {
        if (++requests > 1) throw new Error("unexpected request");
        return page([model], total, next);
      },
    }),
  ).rejects.toThrow();
  expect(requests).toBe(1);
  expect(calls.replacements).toEqual([]);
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
    resolveIntegrationCredential: async () => {
      throw new Error("unexpected credential resolution");
    },
  };
  await expect(refreshRouterCatalog(router, calls)).rejects.toThrow("host changed");
  expect(hosts).toEqual(after === 1 ? ["us.openrouter.ai"] : ["us.openrouter.ai", "us.openrouter.ai"]);
  expect(calls.replacements).toEqual([]);
  expect(calls.failures).toHaveLength(1);
});
