import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import { Pool } from "pg";

import { makeModelRouterStore } from "../db/model-routers.ts";
import * as schema from "../db/schema.ts";
import { RunIntegrationOpResponseSchema } from "../gen/engram/app/v1/integration_op_pb.ts";
import { ModelRouterService } from "../gen/engram/app/v1/model_router_pb.ts";
import { OrgSecretService } from "../gen/engram/app/v1/org_secret_pb.ts";
import { runIntegrationOp, type IntegrationOpClient, type RunOpDeps } from "../integrations/run-op.ts";
import { refreshRouterCatalog } from "../model-routers/catalog.ts";
import { registerModelRouters } from "../rpc/model-routers.ts";
import { registerOrgSecret, type GetSession, type OrgSecretClient } from "../rpc/org-secret.ts";
import { buildServer } from "../server.ts";

const { ROUTER_TEST_SCHEMA: namespace, ROUTER_TEST_PHASE: phase, ROUTER_TEST_WEB: web } = process.env;
const generations = new Map([
  ["seed", 0], ["upgrade", 1], ["edit", 2], ["rotate", 3], ["rollback", 3],
]);

async function runPanel(cwd: string, baseUrl: string) {
  // The service must keep handling RPCs while Vitest runs.
  const panel = Bun.spawn([
    "node", "node_modules/vitest/vitest.mjs", "run", "--no-color", "--silent=false",
    "src/components/settings/ModelRoutersPanel.rollout.test.tsx",
  ], {
    cwd, env: { ...process.env, ROUTER_TEST_URL: baseUrl },
    stdout: "pipe", stderr: "inherit", timeout: 30_000, killSignal: "SIGKILL",
  });
  const [code, output] = await Promise.all([panel.exited, new Response(panel.stdout).text()]);
  process.stdout.write(output);
  expect(code).toBe(0);
  expect(output.split(/\r?\n/)).toContain(`router-panel ${phase} passed`);
}

test.skipIf(!web && !phase && !namespace)(`OpenRouter settings ${phase ?? "(paired run only)"}`, async () => {
  if (!namespace || !/^router_test_[0-9a-f]{32}$/.test(namespace)) throw new Error("invalid router test schema");
  if (!process.env.ORCHESTRATOR_DATABASE_URL || !web || !phase) throw new Error("missing router test settings");
  const expectedGeneration = generations.get(phase);
  if (expectedGeneration === undefined) throw new Error("invalid router phase");
  const saves = ["upgrade", "edit", "rotate"].includes(phase);
  const prior = saves ? expectedGeneration - 1 : expectedGeneration;
  const pool = new Pool({
    connectionString: process.env.ORCHESTRATOR_DATABASE_URL,
    options: `-c search_path=${namespace}`,
  });
  const store = makeModelRouterStore(drizzle(pool, { schema }));
  const requests: Parameters<IntegrationOpClient["runIntegrationOp"]>[0][] = [];
  let writes = 0;

  async function fixture() {
    const { rows } = await pool.query<{ host: string; generation: number }>("SELECT host, generation FROM fixture_key");
    return rows[0];
  }
  const secret = {
    name: "openrouter.api_key", keyId: "fixture",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
  const orgSecret: OrgSecretClient = {
    listSecrets: async () => ({ secrets: (await fixture()).generation ? [secret] : [] }),
    async putSecret({ name, value }) {
      writes++;
      if (!saves || writes !== 1 || name !== secret.name || value !== `fixture-${phase}`) {
        throw new Error("unexpected secret write");
      }
      const { rowCount } = await pool.query("UPDATE fixture_key SET generation = generation + 1 WHERE generation = $1", [prior]);
      if (rowCount !== 1) throw new Error("unexpected prior key generation");
      return { secret };
    },
    deleteSecret: async () => { throw new Error("unexpected secret deletion"); },
  };
  const integration: RunOpDeps = {
    connectors: { list: async () => [] },
    settingsFor: async () => ({ api_host: (await fixture()).host }),
    integrationOp: {
      async runIntegrationOp(request) {
        requests.push(request);
        const { generation } = await fixture();
        if (!generation || generation !== expectedGeneration || requests.length !== 1) {
          throw new Error("unexpected catalog request");
        }
        const data = [{
          id: "a/model",
          name: `generation-${generation}${phase === "rollback" ? "-refreshed" : ""}`,
          architecture: { input_modalities: ["text"], output_modalities: ["text"] },
          supported_parameters: ["tools"],
        }];
        return create(RunIntegrationOpResponseSchema, {
          status: 200, contentType: "application/json",
          body: new TextEncoder().encode(JSON.stringify({ data, total_count: data.length, links: { next: null } })),
        });
      },
      resolveIntegrationCredential: async () => { throw new Error("unexpected credential resolution"); },
    },
  };
  const getSession: GetSession = async (headers) => ({
    user: { id: "u1", role: headers.has("x-member") ? "user" : "admin" },
  });
  const server = buildServer(new Hono(), (router) => {
    registerOrgSecret(router, { getSession, orgSecret });
    registerModelRouters(router, {
      getSession, orgSecret, integration, store,
      refresh: (id, { connection }) => refreshRouterCatalog(id, {
        store, connection, integration, fetch: (provider, request) => runIntegrationOp(provider, request, integration),
      }),
    });
  });
  try {
    expect(await fixture()).toEqual({ host: "us.openrouter.ai", generation: prior });
    expect((await store.getModel("openrouter", "a/model"))?.name).toBe(prior ? `generation-${prior}` : undefined);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing server port");
    const baseUrl = `http://127.0.0.1:${address.port}/rpc`;
    const member = createConnectTransport({ baseUrl, httpVersion: "1.1" });
    const options = { headers: { "x-member": "1" } };
    await expect(createClient(OrgSecretService, member).putSecret({
      name: secret.name, value: "forbidden",
    }, options)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(createClient(ModelRouterService, member).refreshRouterModels({
      routerId: "openrouter",
    }, options)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(writes).toBe(0);
    expect(requests).toHaveLength(0);

    await runPanel(web, baseUrl);
    expect(writes).toBe(saves ? 1 : 0);
    expect(requests).toHaveLength(phase === "seed" ? 0 : 1);
    for (const request of requests) {
      expect(request).toMatchObject({
        provider: "openrouter", host: "us.openrouter.ai", method: "GET",
        path: phase === "edit" || phase === "rotate"
          ? "/api/v1/models/user?output_modalities=text&sort=newest&limit=100&offset=0"
          : "/api/v1/models/user?output_modalities=text&supported_parameters=tools&sort=newest",
        credential: { injects: [expect.objectContaining({ secretRef: "openrouter.api_key" })] },
      });
    }
    const { generation: savedGeneration } = await fixture();
    expect(savedGeneration).toBe(expectedGeneration);
    console.log(`router-settings ${phase} passed`);
  } finally {
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
      }
    } finally {
      await pool.end();
    }
  }
}, 45_000);
