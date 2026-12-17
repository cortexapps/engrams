import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { captureLegacyTitle } from "../db/legacy-title-binding.ts";
import * as schema from "../db/schema.ts";
import type { TitleChoice } from "../model-routers/background.ts";
import { generateTitleForChoice } from "../model-routers/title.ts";
import {
  completion,
  key,
  original,
  selection,
  target,
  title,
  withTitleProvider,
  type TitleFixture,
} from "./title-provider.ts";

const input = {
  system: "system text",
  prompt: "private prompt",
  schema: z.object({ title: z.string().trim().min(1).max(120) }),
};

function routingTest(
  name: string,
  run: (
    context: TitleFixture & {
      generate: (choice: TitleChoice | null) => Promise<string | null>;
    },
  ) => Promise<void>,
) {
  test(name, () =>
    withTitleProvider((context) =>
      run({ ...context, generate: (choice) => generateTitleForChoice(choice, input, context.db) }),
    ),
  );
}

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("title dispatch", () => {
  routingTest(
    "active titles require saved choices even during rollback",
    async ({ db, grants, inventory, generate, list, resolve, requests }) => {
      await captureLegacyTitle(db);
      await grants.compareAndSet(selection, null, "granted");
      await inventory.publish(selection, [target], new Date(1));
      expect(await generate(null)).toBe(title);
      expect(requests).toHaveLength(1);
      list.mockClear();
      for (const admissionOpen of [true, false]) {
        await db
          .update(schema.titleRouteRollout)
          .set({ active: true, minimumReader: 1, admissionOpen });
        expect(await generate(null)).toBeNull();
      }
      expect(await generate({ version: 1, kind: "skip", purpose: "title" })).toBeNull();
      expect(list).not.toHaveBeenCalled();
      expect(requests).toHaveLength(1);
      expect(await generate(original)).toBe(title);
      expect(await generate(selection)).toBe(title);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(3);

      await db.update(schema.titleRouteRollout).set({ enabled: false });
      list.mockClear();
      for (const choice of [null, original, selection]) {
        expect(await generate(choice)).toBeNull();
      }
      expect(list).not.toHaveBeenCalled();
      await grants.compareAndSet(selection, 1, "revoked");
      await db.update(schema.titleRouteRollout).set({ enabled: true });
      expect(await generate(selection)).toBeNull();
      expect(requests).toHaveLength(3);
    },
  );

  for (const [change, choice, enabled] of [
    ["activation", null, true],
    ["shutdown without a choice", null, false],
    ["shutdown with a choice", original, false],
  ] as const) {
    routingTest(
      `rechecks title controls after a slow credential lookup: ${change}`,
      async ({ db, generate, state, requests }) => {
        await captureLegacyTitle(db);
        if (choice) {
          await db.update(schema.titleRouteRollout).set({ active: true, minimumReader: 1 });
        }
        state.beforeCredential = async () => {
          await db
            .update(schema.titleRouteRollout)
            .set({ active: true, minimumReader: 1, enabled });
        };
        const result = await generate(choice);
        expect(await db.select().from(schema.titleRouteRollout)).toMatchObject([
          { active: true, enabled },
        ]);
        expect(requests.length).toBe(0);
        expect(result).toBeNull();
      },
    );
  }

  routingTest(
    "a missing control during credential lookup returns a safe error and leaves skips valid",
    async ({ db, generate, state, requests }) => {
      await captureLegacyTitle(db);
      state.beforeCredential = async () => {
        await db.delete(schema.titleRouteRollout);
      };
      await expect(generate(original)).rejects.toThrow(/^Could not generate a task title\.$/);
      expect(await db.select().from(schema.titleRouteRollout)).toEqual([]);
      expect(await generate({ version: 1, kind: "skip", purpose: "title" })).toBeNull();
      expect(requests).toHaveLength(0);
    },
  );

  routingTest(
    "a provider request does not hold the control lock",
    async ({ pool, generate, state, requests }) => {
      state.reply = async () => {
        await pool.query("SELECT singleton FROM title_route_rollout FOR NO KEY UPDATE NOWAIT");
        return completion();
      };
      expect(await generate(null)).toBe(title);
      expect(requests).toHaveLength(1);
    },
  );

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
      expect(await generate(null)).toBe(title);
      expect(await generate(regional)).toBe(title);
      for (const request of requests) {
        expect(request.url).toBe("https://eu.openrouter.ai/api/v1/chat/completions");
        expect(await request.json()).toMatchObject({ model: key.modelId });
      }
      await connections.setConfig(row.id, {});
      await grants.compareAndSet(key, null, "granted");
      expect(await generate(null)).toBeNull();
      expect(await generate(original)).toBeNull();
      expect(await generate(regional)).toBeNull();
      expect(requests).toHaveLength(2);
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
    "HTTP and embedded errors make one exchange per attempt and return only a safe error",
    async ({ db, generate, state, requests }) => {
      await captureLegacyTitle(db);
      const attempt = async (status: number, code: string | number) => {
        state.reply = () =>
          Response.json({ error: { code, message: "private prompt private-token" } }, { status });
        const before = requests.length;
        const result = await generate(original).catch((err: unknown) => err);
        expect(requests).toHaveLength(before + 1);
        return result;
      };
      for (const [status, code] of [
        [429, 429],
        [200, 429],
        [200, 503],
        [200, "429"],
        [200, "503"],
        [200, 408],
        [200, 409],
      ] as const) {
        const error = await attempt(status, code);
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toBe("Error: Could not generate a task title.");
        expect(error).not.toHaveProperty("cause");
      }
      expect(await attempt(401, 401)).toBeNull();
      expect(await attempt(401, 503)).toBeNull();
      for (const code of [401, "401", " 503", "503x", "5e2", "503.0", 503.5, 600]) {
        expect(await attempt(200, code)).toBeNull();
      }
    },
  );
});
