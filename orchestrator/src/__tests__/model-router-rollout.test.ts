import { expect, spyOn, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";

import { orgSecret } from "../control-plane/client.ts";
import { makeModelRouterStore } from "../db/model-routers.ts";
import * as schema from "../db/schema.ts";
import { ModelRouterService, RouterModelAudience } from "../gen/engram/app/v1/model_router_pb.ts";
import { ListSecretsResponseSchema } from "../gen/engram/app/v1/org_secret_pb.ts";
import { ModelRouterCatalogRefresher, refreshRouterCatalog, type RouterCatalogDeps } from "../model-routers/catalog.ts";
import { registerModelRouters } from "../rpc/model-routers.ts";

const { ROUTER_TEST_SCHEMA: namespace, ROUTER_TEST_PHASE: phase, ORCHESTRATOR_DATABASE_URL } = process.env;
const catalog = { routerId: "openrouter", audience: RouterModelAudience.USER };
const router = { routerId: "openrouter" };
const model = { ...router, modelId: "a/model", enabled: true };

test.skipIf(phase === undefined && namespace === undefined)(`OpenRouter rollout ${phase ?? "(paired run only)"}`, async () => {
  if (!namespace || !/^router_test_[0-9a-f]{32}$/.test(namespace)) throw new Error("invalid router test schema");
  if (!ORCHESTRATOR_DATABASE_URL) throw new Error("missing ORCHESTRATOR_DATABASE_URL");
  const client = new Client({ connectionString: ORCHESTRATOR_DATABASE_URL });
  const store = makeModelRouterStore(drizzle(client, { schema }));
  const requests: { provider: string; method: string; path: string }[] = [];

  let outage = false;
  let generation = 0;
  const setGeneration = (value: 0 | 1 | 2) => client.query("UPDATE fixture_key SET generation = $1", [value]);
  async function listSecrets() {
    const { rows } = await client.query<{ generation: number }>("SELECT generation FROM fixture_key");
    if (outage) throw new ConnectError("metadata unavailable", Code.ResourceExhausted);
    generation = rows[0].generation;
    return create(ListSecretsResponseSchema, {
      secrets: generation === 0 ? [] : [{ name: "openrouter.api_key" }],
    });
  }

  const deps: RouterCatalogDeps = {
    store,
    integration: {
      connectors: { list: async () => [] },
      settingsFor: async () => ({ api_host: "us.openrouter.ai" }),
    },
    now: () => new Date(`2026-12-16T00:00:0${generation}Z`),
    fetch: async (provider, { method, path }) => {
      requests.push({ provider, method, path });
      const data = [{
        id: "a/model",
        name: `generation-${generation}`,
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
        supported_parameters: ["tools"],
      }];
      return {
        status: 200, truncated: false, contentType: "application/json",
        body: new TextEncoder().encode(JSON.stringify({ data, total_count: data.length, links: { next: null } })),
      };
    },
  };
  const scheduler = new ModelRouterCatalogRefresher(deps);
  function roleClient(role: "user" | "admin") {
    const transport = createRouterTransport((routes) =>
      registerModelRouters(routes, {
        getSession: async () => ({ user: { id: "u1", role } }),
        integration: deps.integration,
        store,
        orgSecret: { listSecrets },
        refresh: (id, { connection }) => refreshRouterCatalog(id, { ...deps, connection }),
      }),
    );
    return createClient(ModelRouterService, transport);
  }
  const user = roleClient("user");
  const admin = roleClient("admin");

  async function runSchedule(): Promise<void> {
    const before = lookup.mock.calls.length;
    await scheduler.runOnce();
    expect(lookup).toHaveBeenCalledTimes(before + 1);
  }

  async function assertDisconnected(): Promise<void> {
    const before = requests.length;
    expect((await admin.listModelRouters({})).routers[0]).toMatchObject({
      credentialConfigured: false, credentialSecret: "openrouter.api_key",
    });
    expect((await user.listModelRouters({})).routers).toEqual([]);
    await expect(user.listRouterModels(catalog)).rejects.toMatchObject({ code: Code.NotFound });
    await expect(admin.refreshRouterModels(router)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await runSchedule();
    expect(requests).toHaveLength(before);
  }

  async function assertSaved(generation: 1 | 2, userEnabled: boolean): Promise<void> {
    expect(await store.getModel("openrouter", "a/model")).toMatchObject({
      name: `generation-${generation}`, available: true, enabled: true, userEnabled,
    });
    const state = await store.getSyncState("openrouter");
    expect(state?.lastSuccessfulSyncAt?.toISOString()).toBe(`2026-12-16T00:00:0${generation}.000Z`);
    expect(state?.lastError).toBeNull();
  }

  const lookup = spyOn(orgSecret, "listSecrets").mockImplementation(listSecrets);
  try {
    await client.connect();
    await client.query(`SET search_path TO ${namespace}`);
    switch (phase) {
      case "seed":
        await assertDisconnected();
        await setGeneration(1);
        expect(requests).toHaveLength(0);
        await admin.refreshRouterModels(router);
        await admin.updateRouterModelPolicy({ ...model, userEnabled: true });
        await assertSaved(1, true);
        break;
      case "upgrade":
        await assertSaved(1, true);
        expect((await user.listRouterModels(catalog)).models[0].upstreamUrl).toBe("https://openrouter.ai/a/model");
        expect((await admin.listModelRouters({})).routers[0].egressHosts).toEqual(["us.openrouter.ai"]);
        expect(requests).toHaveLength(0);
        await runSchedule();
        await assertSaved(1, true);
        break;
      case "edit":
        await admin.updateRouterModelPolicy({ ...model, userEnabled: false });
        await assertSaved(1, false);
        break;
      case "rotate":
        await assertSaved(1, false);
        await setGeneration(2);
        expect(requests).toHaveLength(0);
        await admin.refreshRouterModels(router);
        expect(requests).toHaveLength(1);
        await assertSaved(2, false);
        await runSchedule();
        expect(requests).toHaveLength(2);
        await assertSaved(2, false);
        outage = true;
        await expect(admin.refreshRouterModels(router)).rejects.toMatchObject({ code: Code.ResourceExhausted });
        await runSchedule();
        expect(requests).toHaveLength(2);
        await assertSaved(2, false);
        outage = false;
        expect((await user.listModelRouters({})).routers.map(r => r.id)).toEqual(["openrouter"]);
        await setGeneration(0);
        await assertDisconnected();
        await assertSaved(2, false);
        break;
      case "rollback":
        await assertSaved(2, false);
        await assertDisconnected();
        await assertSaved(2, false);
        expect(requests).toHaveLength(0);
        await setGeneration(2);
        expect((await user.listModelRouters({})).routers.map(r => r.id)).toEqual(["openrouter"]);
        expect((await user.listRouterModels(catalog)).models).toEqual([]);
        expect(requests).toHaveLength(0);
        await admin.refreshRouterModels(router);
        await assertSaved(2, false);
        break;
      default:
        throw new Error("invalid router test phase");
    }
    expect(requests).toEqual(Array({ seed: 1, upgrade: 1, edit: 0, rotate: 2, rollback: 1 }[phase]).fill({
      provider: "openrouter", method: "GET",
      path: phase === "upgrade" || phase === "rotate"
        ? "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=0"
        : "/api/v1/models/user?output_modalities=text&supported_parameters=tools&sort=newest",
    }));
    console.log(`router-rollout ${phase} passed`);
  } finally {
    lookup.mockRestore();
    await client.end();
  }
});
