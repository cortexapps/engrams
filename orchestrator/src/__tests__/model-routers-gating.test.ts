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
  host?: string,
  overrides?: Pick<ModelRouterServiceDeps, "orgSecret" | "refresh" | "store">,
): Client<typeof ModelRouterService> {
  const transport = createRouterTransport((router) =>
    registerModelRouters(router, {
      getSession: async () => ({ user: { id: "u1", role } }),
      store: fakeStore(),
      integration: {
        connectors: { list: async () => [] },
        settingsFor: async (): Promise<Record<string, string>> => host ? { api_host: host } : {},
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

  test("non-admin with no key: no routers listed", async () => {
    const api = client("user", []);
    const result = await api.listModelRouters({});
    expect(result.routers).toHaveLength(0);
  });

  test("admin with no key: router listed as not configured (the setup surface)", async () => {
    const api = client("admin", []);
    const result = await api.listModelRouters({});
    expect(result.routers.map((r) => r.id)).toEqual(["openrouter"]);
    expect(result.routers[0].credentialConfigured).toBe(false);
  });

  test("non-admin with the key: router listed AND credentialConfigured=true", async () => {
    const api = client("user", ["openrouter.api_key"]);
    const result = await api.listModelRouters({});
    expect(result.routers.map((r) => r.id)).toEqual(["openrouter"]);
    expect(result.routers[0].credentialConfigured).toBe(true);
    // Secret NAME stays admin-only.
    expect(result.routers[0].credentialSecret).toBe("");
  });

  test("describes operations but restricts setup to administrators", async () => {
    const names = ["openrouter.api_key"];
    const lastError = 'org secret "openrouter.api_key" is not set';
    const store = fakeStore();
    store.getSyncState = async () => ({
      routerId: "openrouter", lastSuccessfulSyncAt: null, lastAttemptAt: null, lastError,
    });
    const [admin] = (await client("admin", names, undefined, { store }).listModelRouters({})).routers;
    const [member] = (await client("user", names, undefined, { store }).listModelRouters({})).routers;
    const operations = ["session", "generate_text", "decide"];
    expect(admin.capabilities).toMatchObject({
      operations, setup: { case: "apiKeySecret", value: "openrouter.api_key" },
    });
    expect(admin.credentialSecret).toBe("openrouter.api_key");
    expect(admin.lastSyncError).toBe(lastError);
    expect(member.capabilities?.operations).toEqual(operations);
    expect(member.credentialSecret).toBe("");
    expect(member.capabilities?.setup.case).toBeUndefined();
    expect(JSON.stringify(member)).not.toContain("openrouter.api_key");
    expect(member.lastSyncError).toBeUndefined();
  });

  test("a connected member cannot refresh or change policy", async () => {
    const refresh = mock(async () => refreshResult);
    const updatePolicy = mock(async () => null);
    const member = client("user", ["openrouter.api_key"], undefined, {
      store: { ...fakeStore(), updatePolicy }, refresh,
    });
    await expect(member.refreshRouterModels(request)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(member.updateRouterModelPolicy({ ...request, modelId: "cached", enabled: true }))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(updatePolicy).toHaveBeenCalledTimes(0);
    expect(refresh).toHaveBeenCalledTimes(0);
  });

  test("reports the configured regional egress host", async () => {
    const result = await client("admin", ["openrouter.api_key"], "us.openrouter.ai").listModelRouters({});
    expect(result.routers[0].egressHosts).toEqual(["us.openrouter.ai"]);
  });

  test("non-admin with no key: the catalog is not browsable", async () => {
    const api = client("user", []);
    await expect(api.listRouterModels(catalog)).rejects.toMatchObject({ code: Code.NotFound });
  });

  test("admin with no key: manual refresh is refused with a pointer to setup", async () => {
    const api = client("admin", []);
    await expect(api.refreshRouterModels(request)).rejects.toMatchObject({
      code: Code.FailedPrecondition,
    });
  });

  test("uses one registry check per gated RPC", async () => {
    const definition = getModelRouterDefinition("openrouter");
    if (!definition) throw new Error("OpenRouter definition is missing");
    let reads = 0;
    const orgSecret = {
      listSecrets: async () => {
        reads++;
        return { secrets: [{ name: "openrouter.api_key" }] };
      },
    };
    const refresh = mock(async () => refreshResult);
    const user = client("user", [], undefined, { orgSecret });
    const admin = client("admin", [], undefined, { orgSecret, refresh });

    const check = spyOn(definition, "checkReadiness");
    try {
      await user.listModelRouters({});
      expect(check).toHaveBeenCalledTimes(1);
      expect(reads).toBe(1);
      await user.listRouterModels(catalog);
      expect(check).toHaveBeenCalledTimes(2);
      expect(reads).toBe(2);
      await admin.refreshRouterModels(request);
      expect(check).toHaveBeenCalledTimes(3);
      expect(reads).toBe(3);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
  });

  test("removal hides cached entries and blocks manual refresh", async () => {
    const names = ["openrouter.api_key"];
    const listModels = mock(async () => []);
    const store = { ...fakeStore(), listModels };
    const refresh = mock(async () => refreshResult);
    const user = client("user", names, undefined, { store });
    const admin = client("admin", names, undefined, { store, refresh });

    expect((await user.listModelRouters({})).routers).toHaveLength(1);
    expect(await admin.refreshRouterModels(request)).toMatchObject(refreshResult);
    names.pop();
    listModels.mockClear();
    refresh.mockClear();

    expect((await user.listModelRouters({})).routers).toEqual([]);
    await expect(user.listRouterModels(catalog)).rejects.toMatchObject({ code: Code.NotFound });
    await expect(admin.refreshRouterModels(request)).rejects.toMatchObject({
      code: Code.FailedPrecondition,
    });
    expect(listModels).toHaveBeenCalledTimes(0);
    expect(refresh).toHaveBeenCalledTimes(0);
  });

  test.each([
    [new ConnectError("retry", Code.ResourceExhausted), Code.ResourceExhausted],
    [new Error("lookup failed"), Code.Internal],
  ])("lookup errors reach gated RPCs and leave admin browsing available (%#)", async (error, code) => {
    let reads = 0;
    const orgSecret = {
      listSecrets: async () => {
        reads++;
        throw error;
      },
    };
    const refresh = mock(async () => refreshResult);
    const user = client("user", [], undefined, { orgSecret });
    const admin = client("admin", [], undefined, { orgSecret, refresh });

    await expect(user.listModelRouters({})).rejects.toMatchObject({ code });
    await expect(admin.listModelRouters({})).rejects.toMatchObject({ code });
    await expect(user.listRouterModels(catalog)).rejects.toMatchObject({ code });
    await expect(admin.refreshRouterModels(request)).rejects.toMatchObject({ code });
    expect((await admin.listRouterModels(catalog)).models).toEqual([]);
    expect(reads).toBe(4);
    expect(refresh).toHaveBeenCalledTimes(0);
  });
});
