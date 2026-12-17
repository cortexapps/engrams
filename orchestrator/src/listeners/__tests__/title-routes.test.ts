import { describe, expect, test } from "bun:test";

import {
  completion,
  key,
  original,
  selection,
  target,
  title,
  withTitleProvider,
  type TitleFixture,
} from "../../__tests__/title-provider.ts";
import { makeIntegrationConnectionStore } from "../../db/integration-connections.ts";
import { captureLegacyTitle } from "../../db/legacy-title-binding.ts";
import { task, taskSession, titleEventRoute, titleRouteRollout } from "../../db/schema.ts";
import { makeProductionTitleConsumer } from "../title-consumer.ts";

const ctx = { sessionId: "s1" };
const prompt = "a".repeat(2000);
const event = {
  kind: "agent_message",
  idx: 9007199254740992n,
  payloadJson: JSON.stringify({ role: "user", text: prompt + "private suffix" }),
};
const skip = { version: 1, kind: "skip", purpose: "title" };
const safe = /^Could not generate a task title\.$/;

async function setup(fixture: TitleFixture) {
  const { db, pool } = fixture;
  for (const table of ["task", "task_session", "title_event_route"]) {
    await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
  }
  await db.insert(task).values({ id: "t1", type: "chat", createdByUserId: "u1" });
  await db.insert(taskSession).values({ taskId: "t1", ...ctx, role: "primary" });
  return {
    ...fixture,
    consumer: makeProductionTitleConsumer(db),
    async titles() {
      const [row] = await db
        .select({ suggested: task.suggestedTitle, custom: task.customTitle })
        .from(task);
      return row;
    },
    async allowTextTarget() {
      await fixture.grants.compareAndSet(selection, null, "granted");
      await fixture.inventory.publish(selection, [target], new Date(1));
    },
    saveChoice(choice: unknown) {
      return db
        .insert(titleEventRoute)
        .values({ ...ctx, eventIdx: event.idx, choice })
        .returning();
    },
  };
}

function listenerTest(
  name: string,
  run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  test(name, () => withTitleProvider(async (fixture) => run(await setup(fixture))));
}

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("title listener routes", () => {
  listenerTest(
    "activation stops unbound events and shutdown preserves saved choices",
    async ({ db, consumer, allowTextTarget, saveChoice, requests, titles, list }) => {
      await allowTextTarget();
      const saved = await saveChoice(selection);
      await db.update(titleRouteRollout).set({ active: true, minimumReader: 1 });
      await consumer.handle({ ...event, idx: event.idx + 1n }, ctx);
      await db.update(titleRouteRollout).set({ enabled: false });
      await consumer.handle(event, ctx);
      expect(requests.length).toBe(0);
      expect(list).not.toHaveBeenCalled();
      expect(await titles()).toEqual({ suggested: null, custom: null });
      expect(await db.select().from(titleEventRoute)).toEqual(saved);
    },
  );

  listenerTest(
    "missing and unsupported controls use the same eight attempts for the saved event",
    async ({ db, consumer, allowTextTarget, saveChoice, requests, titles, list }) => {
      await allowTextTarget();
      const saved = await saveChoice(selection);
      await db.update(titleRouteRollout).set({ active: true, minimumReader: 2 });
      await expect(consumer.handle(event, ctx)).rejects.toThrow(safe);
      await db.delete(titleRouteRollout);
      for (let attempt = 2; attempt < 8; attempt++) {
        await expect(consumer.handle(event, ctx)).rejects.toThrow(safe);
      }
      await consumer.handle(event, ctx);
      await consumer.handle(event, ctx);
      expect(list).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      expect(await titles()).toEqual({ suggested: null, custom: null });
      expect(await db.select().from(titleEventRoute)).toEqual(saved);
    },
  );

  for (const scenario of [
    "before capture",
    "after capture",
    "saved original",
    "saved text target",
  ]) {
    listenerTest(
      `one request for the correct model and prompt, ${scenario}`,
      async ({ db, requests, allowTextTarget, saveChoice, consumer, titles }) => {
        if (scenario !== "before capture") await captureLegacyTitle(db);
        if (scenario === "saved original") await saveChoice(original);
        if (scenario === "saved text target") {
          await allowTextTarget();
          await saveChoice(selection);
        }
        expect(await consumer.appliesTo(ctx.sessionId)).toBe(true);
        await consumer.handle(event, ctx);
        expect(await titles()).toEqual({ suggested: title, custom: null });
        await makeProductionTitleConsumer(db).handle(event, ctx);
        expect(requests).toHaveLength(1);
        expect(await requests[0].json()).toMatchObject({
          model: scenario === "saved text target" ? selection.modelId : key.modelId,
          messages: [
            {
              role: "system",
              content: [
                {
                  type: "text",
                  text: expect.stringContaining(
                    "Generate a concise, sentence-case title (3-7 words)",
                  ),
                },
              ],
            },
            { role: "user", content: prompt },
          ],
        });
      },
    );
  }

  listenerTest(
    "only the primary session of a human-owned root task reads choices",
    async ({ db, pool, consumer, list, requests }) => {
      await pool.query("ALTER TABLE title_event_route RENAME TO unavailable");
      const expectFiltered = async () => {
        expect(await consumer.appliesTo(ctx.sessionId)).toBe(false);
        await consumer.handle(event, ctx);
      };
      await db.update(task).set({ createdByUserId: null });
      await expectFiltered();
      await db.update(task).set({ createdByUserId: "u1", type: "subsession" });
      await expectFiltered();
      await db.update(task).set({ type: "chat" });
      await db.update(taskSession).set({ role: "review" });
      await expectFiltered();
      expect(list).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
    },
  );

  listenerTest(
    "a saved skip survives restart and stays separate from the next bigint index",
    async ({ db, pool, requests, allowTextTarget, list, resolve, consumer, titles }) => {
      await allowTextTarget();
      await db.insert(titleEventRoute).values([
        { sessionId: "other", eventIdx: event.idx, choice: selection },
        { ...ctx, eventIdx: event.idx, choice: skip },
        { ...ctx, eventIdx: event.idx + 1n, choice: selection },
      ]);
      await pool.query("ALTER TABLE integration_connection RENAME TO unavailable");
      await consumer.handle(event, ctx);
      const restarted = makeProductionTitleConsumer(db);
      await restarted.handle(event, ctx);
      expect(await titles()).toEqual({ suggested: null, custom: null });
      expect(list).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      await pool.query("ALTER TABLE unavailable RENAME TO integration_connection");
      await restarted.handle({ ...event, idx: event.idx + 1n }, ctx);
      expect(await titles()).toEqual({ suggested: title, custom: null });
      expect(requests).toHaveLength(1);
      expect(await requests[0].json()).toMatchObject({ model: selection.modelId });
    },
  );

  listenerTest(
    "a malformed choice advances without a fallback or retry",
    async ({ saveChoice, consumer, list, requests, titles }) => {
      await saveChoice({ ...original, extra: "private details" });
      await consumer.handle(event, ctx);
      expect(list).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      expect(await titles()).toEqual({ suggested: null, custom: null });
    },
  );

  listenerTest(
    "a failed read retries the saved choice without exposing database details",
    async ({ pool, consumer, requests, list, saveChoice }) => {
      await saveChoice(skip);
      await pool.query("ALTER TABLE title_event_route RENAME TO unavailable");
      const err = await consumer.handle(event, ctx).catch((error: unknown) => error);
      expect(String(err)).toBe("Error: Could not generate a task title.");
      expect(err).not.toHaveProperty("cause");
      await pool.query("ALTER TABLE unavailable RENAME TO title_event_route");
      await consumer.handle(event, ctx);
      expect(list).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
    },
  );

  listenerTest(
    "a manual rename during the request blocks the suggestion",
    async ({ db, consumer, state, requests, titles }) => {
      state.reply = async () => {
        await db.update(task).set({ customTitle: "User title" });
        return completion();
      };
      await consumer.handle(event, ctx);
      expect(await titles()).toEqual({ suggested: null, custom: "User title" });
      expect(requests).toHaveLength(1);
    },
  );

  listenerTest(
    "invalid text consumes one request and a valid surrogate pair survives storage",
    async ({ consumer, state, requests, titles }) => {
      state.reply = () => completion('{"title":"Fix \\u0000 text"}');
      await consumer.handle(event, ctx);
      expect(requests).toHaveLength(1);
      expect(await titles()).toEqual({ suggested: null, custom: null });

      state.reply = () => completion('{"title":"Fix \\ud83d text"}');
      await consumer.handle({ ...event, idx: event.idx + 1n }, ctx);
      expect(requests).toHaveLength(2);
      expect(await titles()).toEqual({ suggested: null, custom: null });

      state.reply = () => completion('{"title":"Fix \\ud83d\\ude80 text"}');
      await consumer.handle({ ...event, idx: event.idx + 2n }, ctx);
      expect(requests).toHaveLength(3);
      expect(await titles()).toEqual({ suggested: "Fix 🚀 text", custom: null });
    },
  );

  listenerTest(
    "a rejected redirect retries only the saved host within eight attempts",
    async ({ db, saveChoice, consumer, state, requests, titles }) => {
      await captureLegacyTitle(db);
      await saveChoice(original);
      state.reply = () => {
        throw new TypeError("fetch failed", {
          cause: new Error("Redirect to https://other.invalid/"),
        });
      };
      for (let call = 1; call < 8; call++) {
        const error = await consumer.handle(event, ctx).catch((err: unknown) => err);
        expect(String(error)).toBe("Error: Could not generate a task title.");
        expect(error).not.toHaveProperty("cause");
        expect(requests).toHaveLength(call);
      }
      await consumer.handle(event, ctx);
      await consumer.handle(event, ctx);
      expect(requests).toHaveLength(8);
      for (const request of requests) {
        expect(request.redirect).toBe("error");
        expect(request.url).toBe("https://openrouter.ai/api/v1/chat/completions");
      }
      expect(await titles()).toEqual({ suggested: null, custom: null });
    },
  );

  listenerTest(
    "a failed write cannot expose the title or cause unlimited calls",
    async ({ pool, consumer, requests, titles }) => {
      await pool.query("ALTER TABLE task ADD CHECK (suggested_title IS NULL)");
      for (let call = 1; call < 8; call++) {
        await expect(consumer.handle(event, ctx)).rejects.toThrow(safe);
      }
      await consumer.handle(event, ctx);
      expect(await titles()).toEqual({ suggested: null, custom: null });
      expect(requests).toHaveLength(8);
    },
  );

  listenerTest(
    "task lookup failures do not expose the database error",
    async ({ pool, consumer, requests }) => {
      await pool.query("ALTER TABLE task RENAME TO unavailable");
      await expect(consumer.appliesTo(ctx.sessionId)).rejects.toThrow(safe);
      await expect(consumer.handle(event, ctx)).rejects.toThrow(safe);
      expect(requests).toHaveLength(0);
    },
  );

  listenerTest(
    "a restart restores the attempt budget and rechecks the saved permission",
    async ({ db, state, consumer, grants, allowTextTarget, saveChoice, requests, titles }) => {
      await allowTextTarget();
      await saveChoice(selection);
      state.reply = () =>
        Response.json({ error: { code: 429, message: "private details" } }, { status: 429 });
      for (let call = 1; call < 8; call++) {
        await expect(consumer.handle(event, ctx)).rejects.toThrow(safe);
      }
      const restarted = makeProductionTitleConsumer(db);
      await expect(restarted.handle(event, ctx)).rejects.toThrow(safe);
      await grants.compareAndSet(selection, 1, "revoked");
      await restarted.handle(event, ctx);
      expect(requests).toHaveLength(8);
      for (const request of requests)
        expect(await request.json()).toMatchObject({ model: selection.modelId });
      expect(await titles()).toEqual({ suggested: null, custom: null });
    },
  );

  for (const reason of ["revocation", "host change", "missing key"]) {
    listenerTest(
      `a queued title without a saved route stops after ${reason}`,
      async ({ db, state, grants, consumer, requests, resolve, titles }) => {
        await captureLegacyTitle(db);
        if (reason === "revocation") await grants.compareAndSet(key, 1, "revoked");
        if (reason === "host change") {
          const store = makeIntegrationConnectionStore(db);
          const connection = await store.ensureDefault(key.routerId, "Router");
          await store.setConfig(connection.id, { settings: { api_host: "eu.openrouter.ai" } });
        }
        if (reason === "missing key") state.connected = false;
        await consumer.handle(event, ctx);
        expect(resolve).not.toHaveBeenCalled();
        expect(requests).toHaveLength(0);
        expect(await titles()).toEqual({ suggested: null, custom: null });
      },
    );
  }
});
