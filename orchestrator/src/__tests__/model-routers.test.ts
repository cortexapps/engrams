import { describe, expect, spyOn, test } from "bun:test";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";

import type { ModelRouterStore } from "../db/model-routers.ts";
import { isRouterConnected } from "../model-routers/connected.ts";
import * as registry from "../model-routers/registry.ts";
import { registerModelRouters } from "../rpc/model-routers.ts";
import {
  ModelRouterService,
  RouterModelAudience,
} from "../gen/engram/app/v1/model_router_pb.ts";

const { getModelRouterDefinition, selectRouterProtocol } = registry;
const invalidKeyNames = ["", "  ", " example.key", "example.key "];

const stableConnection = { isCurrent: async () => true };
const integration = {
  connectors: { list: async () => [] },
  settingsFor: async () => ({ api_host: "eu.openrouter.ai" }),
};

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
    expect(await isRouterConnected("unknown", client)).toBe(false);
    expect(reads).toBe(3);
  });

  test.each([
    { name: "openrouter.api_key" },
    { name: "openrouter.api_key", createdAt: "", updatedAt: "2026-02-01T00:00:00Z" },
    { name: "openrouter.api_key", createdAt: "2026-01-01T00:00:00Z", updatedAt: "" },
  ])("readiness without both timestamps cannot verify a paged result (%#)", async (key) => {
    let reads = 0;
    const client = {
      listSecrets: async () => {
        reads++;
        return { secrets: [key] };
      },
    };
    expect(await isRouterConnected("openrouter", client)).toBe(true);
    const connection = await router.checkReadiness(client);
    expect(await connection?.isCurrent()).toBe(false);
    expect(reads).toBe(2);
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
    const fake: ModelRouterStore = {
      listModels: async (_, audience) => {
        audiences.push(audience);
        return [row];
      },
      getModel: async () => null,
      getSyncState: async () => null,
      replaceCatalog: async () => ({ markedUnavailable: 0 }),
      recordFailure: async () => {},
      updatePolicy: async (_routerId, _modelId, enabled, userEnabled) => ({
        ...row,
        enabled,
        userEnabled,
      }),
    };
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
    for (const audience of [RouterModelAudience.PROGRAMMATIC, RouterModelAudience.ADMIN_CATALOG]) {
      await expect(api.listRouterModels({ routerId: row.routerId, audience })).rejects.toMatchObject({
        code: Code.PermissionDenied,
      });
    }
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

  test("a text-only router has no manual session refresh", async () => {
    const get = spyOn(registry, "getModelRouterDefinition").mockReturnValue({
      ...base,
      operations: ["generate_text"],
    });
    try {
      await expect(client("admin").api.refreshRouterModels({ routerId: base.id })).rejects.toMatchObject({
        code: Code.FailedPrecondition,
        rawMessage: "router has no session catalog",
      });
    } finally {
      get.mockRestore();
    }
  });

  test("unknown routers cannot write policy", async () => {
    const { api } = client("admin");
    await expect(api.updateRouterModelPolicy({ routerId: "unknown", modelId: row.modelId }))
      .rejects.toMatchObject({ code: Code.NotFound });
  });

  test("admin policy rejects user-enabled without programmatic enablement", async () => {
    const { api } = client("admin");
    await expect(
      api.updateRouterModelPolicy({
        routerId: row.routerId,
        modelId: row.modelId,
        enabled: false,
        userEnabled: true,
      }),
    ).rejects.toMatchObject({ code: Code.InvalidArgument });
  });
});
