import { describe, expect, spyOn, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { z } from "zod";

import { integrationOp, orgSecret } from "../control-plane/client.ts";
import { makeBackgroundModelGrantStore } from "../db/background-model-grants.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { captureLegacyTitle } from "../db/legacy-title-binding.ts";
import { makeRouterInventoryStore } from "../db/router-inventory.ts";
import * as schema from "../db/schema.ts";
import { ResolveIntegrationCredentialResponseSchema } from "../gen/engram/app/v1/integration_op_pb.ts";
import { ListSecretsResponseSchema } from "../gen/engram/app/v1/org_secret_pb.ts";
import { invalidateIntegrationClient } from "../integrations/clients.ts";
import type { TitleChoice } from "../model-routers/background.ts";
import { generateTitleForChoice } from "../model-routers/title.ts";
import { withTitleDatabase } from "./title-database.ts";

const key = {
  purpose: "title",
  routerId: "openrouter",
  modelId: "deepseek/deepseek-v4-flash",
  configurationRevision: "openrouter:v1:openrouter.ai",
} as const;
const original = {
  ...key,
  version: 1,
  kind: "route",
  operation: "generate_text",
  protocol: "openai_chat_completions",
  apiOperation: "chat.completions",
  adapterVersion: "1",
  policyRevision: "title:v1:original:1",
} satisfies TitleChoice;
const selection = { ...original, modelId: "text/only", policyRevision: "title:v1:inventory:1" };
const target = {
  id: selection.modelId,
  label: "Text",
  protocols: [original.protocol],
  features: ["text"],
};
const input = {
  system: "system text",
  prompt: "private prompt",
  schema: z.object({ title: z.string().trim().min(1).max(120) }),
};
const title = "Check a saved target";

function completion(content = JSON.stringify({ title: " " + title + " " }), finish = "stop") {
  return Response.json({
    id: "reply",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }],
    usage: { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1, cost: 0.1 },
  });
}

function provider() {
  const requests: Request[] = [];
  const state = {
    connected: true,
    generation: 1,
    beforeCredential: async (): Promise<void> => {},
    reply: () => completion(),
  };
  invalidateIntegrationClient(key.routerId);
  const list = spyOn(orgSecret, "listSecrets").mockImplementation(async () =>
    create(ListSecretsResponseSchema, {
      secrets: state.connected
        ? [{ name: "openrouter.api_key", createdAt: "1", updatedAt: String(state.generation) }]
        : [],
    }),
  );
  const resolve = spyOn(integrationOp, "resolveIntegrationCredential").mockImplementation(
    async () => {
      await state.beforeCredential();
      return create(ResolveIntegrationCredentialResponseSchema, {
        credential: { cred: { case: "bearer", value: { token: "private-token" } } },
      });
    },
  );
  const http = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: URL | RequestInfo, init?: RequestInit) => {
        requests.push(new Request(url, init));
        return state.reply();
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  return {
    state,
    requests,
    resolve,
    restore() {
      http.mockRestore();
      resolve.mockRestore();
      list.mockRestore();
      invalidateIntegrationClient(key.routerId);
    },
  };
}

function routingTest(name: string, run: (context: ReturnType<typeof setup>) => Promise<void>) {
  test(name, () =>
    withTitleDatabase(async (pool) => {
      const context = setup(pool);
      try {
        await run(context);
      } finally {
        context.restore();
      }
    }),
  );
}

function setup(pool: Pool) {
  const db = drizzle(pool, { schema });
  return {
    ...provider(),
    db,
    pool,
    grants: makeBackgroundModelGrantStore(db),
    inventory: makeRouterInventoryStore(db),
    generate: (choice: TitleChoice | null) => generateTitleForChoice(choice, input, db),
  };
}

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("title dispatch", () => {
  routingTest(
    "only an absent choice can use the original model before capture",
    async ({ db, grants, generate, requests }) => {
      expect(await generate({ version: 1, kind: "skip", purpose: "title" })).toBeNull();
      expect(await generate(original)).toBeNull();
      expect(await generate(null)).toBe(title);
      expect(await db.select().from(schema.integrationConnection)).toEqual([]);
      expect(await db.select().from(schema.legacyTitleBinding)).toEqual([]);
      expect(await grants.read(key)).toBeNull();
      await grants.compareAndSet(key, null, "granted");
      expect(await generate(original)).toBeNull();
      await grants.compareAndSet(key, 1, "revoked");
      expect(await generate(null)).toBeNull();
      await captureLegacyTitle(db);
      expect(await generate(null)).toBeNull();
      expect(requests).toHaveLength(1);
    },
  );

  routingTest(
    "the singleton covers only its exact key, adapter and current grant revision",
    async ({ db, grants, generate, state, requests }) => {
      await captureLegacyTitle(db);
      await grants.compareAndSet(selection, null, "granted");
      expect(await generate(null)).toBe(title);
      expect(await generate(original)).toBe(title);
      for (const change of [
        { routerId: "other" },
        { modelId: selection.modelId },
        { protocol: "openai_responses" },
        { apiOperation: "responses" },
        { adapterVersion: "2" },
        { policyRevision: "title:v1:inventory:1" },
        { configurationRevision: "openrouter:v1:eu.openrouter.ai" },
      ]) {
        expect(await generate({ ...original, ...change })).toBeNull();
      }
      state.connected = false;
      expect(await generate(original)).toBeNull();
      state.connected = true;
      state.generation++;
      await grants.compareAndSet(key, 1, "revoked");
      expect(await generate(original)).toBeNull();
      await grants.compareAndSet(key, 2, "granted");
      expect(await generate(original)).toBeNull();
      expect(await generate({ ...original, policyRevision: "title:v1:original:3" })).toBe(title);
      expect(requests).toHaveLength(3);
    },
  );

  routingTest(
    "host drift cannot move a queued title or its original exception",
    async ({ db, grants, generate, requests }) => {
      const connections = makeIntegrationConnectionStore(db);
      const row = await connections.ensureDefault("openrouter", "Router");
      await connections.setConfig(row.id, { settings: { api_host: "eu.openrouter.ai" } });
      await captureLegacyTitle(db);
      const regional = { ...original, configurationRevision: "openrouter:v1:eu.openrouter.ai" };
      expect(await generate(regional)).toBe(title);
      expect(requests[0].url).toBe("https://eu.openrouter.ai/api/v1/chat/completions");
      await connections.setConfig(row.id, {});
      await grants.compareAndSet(key, null, "granted");
      expect(await generate(null)).toBeNull();
      expect(await generate(original)).toBeNull();
      expect(await generate(regional)).toBeNull();
      expect(requests).toHaveLength(1);
    },
  );

  routingTest(
    "text-only discovery and permission are independent of session policy",
    async ({ db, grants, inventory, generate, requests }) => {
      await captureLegacyTitle(db);
      await inventory.publish({ ...selection, operation: "session" }, [target], new Date(1));
      await inventory.publish(
        { ...selection, configurationRevision: "elsewhere" },
        [target],
        new Date(1),
      );
      const other = { ...selection, modelId: "text/other" };
      await grants.compareAndSet({ ...other, purpose: "decision" }, null, "granted");
      await grants.compareAndSet(selection, null, "granted");
      expect(await generate(selection)).toBeNull();
      await inventory.recordFailure(selection, "failed", new Date(1));
      expect(await generate(selection)).toBeNull();
      await inventory.publish(selection, [target, { ...target, id: other.modelId }], new Date(2));
      expect(await generate(other)).toBeNull();
      await inventory.recordFailure(selection, "failed", new Date(3));
      expect(await generate(selection)).toBe(title);
      expect(requests).toHaveLength(1);
      const request = requests[0];
      expect(request.url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(request.headers.get("Authorization")).toBe("Bearer private-token");
      expect(await request.json()).toMatchObject({
        model: selection.modelId,
        messages: [
          { role: "system", content: [{ type: "text", text: input.system }] },
          { role: "user", content: input.prompt },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            schema: {
              required: ["title"],
              properties: { title: { type: "string", minLength: 1, maxLength: 120 } },
            },
          },
        },
      });
      await inventory.publish(selection, [], new Date(4));
      expect(await generate(selection)).toBeNull();
      expect(requests).toHaveLength(1);
    },
  );

  routingTest(
    "a fresh choice of the original model requires valid text capabilities",
    async ({ db, pool, inventory, generate, requests }) => {
      await captureLegacyTitle(db);
      const choice = { ...selection, modelId: key.modelId };
      const matching = { ...target, id: key.modelId };
      await inventory.publish(choice, [matching], new Date(1));
      expect(await generate(choice)).toBe(title);
      for (const targets of [
        [matching, matching],
        [{ ...matching, protocols: ["other"] }],
        [{ ...matching, features: ["tools"] }],
        [{ ...matching, protocols: original.protocol }],
        [{ ...matching, features: ["text", null] }],
        [{ ...matching, label: 42 }],
        [{ ...matching, label: "   " }],
        [matching, null],
      ]) {
        await pool.query("UPDATE router_inventory SET targets = $1", [JSON.stringify(targets)]);
        expect(await generate(choice)).toBeNull();
      }
      expect(requests).toHaveLength(1);
    },
  );

  routingTest(
    "revocation during credential lookup prevents the HTTP request",
    async ({ db, grants, generate, state, resolve, requests }) => {
      await captureLegacyTitle(db);
      state.beforeCredential = async () => {
        await grants.compareAndSet(key, 1, "revoked");
      };
      expect(await generate(original)).toBeNull();
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(0);
    },
  );

  routingTest(
    "key removal during credential lookup skips the title",
    async ({ db, generate, state, requests }) => {
      await captureLegacyTitle(db);
      state.beforeCredential = async () => {
        state.connected = false;
      };
      expect(await generate(original)).toBeNull();
      expect(requests).toHaveLength(0);
    },
  );

  routingTest(
    "host change during credential lookup skips the title",
    async ({ db, generate, state, requests }) => {
      const connections = makeIntegrationConnectionStore(db);
      const row = await connections.ensureDefault("openrouter", "Router");
      await captureLegacyTitle(db);
      state.beforeCredential = async () => {
        await connections.setConfig(row.id, { settings: { api_host: "us.openrouter.ai" } });
      };
      expect(await generate(original)).toBeNull();
      expect(requests).toHaveLength(0);
    },
  );

  routingTest(
    "key rotation during credential lookup permits a new attempt for the same grant",
    async ({ db, generate, state, requests }) => {
      await captureLegacyTitle(db);
      state.beforeCredential = async () => {
        state.generation++;
      };
      await expect(generate(original)).rejects.toThrow(/^Could not generate a task title\.$/);
      expect(requests).toHaveLength(0);
      state.beforeCredential = async () => {};
      expect(await generate(original)).toBe(title);
      expect(requests).toHaveLength(1);
    },
  );

  routingTest(
    "unreadable settings during credential lookup return a safe transient error",
    async ({ db, generate, state, requests }) => {
      const connections = makeIntegrationConnectionStore(db);
      const row = await connections.ensureDefault("openrouter", "Router");
      await captureLegacyTitle(db);
      state.beforeCredential = async () => {
        await connections.setConfig(row.id, { settings: { api_host: "private.invalid" } });
      };
      await expect(generate(original)).rejects.toThrow(/^Could not generate a task title\.$/);
      expect(requests).toHaveLength(0);
    },
  );

  routingTest(
    "a failed inventory read cannot fall back or expose database details",
    async ({ pool, grants, generate, requests }) => {
      await grants.compareAndSet(selection, null, "granted");
      await pool.query("ALTER TABLE router_inventory RENAME TO unavailable_inventory");
      const error = await generate(selection).catch((err: unknown) => err);
      expect(String(error)).toBe("Error: Could not generate a task title.");
      expect(error).not.toHaveProperty("cause");
      expect(requests).toHaveLength(0);
    },
  );

  routingTest(
    "a refresh during credential lookup can remove the selected target",
    async ({ grants, inventory, generate, state, requests }) => {
      await grants.compareAndSet(selection, null, "granted");
      await inventory.publish(selection, [target], new Date(1));
      state.beforeCredential = () => inventory.publish(selection, [], new Date(2));
      expect(await generate(selection)).toBeNull();
      expect(requests).toHaveLength(0);
    },
  );

  routingTest(
    "an incomplete or invalid result cannot supply a title",
    async ({ db, generate, state, requests }) => {
      await captureLegacyTitle(db);
      for (const reply of [
        () => completion(undefined, "length"),
        () => completion("invalid"),
        () => completion('{"title":42}'),
        () => completion('{"title":"  "}'),
        () => completion(JSON.stringify({ title: "a".repeat(121) })),
      ]) {
        state.reply = reply;
        expect(await generate(original)).toBeNull();
      }
      expect(requests).toHaveLength(5);
    },
  );

  routingTest(
    "each attempt makes one exchange and returns only a safe error",
    async ({ db, generate, state, requests }) => {
      await captureLegacyTitle(db);
      const failure = (status: number) =>
        Response.json(
          { error: { code: status, message: "private prompt private-token" } },
          { status },
        );
      state.reply = () => failure(429);
      const error = await generate(original).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toBe("Error: Could not generate a task title.");
      expect(error).not.toHaveProperty("cause");
      expect(requests).toHaveLength(1);
      state.reply = () => failure(401);
      expect(await generate(original)).toBeNull();
      state.reply = () => Response.redirect("https://other.invalid/", 307);
      expect(await generate(original)).toBeNull();
      expect(requests).toHaveLength(3);
      expect(requests[2].redirect).toBe("error");
    },
  );
});
