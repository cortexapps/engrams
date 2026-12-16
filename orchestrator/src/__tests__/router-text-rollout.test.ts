import { expect, spyOn, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";

import { orgSecret } from "../control-plane/client.ts";
import { makeModelRouterStore } from "../db/model-routers.ts";
import { makeRouterInventoryStore } from "../db/router-inventory.ts";
import * as schema from "../db/schema.ts";
import { ModelRouterService } from "../gen/engram/app/v1/model_router_pb.ts";
import { ListSecretsResponseSchema } from "../gen/engram/app/v1/org_secret_pb.ts";
import type { IntegrationOpRequest } from "../integrations/run-op.ts";
import { refreshRouterCatalog } from "../model-routers/catalog.ts";
import { getRouterConnection } from "../model-routers/connected.ts";
import { registerModelRouters } from "../rpc/model-routers.ts";

const { ROUTER_TEST_SCHEMA: namespace, ROUTER_TEST_PHASE: phase, ORCHESTRATOR_DATABASE_URL } = process.env;
const paired = phase !== undefined || namespace !== undefined || process.env.ROUTER_TEXT_ROLLOUT === "1";
const us = { routerId: "openrouter", configurationRevision: "openrouter:v1:us.openrouter.ai", operation: "generate_text" };
const eu = { ...us, configurationRevision: "openrouter:v1:eu.openrouter.ai" };
const firstPage = "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=0";
const secondPage = "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=1";
const timestamp = (second: number) => new Date(Date.UTC(2026, 11, 16, 0, 0, second));

test.skipIf(!paired)("OpenRouter text inventory survives rollback and re-upgrade", async () => {
  if (!namespace || !/^router_test_[0-9a-f]{32}$/.test(namespace)) throw new Error("invalid router test schema");
  if (!ORCHESTRATOR_DATABASE_URL) throw new Error("missing ORCHESTRATOR_DATABASE_URL");
  const client = new Client({ connectionString: ORCHESTRATOR_DATABASE_URL });
  const db = drizzle(client, { schema });
  const store = makeModelRouterStore(db);
  const inventory = makeRouterInventoryStore(db);
  const requests: Array<IntegrationOpRequest & { provider: string }> = [];

  async function listSecrets() {
    const { rows } = await client.query<{ generation: number }>("SELECT generation FROM fixture_key");
    const updatedAt = timestamp(rows[0].generation).toISOString();
    return create(ListSecretsResponseSchema, {
      secrets: [{ name: "openrouter.api_key", createdAt: timestamp(0).toISOString(), updatedAt }],
    });
  }
  const integration = (host: string) => ({
    connectors: { list: async () => [] },
    settingsFor: async () => ({ api_host: host }),
  });
  const admin = createClient(ModelRouterService, createRouterTransport(routes => registerModelRouters(routes, {
    getSession: async () => ({ user: { id: "u1", role: "admin" } }),
    orgSecret: { listSecrets },
    store,
    integration: integration("us.openrouter.ai"),
  })));

  function scan(second: number, label: string, host = "us.openrouter.ai") {
    const shared = {
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      endpoints: ["/api/v1/chat/completions"],
    };
    const title = { ...shared, id: "a/no-tools", name: label, supported_parameters: [] };
    const model = { ...shared, id: "a/model", name: "Session", supported_parameters: ["tools"] };
    return {
      now: () => timestamp(second),
      integration: integration(host),
      fetch: async (provider: string, request: IntegrationOpRequest) => {
        requests.push({ provider, ...request });
        const regional = host === "eu.openrouter.ai";
        const data = regional ? [title] : [title, model];
        const links = { next: regional ? "/api/v1/models?offset=1" : null };
        return {
          status: request.path === secondPage ? 503 : 200,
          truncated: false,
          contentType: "application/json",
          body: new TextEncoder().encode(JSON.stringify({ data, total_count: 2, links })),
        };
      },
    };
  }

  async function connection() {
    const current = await getRouterConnection("openrouter");
    if (!current) throw new Error("OpenRouter is not ready");
    return current;
  }

  async function refreshSession(second: number) {
    await refreshRouterCatalog("openrouter", { ...scan(second, "Session only"), store, connection: await connection() });
  }

  async function refreshText(second: number, label: string, host?: string) {
    const { refreshRouterTextInventory } = await import("../model-routers/catalog.ts");
    await refreshRouterTextInventory("openrouter", {
      ...scan(second, label, host), textInventory: inventory, connection: await connection(),
    });
  }

  async function sessionState() {
    return {
      catalog: await store.listModels("openrouter", "admin"),
      policy: (await client.query("SELECT * FROM router_model_policy")).rows,
      sync: await store.getSyncState("openrouter"),
    };
  }

  async function assertSession(second: number, userEnabled: boolean) {
    expect(await store.getModel("openrouter", "a/model")).toMatchObject({
      available: true, enabled: true, userEnabled, updatedAt: timestamp(second),
    });
    expect(await store.getModel("openrouter", "a/no-tools")).toBeNull();
    expect(await store.getSyncState("openrouter")).toMatchObject({
      lastAttemptAt: timestamp(second), lastSuccessfulSyncAt: timestamp(second), lastError: null,
    });
    expect((await store.listModels("openrouter", "user")).map(m => m.modelId)).toEqual(userEnabled ? ["a/model"] : []);
    expect((await store.listModels("openrouter", "programmatic")).map(m => m.modelId)).toEqual(["a/model"]);
  }

  async function assertText(second: number, label: string) {
    expect(await inventory.read(us)).toEqual({
      targets: [
        { id: "a/no-tools", label, protocols: ["openai_chat_completions"], features: ["text"] },
        { id: "a/model", label: "Session", protocols: ["openai_chat_completions"], features: ["text"] },
      ],
      lastSuccessfulSyncAt: timestamp(second), lastAttemptAt: timestamp(second), lastError: null,
    });
  }

  const lookup = spyOn(orgSecret, "listSecrets").mockImplementation(listSecrets);
  try {
    await client.connect();
    await client.query(`SET search_path TO ${namespace}`);
    const policy = { routerId: "openrouter", modelId: "a/model", enabled: true };
    switch (phase) {
      case "seed":
        await refreshSession(1);
        await admin.updateRouterModelPolicy({ ...policy, userEnabled: true });
        await assertSession(1, true);
        expect(await inventory.read(us)).toBeNull();
        break;
      case "upgrade": {
        await assertSession(1, true);
        expect(await inventory.read(us)).toBeNull();
        const seed = await sessionState();
        await refreshText(2, "Title");
        expect(await sessionState()).toEqual(seed);
        await assertText(2, "Title");
        break;
      }
      case "edit":
        await assertSession(1, true);
        await assertText(2, "Title");
        await admin.updateRouterModelPolicy({ ...policy, userEnabled: false });
        await assertSession(1, false);
        await refreshSession(3);
        await assertSession(3, false);
        await assertText(2, "Title");
        break;
      case "rotate": {
        await assertSession(3, false);
        await assertText(2, "Title");
        const original = await connection();
        await client.query("UPDATE fixture_key SET generation = 2");
        expect(await original.isCurrent()).toBe(false);
        const { ModelRouterCatalogRefresher } = await import("../model-routers/catalog.ts");
        await new ModelRouterCatalogRefresher({ ...scan(4, "Updated"), store, textInventory: inventory }).runOnce();
        await assertSession(4, false);
        await assertText(4, "Updated");
        const saved = await sessionState();
        expect(await inventory.read(eu)).toBeNull();
        await expect(refreshText(5, "Partial", "eu.openrouter.ai")).rejects.toThrow("discovery_failed");
        expect(await sessionState()).toEqual(saved);
        await assertText(4, "Updated");
        break;
      }
      case "rollback":
        await assertSession(4, false);
        await assertText(4, "Updated");
        await refreshSession(6);
        await assertSession(6, false);
        await assertText(4, "Updated");
        break;
      case "recover": {
        await assertSession(6, false);
        await assertText(4, "Updated");
        expect(requests).toHaveLength(0);
        const saved = await sessionState();
        await refreshText(7, "Recovered");
        await assertText(7, "Recovered");
        expect(await sessionState()).toEqual(saved);
        await assertSession(6, false);
        break;
      }
      default:
        throw new Error("invalid router test phase");
    }
    if (phase === "rotate" || phase === "rollback" || phase === "recover") {
      expect(await inventory.read(eu)).toEqual({
        targets: null, lastSuccessfulSyncAt: null, lastAttemptAt: timestamp(5), lastError: "discovery_failed",
      });
    }
    expect((await admin.listModelRouters({})).routers[0]).toMatchObject({
      id: "openrouter", credentialConfigured: true, credentialSecret: "openrouter.api_key", egressHosts: ["us.openrouter.ai"],
    });
    const first = { provider: "openrouter", method: "GET", expectedHost: "us.openrouter.ai", path: firstPage };
    expect(requests).toEqual(phase === "rotate" ? [
      first,
      { ...first, expectedHost: "eu.openrouter.ai" },
      { ...first, expectedHost: "eu.openrouter.ai", path: secondPage },
    ] : [first]);
    console.log(`router-text ${phase} requests ${requests.length}`);
    console.log(`router-rollout ${phase} passed`);
  } finally {
    lookup.mockRestore();
    await client.end();
  }
});
