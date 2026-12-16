import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";

import { makeModelRouterStore } from "../db/model-routers.ts";
import * as schema from "../db/schema.ts";
import { refreshRouterCatalog } from "../model-routers/catalog.ts";
import { getModelRouterDefinition } from "../model-routers/registry.ts";

const { ROUTER_TEST_SCHEMA: namespace, ROUTER_TEST_PHASE: phase, ORCHESTRATOR_DATABASE_URL } = process.env;
const paired = phase !== undefined || namespace !== undefined || process.env.ROUTER_DISCOVERY_ROLLOUT === "1";
const oldPath = "/api/v1/models/user?output_modalities=text&supported_parameters=tools&sort=newest";
const firstPage = "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=0";
const secondPage = "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=1";
const architecture = { input_modalities: ["text"], output_modalities: ["text"] };
const timestamp = (second: number) => new Date(Date.UTC(2026, 11, 16, 0, 0, second));

test.skipIf(!paired)("OpenRouter discovery survives upgrade and rollback", async () => {
  if (!namespace || !/^router_test_[0-9a-f]{32}$/.test(namespace)) throw new Error("invalid router test schema");
  if (!ORCHESTRATOR_DATABASE_URL) throw new Error("missing ORCHESTRATOR_DATABASE_URL");
  const client = new Client({ connectionString: ORCHESTRATOR_DATABASE_URL });
  const store = makeModelRouterStore(drizzle(client, { schema }));
  const paths: string[] = [];
  const paged = phase === "upgrade" || phase === "rotate";

  function responseBody(path: string, name: string) {
    const data = [{ id: "a/model", name, architecture, supported_parameters: ["tools"] }];
    if (!paged) return { data };
    if (path === secondPage) return { data, total_count: 2, links: { next: null } };
    return {
      data: [{ id: "a/no-tools", architecture, supported_parameters: [] }],
      total_count: 2,
      links: { next: "/api/v1/models?offset=1" },
    };
  }

  async function refresh(name: string, second: number, truncateAt?: string) {
    const router = getModelRouterDefinition("openrouter");
    const keyTime = timestamp(0).toISOString();
    const connection = await router?.checkReadiness({
      listSecrets: async () => ({
        secrets: [{ name: "openrouter.api_key", createdAt: keyTime, updatedAt: keyTime }],
      }),
    });
    if (!connection) throw new Error("OpenRouter is not ready");
    return refreshRouterCatalog("openrouter", {
      store,
      connection,
      now: () => timestamp(second),
      integration: {
        connectors: { list: async () => [] },
        settingsFor: async () => ({ api_host: "us.openrouter.ai" }),
      },
      fetch: async (provider, { method, path, expectedHost }) => {
        paths.push(path);
        expect(provider).toBe("openrouter");
        expect(method).toBe("GET");
        if (paged) expect(expectedHost).toBe("us.openrouter.ai");
        return {
          status: 200,
          truncated: path === truncateAt,
          contentType: "application/json",
          body: new TextEncoder().encode(JSON.stringify(responseBody(path, name))),
        };
      },
    });
  }

  async function assertSaved(name: string, second: number, userEnabled: boolean) {
    expect(await store.getModel("openrouter", "a/model")).toMatchObject({
      name, available: true, enabled: true, userEnabled, updatedAt: timestamp(second),
    });
    expect(await store.getModel("openrouter", "a/no-tools")).toBeNull();
    expect((await store.listModels("openrouter", "user")).map(m => m.modelId)).toEqual(userEnabled ? ["a/model"] : []);
    expect((await store.listModels("openrouter", "programmatic")).map(m => m.modelId)).toEqual(["a/model"]);
    expect((await store.getSyncState("openrouter"))?.lastSuccessfulSyncAt).toEqual(timestamp(second));
  }

  try {
    await client.connect();
    await client.query(`SET search_path TO ${namespace}`);
    switch (phase) {
      case "seed":
        await refresh("seeded", 1);
        expect(await store.getModel("openrouter", "a/model")).toMatchObject({ enabled: false, userEnabled: false });
        await store.updatePolicy("openrouter", "a/model", true, true);
        await assertSaved("seeded", 1, true);
        break;
      case "upgrade":
        await assertSaved("seeded", 1, true);
        await refresh("upgraded", 2);
        await assertSaved("upgraded", 2, true);
        break;
      case "edit":
        await assertSaved("upgraded", 2, true);
        await store.updatePolicy("openrouter", "a/model", true, false);
        await refresh("edited", 3);
        await assertSaved("edited", 3, false);
        break;
      case "rotate": {
        await assertSaved("edited", 3, false);
        await expect(refresh("incomplete", 4, secondPage)).rejects.toThrow("truncated");
        expect(paths).toEqual([firstPage, secondPage]);
        const failed = await store.getSyncState("openrouter");
        expect(failed?.lastAttemptAt).toEqual(timestamp(4));
        expect(failed?.lastError).toBeTruthy();
        await assertSaved("edited", 3, false);
        await refresh("recovered", 5);
        await assertSaved("recovered", 5, false);
        break;
      }
      case "rollback":
        await assertSaved("recovered", 5, false);
        await refresh("rolled back", 6);
        await assertSaved("rolled back", 6, false);
        break;
      default:
        throw new Error("invalid router test phase");
    }
    expect(paths).toEqual({
      seed: [oldPath],
      upgrade: [firstPage, secondPage],
      edit: [oldPath],
      rotate: [firstPage, secondPage, firstPage, secondPage],
      rollback: [oldPath],
    }[phase]);
    expect((await store.getSyncState("openrouter"))?.lastError).toBeNull();
    console.log(`router-discovery ${phase} requests ${paths.length}`);
    console.log(`router-rollout ${phase} passed`);
  } finally {
    await client.end();
  }
});
