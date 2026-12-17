import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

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
import { readTitleChoice } from "../../db/background-routes.ts";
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
const skip = { version: 1, kind: "skip", purpose: "title" } as const;
const safe = /^Could not generate a task title\.$/;
const open = { active: true, minimumReader: 1, admissionOpen: true };
const lockControl = "SELECT singleton FROM title_route_rollout FOR NO KEY UPDATE NOWAIT";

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
    async activate() {
      await captureLegacyTitle(db);
      await db.update(titleRouteRollout).set(open);
    },
    choice: () => readTitleChoice(ctx.sessionId, event.idx, db),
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
    "the original route commits before dispatch and cannot follow a regrant on restart",
    async ({ db, pool, activate, choice, state, consumer, requests, grants }) => {
      await activate();
      const observer = await pool.connect();
      try {
        state.reply = async () => {
          await observer.query(lockControl);
          const { rows } = await observer.query("SELECT choice FROM title_event_route");
          expect(rows).toEqual([{ choice: original }]);
          return completion(undefined, "length");
        };
        await consumer.handle(event, ctx);
      } finally {
        state.reply = () => completion();
        observer.release();
      }
      expect(requests).toHaveLength(1);
      await grants.compareAndSet(key, 1, "revoked");
      await grants.compareAndSet(key, 2, "granted");
      const restarted = makeProductionTitleConsumer(db);
      await restarted.handle(event, ctx);
      expect(requests).toHaveLength(1);
      expect(await choice()).toEqual(original);
      await restarted.handle({ ...event, idx: event.idx + 1n }, ctx);
      expect(await readTitleChoice(ctx.sessionId, event.idx + 1n, db)).toEqual({
        ...original,
        policyRevision: "title:v1:original:3",
      });
      expect(requests).toHaveLength(2);
    },
  );

  for (const reason of ["disabled", "missing key", "missing binding", "revoked"]) {
    listenerTest(
      `the skip survives recovery after a restart (${reason})`,
      async ({ db, consumer, choice, state, grants, requests, list }) => {
        if (reason === "missing binding") await grants.compareAndSet(key, null, "granted");
        else await captureLegacyTitle(db);
        if (reason === "revoked") await grants.compareAndSet(key, 1, "revoked");
        state.connected = reason !== "missing key";
        await db.update(titleRouteRollout).set({ ...open, enabled: reason !== "disabled" });
        await consumer.handle(event, ctx);
        expect(await choice()).toEqual(skip);
        expect(list).toHaveBeenCalledTimes(reason === "missing key" ? 1 : 0);
        await db.update(titleRouteRollout).set({ enabled: true });
        if (reason === "missing binding") await captureLegacyTitle(db);
        if (reason === "revoked") await grants.compareAndSet(key, 2, "granted");
        state.connected = true;
        const restarted = makeProductionTitleConsumer(db);
        await restarted.handle(event, ctx);
        expect(requests).toHaveLength(0);
        await db.insert(task).values({ id: "t2", type: "chat", createdByUserId: "u1" });
        await db.insert(taskSession).values({ taskId: "t2", sessionId: "s2", role: "primary" });
        await restarted.handle(event, { sessionId: "s2" });
        expect(requests).toHaveLength(1);
        expect(await choice()).toEqual(skip);
      },
    );
  }

  listenerTest(
    "metadata and insert failures retry without saving a skip or sending the prompt",
    async ({ activate, choice, consumer, list, pool, requests }) => {
      await activate();
      list.mockRejectedValueOnce(new Error("private details"));
      await expect(consumer.handle(event, ctx)).rejects.toThrow(safe);
      expect(await choice()).toBeNull();
      await pool.query("ALTER TABLE title_event_route ADD CONSTRAINT unavailable CHECK (false)");
      for (let attempt = 2; attempt < 8; attempt++) {
        await expect(consumer.handle(event, ctx)).rejects.toThrow(safe);
      }
      expect(await choice()).toBeNull();
      expect(requests).toHaveLength(0);
      await pool.query("ALTER TABLE title_event_route DROP CONSTRAINT unavailable");
      await consumer.handle(event, ctx);
      expect(await choice()).toEqual(original);
      expect(requests).toHaveLength(1);
    },
  );

  for (const change of ["closure", "disable", "regrant", "host change", "competing skip"]) {
    listenerTest(
      `the listener checks for changes after readiness (${change})`,
      async ({ db, pool, activate, choice, list, grants, consumer, requests, state }) => {
        await activate();
        const metadata = list.getMockImplementation();
        if (!metadata) throw new Error("Missing metadata fixture");
        list.mockImplementationOnce(async () => {
          await pool.query(lockControl);
          expect(await choice()).toBeNull();
          if (change === "closure")
            await db.update(titleRouteRollout).set({ admissionOpen: false });
          if (change === "disable") await db.update(titleRouteRollout).set({ enabled: false });
          if (change === "competing skip") {
            state.connected = false;
            await makeProductionTitleConsumer(db).handle(event, ctx);
            state.connected = true;
          }
          if (change === "regrant") {
            await grants.compareAndSet(key, 1, "revoked");
            await grants.compareAndSet(key, 2, "granted");
          }
          if (change === "host change") {
            const store = makeIntegrationConnectionStore(db);
            const connection = await store.ensureDefault(key.routerId, "Router");
            await store.setConfig(connection.id, { settings: { api_host: "eu.openrouter.ai" } });
          }
          return metadata({});
        });
        await consumer.handle(event, ctx);
        expect(list).toHaveBeenCalledTimes(change === "competing skip" ? 2 : 1);
        expect(await choice()).toEqual(change === "closure" ? null : skip);
        expect(requests).toHaveLength(0);
      },
    );
  }

  for (const stage of ["initial check", "transaction"]) {
    listenerTest(
      `a route committed before admission closes still dispatches (${stage})`,
      async ({ db, activate, allowTextTarget, list, saveChoice, consumer, choice, requests }) => {
        await activate();
        await allowTextTarget();
        const { handling } = await db.transaction(async (tx) => {
          const blocker = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          const close = () => tx.update(titleRouteRollout).set({ admissionOpen: false });
          if (stage === "initial check") {
            await close();
          } else {
            const metadata = list.getMockImplementation();
            if (!metadata) throw new Error("Missing metadata fixture");
            list.mockImplementationOnce(async () => {
              await close();
              return metadata({});
            });
          }
          const handling = consumer.handle(event, ctx);
          // Commit the competing route while the listener waits for the controls.
          const deadline = performance.now() + 1000;
          while (performance.now() < deadline) {
            const waiting = await db.execute(sql`SELECT 1 FROM pg_locks
              WHERE NOT granted AND ${blocker.rows[0].pid}::int = ANY(pg_blocking_pids(pid))`);
            if (waiting.rowCount) {
              await saveChoice(selection);
              return { handling };
            }
          }
          throw new Error("The listener did not wait for the title controls");
        });
        await handling;
        expect(await choice()).toEqual(selection);
        expect(requests).toHaveLength(1);
        expect(await requests[0].json()).toMatchObject({ model: selection.modelId });
      },
    );
  }

  listenerTest(
    "disabling titles after commit stops the request and leaves the route intact",
    async ({ db, activate, choice, consumer, state, requests, resolve }) => {
      await activate();
      state.beforeCredential = async () => {
        await db.update(titleRouteRollout).set({ enabled: false });
      };
      await consumer.handle(event, ctx);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(0);
      expect(await choice()).toEqual(original);
    },
  );

  listenerTest(
    "an insert conflict dispatches the stored winner",
    async ({ activate, allowTextTarget, pool, consumer, choice, requests }) => {
      await activate();
      await allowTextTarget();
      // Put a different choice in the table after the last read and before the unique check.
      await pool.query(`
        CREATE FUNCTION win() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO title_event_route VALUES (NEW.session_id, NEW.event_idx, '${JSON.stringify(selection)}');
          RETURN NEW;
        END $$;
        CREATE TRIGGER win BEFORE INSERT ON title_event_route
          FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION win();
      `);
      await consumer.handle(event, ctx);
      expect(await choice()).toEqual(selection);
      expect(requests).toHaveLength(1);
      expect(await requests[0].json()).toMatchObject({ model: selection.modelId });
    },
  );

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
        if (scenario === "before capture" || scenario === "after capture")
          expect(await db.select().from(titleEventRoute)).toEqual([]);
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
    async ({ db, consumer, state, requests, titles, activate, choice }) => {
      await activate();
      state.reply = async () => {
        await db.update(task).set({ customTitle: "User title" });
        return completion();
      };
      await consumer.handle(event, ctx);
      expect(await titles()).toEqual({ suggested: null, custom: "User title" });
      expect(await choice()).toEqual(original);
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
