import { expect, spyOn, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";

import { orgSecret } from "../control-plane/client.ts";
import { makeModelRouterStore } from "../db/model-routers.ts";
import * as schema from "../db/schema.ts";
import { ListSecretsResponseSchema } from "../gen/engram/app/v1/org_secret_pb.ts";
import { ModelRouterCatalogRefresher } from "../model-routers/catalog.ts";

const { ROUTER_TEST_SCHEMA: namespace, ROUTER_TEST_PHASE: phase, ORCHESTRATOR_DATABASE_URL } = process.env;
const oldPath = "/api/v1/models/user?output_modalities=text&supported_parameters=tools&sort=newest";
const page = "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=";
const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));

test.skipIf(!namespace && !phase)("OpenRouter catalog survives a mixed release", async () => {
  if (!namespace || !/^router_test_[0-9a-f]{32}$/.test(namespace) || !ORCHESTRATOR_DATABASE_URL) {
    throw new Error("Missing rollout database");
  }
  const pg = new Client({ connectionString: ORCHESTRATOR_DATABASE_URL });
  const db = drizzle(pg, { schema });
  const store = makeModelRouterStore(db);
  const current = phase === "upgrade" || phase === "rotate" || phase === "recover";
  let key = 1;
  let outage = false;
  const lookup = spyOn(orgSecret, "listSecrets").mockImplementation(async () => {
    if (outage) throw new Error("metadata unavailable");
    return create(ListSecretsResponseSchema, {
      secrets: key ? [{ name: "openrouter.api_key", createdAt: "1", updatedAt: String(key) }] : [],
    });
  });

  async function refresh(n: number, truncated = false) {
    const paths: string[] = [];
    const scheduler = new ModelRouterCatalogRefresher({
      store,
      textInventory: current ? (await import("../db/router-inventory.ts")).makeRouterInventoryStore(db) : undefined,
      integration: { connectors: { list: async () => [] }, settingsFor: async () => ({ api_host: "us.openrouter.ai" }) },
      now: () => stamp(n),
      fetch: async (provider, { path, method }) => {
        paths.push(method + " " + provider + " " + path);
        const first = path === page + "0";
        const data = [{
          id: first ? "a/title" : "a/model", name: "generation-" + n,
          architecture: { input_modalities: ["text"], output_modalities: ["text"] },
          supported_parameters: first ? [] : ["tools"], endpoints: ["/api/v1/chat/completions"],
        }];
        const links = { next: first ? "/api/v1/models?offset=1" : null };
        return {
          status: 200, contentType: "application/json", truncated: truncated && !first,
          body: new TextEncoder().encode(JSON.stringify({ data, total_count: current ? 2 : 1, links })),
        };
      },
    });
    await scheduler.runOnce();
    const expected = !key || outage ? [] : current ? [page + "0", page + "1"] : [oldPath];
    expect(paths).toEqual(expected.map(path => "GET openrouter " + path));
  }

  async function saved(session: number, userEnabled: boolean, text?: number) {
    expect(await store.getModel("openrouter", "a/model")).toMatchObject({
      name: "generation-" + session, available: true, enabled: true, userEnabled,
    });
    expect((await store.getSyncState("openrouter"))?.lastSuccessfulSyncAt).toEqual(stamp(session));
    expect(await store.getModel("openrouter", "a/title")).toBeNull();
    if (text === undefined) return;
    // The previous service cannot read the text inventory itself.
    const { rows } = await pg.query(`
      SELECT targets, last_successful_sync_at FROM router_inventory
      WHERE router_id = 'openrouter' AND configuration_revision = 'openrouter:v1:us.openrouter.ai'
      AND operation = 'generate_text'
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0].last_successful_sync_at).toEqual(stamp(text));
    expect(rows[0].targets).toContainEqual(expect.objectContaining({ id: "a/title", label: "generation-" + text }));
  }

  try {
    await pg.connect();
    await pg.query("SET search_path TO " + namespace);
    switch (phase) {
      case "seed":
        await refresh(1);
        expect(await store.getModel("openrouter", "a/model")).toMatchObject({ enabled: false, userEnabled: false });
        await store.updatePolicy("openrouter", "a/model", true, true);
        await saved(1, true);
        break;
      case "upgrade":
        await saved(1, true);
        await refresh(2);
        await saved(2, true, 2);
        break;
      case "edit":
        await saved(2, true, 2);
        await store.updatePolicy("openrouter", "a/model", true, false);
        await refresh(3);
        await saved(3, false, 2);
        break;
      case "rotate":
        await refresh(4, true);
        await saved(3, false, 2);
        expect((await store.getSyncState("openrouter"))?.lastError).toBeTruthy();
        key = 2;
        await refresh(5);
        expect((await store.getSyncState("openrouter"))?.lastError).toBeNull();
        outage = true;
        await refresh(6);
        outage = false;
        key = 0;
        await refresh(7);
        await saved(5, false, 5);
        break;
      case "rollback":
        await saved(5, false, 5);
        await refresh(8);
        await saved(8, false, 5);
        break;
      case "recover":
        await saved(8, false, 5);
        await refresh(9);
        await saved(9, false, 9);
        break;
      default:
        throw new Error("Invalid rollout phase");
    }
    console.log(`router-rollout ${phase} passed`);
  } finally {
    lookup.mockRestore();
    await pg.end();
  }
});
