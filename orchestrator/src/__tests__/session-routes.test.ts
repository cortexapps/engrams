import { afterAll, describe, expect, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";

import { getDb } from "../db/client.ts";
import { task, taskSession } from "../db/schema.ts";
import { readSessionRoute, type SessionRouteBinding } from "../db/session-routes.ts";

const native = {
  version: 1, kind: "native", operation: "session", harness: "codex",
  policyRevision: "policy-a", modelId: null,
} satisfies SessionRouteBinding;
const routed = {
  version: 1, kind: "routed", operation: "session", harness: "codex",
  policyRevision: "policy-b", routerId: "openrouter", modelId: "a/Mixed:2",
  apiOperation: "responses", adapterVersion: "1",
  configurationRevision: "openrouter:v1:eu.openrouter.ai", protocol: "openai_responses",
} satisfies SessionRouteBinding;

const taskIds: string[] = [];
async function newTask() {
  const id = crypto.randomUUID();
  await getDb().insert(task).values({ id, type: "chat" });
  taskIds.push(id);
  return id;
}

afterAll(async () => {
  if (taskIds.length) await getDb().delete(task).where(inArray(task.id, taskIds));
});

describe.skipIf(!process.env["ORCHESTRATOR_DATABASE_URL"])("saved session routes", () => {
  test("reads the exact task and session pair and preserves an older insert", async () => {
    const db = getDb();
    const first = await newTask();
    const second = await newTask();
    const primary = crypto.randomUUID();
    const worker = crypto.randomUUID();
    await db.execute(sql`
      INSERT INTO task_session (task_id, session_id, role) VALUES (${first}, ${primary}, 'primary')
    `);
    await db.insert(taskSession).values([
      { taskId: first, sessionId: worker, role: "worker", sessionRoute: routed },
      { taskId: second, sessionId: worker, role: "worker", sessionRoute: native },
    ]);

    expect(await readSessionRoute(first, primary)).toBeNull();
    expect(await readSessionRoute(first, worker)).toEqual(routed);
    expect(await readSessionRoute(second, worker)).toEqual(native);
    const missing = await readSessionRoute(second, primary).then(() => null, (e: unknown) => e);
    expect(missing).toBeInstanceOf(Error);
    expect(missing).toMatchObject({ message: "Task session was not found" });
  });

  test("preserves named models and Messages routes for an unregistered router", async () => {
    const taskId = await newTask();
    const named = { ...native, modelId: "Exact Model:2026-01" };
    const messages = {
      ...routed, harness: "claude", routerId: "retired", protocol: "anthropic_messages",
      apiOperation: "messages", configurationRevision: "retired/v2",
    } satisfies SessionRouteBinding;
    await getDb().insert(taskSession).values([
      { taskId, sessionId: "native", sessionRoute: named },
      { taskId, sessionId: "messages", sessionRoute: messages },
    ]);

    expect(await readSessionRoute(taskId, "native")).toEqual(named);
    expect(await readSessionRoute(taskId, "messages")).toEqual(messages);
  });

  const invalid = {
    "JSON null": sql`'null'::jsonb`,
    "an array": [native],
    "a JSON string that contains a route": JSON.stringify(native),
    "an empty object": {},
    "an unknown version": { ...native, version: 2 },
    "a version that JavaScript rounds to 1": sql`
      ${JSON.stringify(native)}::jsonb || '{"version": 1.00000000000000001}'::jsonb
    `,
    "an unknown kind": { ...native, kind: "other" },
    "an unknown protocol": { ...routed, protocol: "other" },
    "a different operation": { ...routed, operation: "generate_text" },
    "a missing policy revision": { ...native, policyRevision: undefined },
    "a missing configuration revision": { ...routed, configurationRevision: undefined },
    "a missing native model field": { ...native, modelId: undefined },
    "a null routed model": { ...routed, modelId: null },
    "an empty harness": { ...native, harness: "" },
    "a blank adapter version": { ...routed, adapterVersion: " " },
    "a padded router ID": { ...routed, routerId: " padded" },
    "a padded model ID": { ...native, modelId: "padded " },
    "a padded API operation": { ...routed, apiOperation: "responses\t" },
    "an extra native field": { ...native, routerId: "private" },
    "an extra __proto__ field": { ...native, ["__proto__"]: "private" },
    "an extra routed field": { ...routed, extra: "private" },
  };

  for (const [name, sessionRoute] of Object.entries(invalid)) {
    test(`rejects ${name} without reporting the saved value`, async () => {
      const taskId = await newTask();
      await getDb().insert(taskSession).values({ taskId, sessionId: "worker", sessionRoute });
      const error = await readSessionRoute(taskId, "worker").then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: "Saved session route is invalid" });
    });
  }
});
