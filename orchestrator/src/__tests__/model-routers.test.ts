import { describe, expect, spyOn, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";

import { orgSecret } from "../control-plane/client.ts";
import type { ModelRouterStore, RouterModelInput } from "../db/model-routers.ts";
import { ModelRouterCatalogRefresher, refreshRouterCatalog } from "../model-routers/catalog.ts";
import { isRouterConnected } from "../model-routers/connected.ts";
import { discoverOpenRouter } from "../model-routers/openrouter.ts";
import * as registry from "../model-routers/registry.ts";
import { registerModelRouters } from "../rpc/model-routers.ts";
import {
  ModelRouterService,
  RouterModelAudience,
} from "../gen/engram/app/v1/model_router_pb.ts";
import { ListSecretsResponseSchema } from "../gen/engram/app/v1/org_secret_pb.ts";

const { getModelRouterDefinition, selectRouterProtocol } = registry;
const invalidKeyNames = ["", "  ", " example.key", "example.key "];

const stableConnection = { isCurrent: async () => true };
const integration = {
  connectors: { list: async () => [] },
  settingsFor: async () => ({ api_host: "eu.openrouter.ai" }),
};

const response = (data: unknown[], truncated = false) => ({
  status: 200,
  body: new TextEncoder().encode(JSON.stringify({ data, total_count: data.length, links: { next: null } })),
  contentType: "application/json",
  truncated,
});

function model(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    canonical_slug: `${id}-canonical`,
    name: id,
    context_length: 128_000,
    supported_parameters: ["tools"],
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    pricing: { prompt: "0.000001", completion: "0.000002" },
    ...overrides,
  };
}

function store() {
  const calls: { replacements: RouterModelInput[][]; failures: string[] } = {
    replacements: [],
    failures: [],
  };
  const value: ModelRouterStore = {
    listModels: async () => [],
    getModel: async () => null,
    replaceCatalog: async (_routerId, models) => {
      calls.replacements.push(models);
      return { markedUnavailable: 4 };
    },
    updatePolicy: async () => null,
    getSyncState: async () => null,
    recordFailure: async (_routerId, error) => { calls.failures.push(error); },
  };
  return { value, calls };
}

describe("OpenRouter readiness", () => {
  const router = getModelRouterDefinition("openrouter");
  if (!router) throw new Error("OpenRouter definition is missing");
  const lookupError = new Error("Secret metadata unavailable");

  test("selects only a supported broker adapter in stable order", () => {
    const single = { ...router, protocols: { anthropic_messages: router.protocols.anthropic_messages } };
    expect(selectRouterProtocol(single, ["openai_responses"])).toBeNull();
    expect(selectRouterProtocol(single, ["anthropic_messages"])).toEqual({
      protocol: "anthropic_messages", basePath: "/api", credentialSecret: "openrouter.api_key",
      apiOperation: "messages", adapterVersion: "1",
    });
    expect(selectRouterProtocol(router, ["openai_responses", "anthropic_messages"])?.protocol)
      .toBe("anthropic_messages");
    expect(selectRouterProtocol({ ...single, operations: ["decide"] }, ["anthropic_messages"])).toBeNull();
    expect(selectRouterProtocol({ ...single, credentialSecret: undefined }, ["anthropic_messages"])).toBeNull();
  });

  test("protocol selection is independent of session compilation", () => {
    const definition = { ...router, compileSession: undefined };
    expect(selectRouterProtocol(definition, ["openai_responses"])).toEqual({
      protocol: "openai_responses", basePath: "/api/v1", credentialSecret: "openrouter.api_key",
      apiOperation: "responses", adapterVersion: "1",
    });
  });

  test.each(["", " ", " padded", "padded "])("rejects invalid adapter identifiers (%#)", (invalid) => {
    for (const field of ["apiOperation", "adapterVersion", "basePath"]) {
      const protocols = {
        ...router.protocols,
        anthropic_messages: { ...router.protocols.anthropic_messages!, [field]: invalid },
      };
      expect(selectRouterProtocol({ ...router, protocols }, ["anthropic_messages", "openai_responses"]))
        .toBeNull();
    }
  });

  test.each(invalidKeyNames)("rejects blank or padded broker key names (%#)", (credentialSecret) => {
    expect(selectRouterProtocol({ ...router, credentialSecret }, ["anthropic_messages"])).toBeNull();
  });

  test("checks exact names again on every call", async () => {
    let names = ["openrouter.api_key.old"];
    let reads = 0;
    const client = {
      listSecrets: async () => {
        reads++;
        return { secrets: names.map((name) => ({ name })) };
      },
    };

    expect(await router.checkReadiness(client)).toBeNull();
    names = ["openrouter.api_key"];
    expect(await router.checkReadiness(client)).toMatchObject({ isCurrent: expect.any(Function) });
    names = [];
    expect(await router.checkReadiness(client)).toBeNull();
    expect(reads).toBe(3);
    expect(await isRouterConnected("unknown", client)).toBe(false);
    expect(reads).toBe(3);
  });

  test.each([
    { name: "openrouter.api_key" },
    { name: "openrouter.api_key", createdAt: "", updatedAt: "2026-02-01T00:00:00Z" },
    { name: "openrouter.api_key", createdAt: "2026-01-01T00:00:00Z", updatedAt: "" },
  ])("readiness without both timestamps cannot verify a paged result (%#)", async (key) => {
    const client = { listSecrets: async () => ({ secrets: [key] }) };
    expect(await isRouterConnected("openrouter", client)).toBe(true);
    const connection = await router.checkReadiness(client);
    expect(await connection?.isCurrent()).toBe(false);
  });

  test("separates lookup failure from a missing key", async () => {
    const failing = {
      listSecrets: async () => {
        throw lookupError;
      },
    };

    await expect(router.checkReadiness(failing)).rejects.toBe(lookupError);
    expect(await isRouterConnected("openrouter", failing)).toBe(false);
  });

  test("scheduled refresh skips removal and failure then recovers", async () => {
    const fake = store();
    const fetchCounts: number[] = [];
    let fetches = 0;
    const refresher = new ModelRouterCatalogRefresher({
      store: fake.value,
      integration,
      fetch: async () => {
        fetches++;
        return response([model("a/model")]);
      },
    });

    const present = create(ListSecretsResponseSchema, { secrets: [{ name: "openrouter.api_key" }] });
    const absent = create(ListSecretsResponseSchema, { secrets: [] });
    const check = spyOn(router, "checkReadiness");
    const listSecrets = spyOn(orgSecret, "listSecrets");
    try {
      listSecrets
        .mockResolvedValue(absent)
        .mockResolvedValueOnce(present)
        .mockResolvedValueOnce(absent)
        .mockRejectedValueOnce(lookupError)
        .mockResolvedValueOnce(present);
      for (let run = 0; run < 4; run++) {
        await refresher.runOnce();
        fetchCounts.push(fetches);
      }

      expect(fetchCounts).toEqual([1, 1, 1, 2]);
      expect(check).toHaveBeenCalledTimes(4);
      expect(fake.calls.replacements).toHaveLength(2);
      expect(fake.calls.failures).toEqual([]);
    } finally {
      listSecrets.mockRestore();
      check.mockRestore();
    }
  });
});

describe("OpenRouter model catalog", () => {
  test("keeps every text tool model and excludes batch or incompatible entries", async () => {
    const view = await discoverOpenRouter(async () => response([
      model("deepseek/deepseek-v4-pro-0813", { hugging_face_id: "deepseek-ai/DeepSeek-V4-Pro-0813", supported_parameters: ["tools", "reasoning_effort"] }),
      model("free/router:free"),
      model("provider/batch:batch"),
      model("provider/no-tools", { supported_parameters: ["temperature"] }),
      model("provider/image", { architecture: { input_modalities: ["text"], output_modalities: ["image"] } }),
    ]));
    const parsed = view.sessions();
    expect(parsed.map((entry) => entry.modelId)).toEqual([
      "deepseek/deepseek-v4-pro-0813",
      "free/router:free",
    ]);
    expect(parsed[0]).toMatchObject({
      routerId: "openrouter",
      canonicalSlug: "deepseek/deepseek-v4-pro-0813-canonical",
      promptPrice: "0.000001",
      completionPrice: "0.000002",
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportedParameters: ["tools", "reasoning_effort"],
      huggingFaceId: "deepseek-ai/DeepSeek-V4-Pro-0813",
    });
  });

  test("commits one complete refresh and reports unseen rows", async () => {
    const fake = store();
    const result = await refreshRouterCatalog("openrouter", {
      connection: stableConnection,
      store: fake.value,
      integration,
      fetch: async () => response([model("a/model"), model("b/model")]),
      now: () => new Date("2026-08-13T00:00:00Z"),
    });
    expect(result).toEqual({ discovered: 2, available: 2, markedUnavailable: 4 });
    expect(fake.calls.replacements).toHaveLength(1);
    expect(fake.calls.failures).toEqual([]);
  });

  test("retains the prior cache after a truncated or empty refresh", async () => {
    for (const result of [response([model("a/model")], true), response([])]) {
      const fake = store();
      await expect(refreshRouterCatalog("openrouter", {
        connection: stableConnection,
        store: fake.value,
        integration,
        fetch: async () => result,
      })).rejects.toThrow();
      expect(fake.calls.replacements).toEqual([]);
      expect(fake.calls.failures).toHaveLength(1);
    }
  });
});

describe("ModelRouterService policy audiences", () => {
  const base = getModelRouterDefinition("openrouter");
  if (!base) throw new Error("OpenRouter definition is missing");
  const row = {
    routerId: "openrouter",
    modelId: "deepseek/deepseek-v4-pro-0813",
    canonicalSlug: "deepseek/deepseek-v4-pro-20260813",
    name: "DeepSeek V4 Pro 0813",
    author: "deepseek",
    description: null,
    contextLength: 163_840,
    promptPrice: "0.0000002",
    completionPrice: "0.0000008",
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportedParameters: ["tools", "reasoning_effort"],
    huggingFaceId: null,
    upstream: {},
    available: true,
    enabled: true,
    userEnabled: true,
    updatedAt: new Date("2026-08-13T00:00:00Z"),
  };

  function client(role: "user" | "admin") {
    const audiences: string[] = [];
    const fake = store().value;
    fake.listModels = async (_routerId, audience) => {
      audiences.push(audience);
      return [row];
    };
    fake.getSyncState = async () => ({
      routerId: "openrouter",
      lastSuccessfulSyncAt: null,
      lastAttemptAt: null,
      lastError: null,
    });
    fake.updatePolicy = async (_routerId, _modelId, enabled, userEnabled) => ({
      ...row,
      enabled,
      userEnabled,
    });
    const transport = createRouterTransport((router) =>
      registerModelRouters(router, {
        getSession: async () => ({ user: { id: "u1", role } }),
        store: fake,
        orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
        integration,
      }),
    );
    return { api: createClient(ModelRouterService, transport), audiences };
  }

  test("admin refresh uses the configured regional connection", async () => {
    const fake = store();
    const transport = createRouterTransport((router) =>
      registerModelRouters(router, {
        getSession: async () => ({ user: { id: "u1", role: "admin" } }),
        store: fake.value,
        orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
        integration,
        refresh: (id, deps) => refreshRouterCatalog(id, {
          ...deps,
          fetch: async (provider, request, connection) => {
            expect(provider).toBe("openrouter");
            expect(request).toMatchObject({ method: "GET", expectedHost: "eu.openrouter.ai" });
            expect(connection).toBe(integration);
            return response([model("a/model")]);
          },
        }),
      }),
    );
    const api = createClient(ModelRouterService, transport);
    expect(await api.refreshRouterModels({ routerId: "openrouter" })).toMatchObject({ available: 1 });
    expect(fake.calls.replacements).toHaveLength(1);
  });

  test("human callers can list only the user audience", async () => {
    const { api, audiences } = client("user");
    const result = await api.listRouterModels({
      routerId: "openrouter",
      audience: RouterModelAudience.USER,
    });
    expect(result.models[0]).toMatchObject({
      id: "deepseek/deepseek-v4-pro-0813",
      supportsReasoning: true,
    });
    expect(audiences).toEqual(["user"]);
    await expect(
      api.listRouterModels({
        routerId: "openrouter",
        audience: RouterModelAudience.PROGRAMMATIC,
      }),
    ).rejects.toMatchObject({ code: Code.PermissionDenied });
  });

  test("regional API settings preserve public model links and setup privacy", async () => {
    const { api } = client("user");
    const catalog = { routerId: "openrouter", audience: RouterModelAudience.USER };

    expect((await api.listModelRouters({})).routers[0]).toMatchObject({
      egressHosts: ["eu.openrouter.ai"],
      credentialConfigured: true,
      credentialSecret: "",
      defaultModel: "deepseek/deepseek-v4-pro-0813",
      protocols: ["anthropic_messages", "openai_responses"],
    });
    const publicUrl = "https://openrouter.ai/deepseek/deepseek-v4-pro-0813";
    expect((await api.listRouterModels(catalog)).models[0].upstreamUrl).toBe(publicUrl);
    const updated = await client("admin").api.updateRouterModelPolicy({
      routerId: catalog.routerId, modelId: row.modelId, enabled: true,
    });
    expect(updated.model?.upstreamUrl).toBe(publicUrl);
  });

  async function listAsAdmin(definitions: registry.ModelRouterDefinition[]) {
    const list = spyOn(registry, "listModelRouterDefinitions").mockReturnValue(definitions);
    try {
      return (await client("admin").api.listModelRouters({})).routers;
    } finally {
      list.mockRestore();
    }
  }

  test("a declared operation requires a bound decision client", async () => {
    const [other, executor] = await listAsAdmin([
      { ...base, id: "other", operations: ["session", "decide", "generate_text"] },
      { ...base, operations: ["session"] },
    ]);
    expect(other.credentialConfigured).toBe(true);
    expect(other.capabilities?.operations).toEqual(["session", "generate_text"]);
    expect(executor.capabilities?.operations).toEqual(["session"]);
  });

  test("the router list reports a readiness failure", async () => {
    const checkReadiness = async () => { throw new Error("lookup failed"); };
    await expect(listAsAdmin([{ ...base, checkReadiness }])).rejects.toMatchObject({ code: Code.Internal });
  });

  test("lists only installed adapters in broker order", async () => {
    const protocols = {
      openai_responses: base.protocols.openai_responses,
      anthropic_messages: base.protocols.anthropic_messages,
    };
    const routers = await listAsAdmin([
      { ...base, protocols: { ...protocols, anthropic_messages: undefined } },
      { ...base, id: "fixture", protocols },
    ]);
    expect(routers.map((router) => router.protocols)).toEqual([
      ["openai_responses"], ["anthropic_messages", "openai_responses"],
    ]);
  });

  test.each(invalidKeyNames)("omits invalid key setup for both client versions (%#)", async (credentialSecret) => {
    const [router] = await listAsAdmin([{ ...base, credentialSecret }]);
    expect(router.capabilities?.setup.case).toBeUndefined();
    expect(router.credentialSecret).toBe("");
  });

  test("a link setup is private and model links are optional", async () => {
    const fixture = {
      ...base,
      id: "fixture",
      label: "Fixture",
      credentialSecret: undefined,
      setupUrl: "https://example.org/setup",
      modelUrl: undefined,
      checkReadiness: async (): Promise<registry.RouterConnection | null> => stableConnection,
    };
    const list = spyOn(registry, "listModelRouterDefinitions").mockReturnValue([fixture]);
    const get = spyOn(registry, "getModelRouterDefinition").mockReturnValue(fixture);
    try {
      const admin = client("admin").api;
      const member = client("user").api;
      const [linkAdmin] = (await admin.listModelRouters({})).routers;
      const [linkMember] = (await member.listModelRouters({})).routers;
      expect(linkAdmin.capabilities?.setup).toMatchObject({ case: "setupUrl", value: "https://example.org/setup" });
      expect(linkAdmin.credentialSecret).toBe("");
      expect(linkMember.capabilities?.setup.case).toBeUndefined();
      expect(JSON.stringify(linkMember)).not.toContain(fixture.setupUrl);
      const [listed] = (await member.listRouterModels({ routerId: fixture.id })).models;
      const { model: updated } = await admin.updateRouterModelPolicy({ routerId: fixture.id, modelId: row.modelId });
      expect(listed.upstreamUrl).toBe("");
      expect(updated?.upstreamUrl).toBe("");
      fixture.checkReadiness = async () => null;
      await expect(admin.refreshRouterModels({ routerId: fixture.id })).rejects.toMatchObject({
        code: Code.FailedPrecondition, rawMessage: "configure Fixture before refreshing the catalog",
      });
    } finally {
      get.mockRestore();
      list.mockRestore();
    }
  });

  test("unknown routers cannot write policy", async () => {
    const { api } = client("admin");
    await expect(api.updateRouterModelPolicy({ routerId: "unknown", modelId: row.modelId }))
      .rejects.toMatchObject({ code: Code.NotFound });
  });

  test("admin policy rejects user-enabled without programmatic enablement", async () => {
    const { api } = client("admin");
    try {
      await api.updateRouterModelPolicy({
        routerId: "openrouter",
        modelId: row.modelId,
        enabled: false,
        userEnabled: true,
      });
      throw new Error("expected policy rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(ConnectError);
      expect((error as ConnectError).code).toBe(Code.InvalidArgument);
    }
  });
});
