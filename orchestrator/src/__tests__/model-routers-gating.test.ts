import { describe, expect, mock, spyOn, test } from "bun:test";
import { Code, ConnectError, createClient, createRouterTransport, type Client } from "@connectrpc/connect";

import type { ModelRouterStore } from "../db/model-routers.ts";
import { getModelRouterDefinition } from "../model-routers/registry.ts";
import { registerModelRouters, type ModelRouterServiceDeps } from "../rpc/model-routers.ts";
import { ModelRouterService, RouterModelAudience } from "../gen/engram/app/v1/model_router_pb.ts";

function fakeStore(): ModelRouterStore {
  return {
    listModels: async () => [],
    getModel: async () => null,
    replaceCatalog: async () => ({ markedUnavailable: 0 }),
    updatePolicy: async () => null,
    getSyncState: async () => null,
    recordFailure: async () => {},
  };
}

function client(
  role: "user" | "admin",
  secretNames: string[],
  overrides?: Pick<ModelRouterServiceDeps, "orgSecret" | "refresh" | "store">,
): Client<typeof ModelRouterService> {
  const transport = createRouterTransport((router) =>
    registerModelRouters(router, {
      getSession: async () => ({ user: { id: "u1", role } }),
      store: fakeStore(),
      integration: {
        connectors: { list: async () => [] },
        settingsFor: async () => ({}),
      },
      orgSecret: {
        listSecrets: async () => ({ secrets: secretNames.map((name) => ({ name })) }),
      },
      ...overrides,
    }),
  );
  return createClient(ModelRouterService, transport);
}

describe("router connection gating", () => {
  const catalog = { routerId: "openrouter", audience: RouterModelAudience.USER };
  const request = { routerId: "openrouter" };
  const refreshResult = { discovered: 1, available: 1, markedUnavailable: 0 };

  test("admin with no key: router listed as not configured (the setup surface)", async () => {
    const api = client("admin", []);
    const result = await api.listModelRouters({});
    expect(result.routers.map((r) => r.id)).toEqual(["openrouter"]);
    expect(result.routers[0].credentialConfigured).toBe(false);
  });

  test("describes operations but restricts setup to administrators", async () => {
    const names = ["openrouter.api_key"];
    const lastError = 'org secret "openrouter.api_key" is not set';
    const store = fakeStore();
    store.getSyncState = async () => ({
      routerId: "openrouter", lastSuccessfulSyncAt: null, lastAttemptAt: null, lastError,
    });
    const [admin] = (await client("admin", names, { store }).listModelRouters({})).routers;
    const [member] = (await client("user", names, { store }).listModelRouters({})).routers;
    const operations = ["session", "generate_text", "decide"];
    expect(admin.capabilities).toMatchObject({
      operations, setup: { case: "apiKeySecret", value: "openrouter.api_key" },
    });
    expect(admin.credentialSecret).toBe("openrouter.api_key");
    expect(admin.lastSyncError).toBe(lastError);
    expect(member).toMatchObject({ id: "openrouter", credentialConfigured: true });
    expect(member.capabilities?.operations).toEqual(operations);
    expect(member.credentialSecret).toBe("");
    expect(member.capabilities?.setup.case).toBeUndefined();
    expect(JSON.stringify(member)).not.toContain("openrouter.api_key");
    expect(member.lastSyncError).toBeUndefined();
  });

  test("a connected member cannot refresh or change policy", async () => {
    const refresh = mock(async () => refreshResult);
    const updatePolicy = mock(async () => null);
    const member = client("user", ["openrouter.api_key"], {
      store: { ...fakeStore(), updatePolicy }, refresh,
    });
    await expect(member.refreshRouterModels(request)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(member.updateRouterModelPolicy({ ...request, modelId: "cached", enabled: true }))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(updatePolicy).toHaveBeenCalledTimes(0);
    expect(refresh).toHaveBeenCalledTimes(0);
  });

  test("removal hides cached entries and blocks manual refresh", async () => {
    const names = ["openrouter.api_key"];
    const listModels = mock(async () => []);
    const store = { ...fakeStore(), listModels };
    const refresh = mock(async () => refreshResult);
    const orgSecret = {
      listSecrets: mock(async () => ({ secrets: names.map((name) => ({ name })) })),
    };
    const user = client("user", names, { store, orgSecret });
    const admin = client("admin", names, { store, orgSecret, refresh });
    const check = spyOn(getModelRouterDefinition("openrouter")!, "checkReadiness");
    try {
      await user.listModelRouters({});
      await user.listRouterModels(catalog);
      expect(await admin.refreshRouterModels(request)).toMatchObject(refreshResult);
      expect(check).toHaveBeenCalledTimes(3);
      expect(orgSecret.listSecrets).toHaveBeenCalledTimes(3);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
    names.pop();
    listModels.mockClear();
    refresh.mockClear();

    expect((await user.listModelRouters({})).routers).toEqual([]);
    await expect(user.listRouterModels(catalog)).rejects.toMatchObject({ code: Code.NotFound });
    await expect(admin.refreshRouterModels(request)).rejects.toMatchObject({
      code: Code.FailedPrecondition,
      rawMessage: "save the OpenRouter key first — the catalog cannot be fetched without it",
    });
    expect(listModels).toHaveBeenCalledTimes(0);
    expect(refresh).toHaveBeenCalledTimes(0);
  });

  test.each([
    [new ConnectError("retry", Code.ResourceExhausted), Code.ResourceExhausted],
    [new Error("lookup failed"), Code.Internal],
  ])("lookup errors reach gated RPCs and leave admin browsing available (%#)", async (error, code) => {
    const orgSecret = {
      listSecrets: mock(async () => {
        throw error;
      }),
    };
    const refresh = mock(async () => refreshResult);
    const user = client("user", [], { orgSecret });
    const admin = client("admin", [], { orgSecret, refresh });

    await expect(user.listModelRouters({})).rejects.toMatchObject({ code });
    await expect(admin.listModelRouters({})).rejects.toMatchObject({ code });
    await expect(user.listRouterModels(catalog)).rejects.toMatchObject({ code });
    await expect(admin.refreshRouterModels(request)).rejects.toMatchObject({ code });
    expect((await admin.listRouterModels(catalog)).models).toEqual([]);
    expect(orgSecret.listSecrets).toHaveBeenCalledTimes(4);
    expect(refresh).toHaveBeenCalledTimes(0);
  });
});
