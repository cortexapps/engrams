import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { checkDb, getDb } from "../../db/client.ts";
import { coordinationOperation, task, taskSession } from "../../db/schema.ts";
import { registerCoordinationTools } from "../coordination.ts";
import { createToolRegistry, type ToolContext } from "../registry.ts";

const registry = createToolRegistry();
registerCoordinationTools(registry);

async function spawn(
  ctx: ToolContext,
  args: { task_name: string; message: string; idempotency_key: string },
) {
  const tool = registry.get("spawn_session");
  if (tool?.handling !== "handled") throw new Error("spawn_session must have a handler");
  return tool.handler(ctx, tool.input.parse(args));
}

function worker(taskId: string): ToolContext {
  return {
    taskId,
    sessionId: crypto.randomUUID(),
    toolCallId: crypto.randomUUID(),
    toolName: "spawn_session",
    capabilities: [],
  };
}

function operationKey(sessionId: string, key: string) {
  return and(
    eq(coordinationOperation.callerSessionId, sessionId),
    eq(coordinationOperation.operation, "spawn_session"),
    eq(coordinationOperation.idempotencyKey, key),
  );
}

function operations(sessionId: string, key: string) {
  return getDb().select().from(coordinationOperation).where(operationKey(sessionId, key));
}

const dbReachable = process.env.ORCHESTRATOR_DATABASE_URL ? await checkDb() : false;
const identityError = /^Cannot identify the task for this session$/;
const policyError = "tasks created before launch-policy snapshots cannot spawn children";

describe.skipIf(!dbReachable)("spawn_session caller", () => {
  const parent = crypto.randomUUID();
  const other = crypto.randomUUID();
  const first = worker(parent);
  const second = worker(parent);
  const unknown = worker(parent);

  beforeEach(async () => {
    await getDb().insert(task).values([
      { id: parent, type: "chat" },
      { id: other, type: "chat" },
    ]);
    await getDb().insert(taskSession).values([
      { taskId: parent, sessionId: first.sessionId },
      { taskId: parent, sessionId: second.sessionId },
    ]);
  });

  afterEach(async () => {
    const sessionIds = [first.sessionId, second.sessionId, unknown.sessionId];
    await getDb()
      .delete(coordinationOperation)
      .where(inArray(coordinationOperation.callerSessionId, sessionIds));
    await getDb().delete(task).where(inArray(task.id, [parent, other]));
  });

  test("only the caller can reserve a child", async () => {
    async function rejected(ctx: ToolContext) {
      const args = { task_name: "child", message: "work", idempotency_key: crypto.randomUUID() };
      await expect(spawn(ctx, args)).rejects.toThrow(identityError);
      expect(await operations(ctx.sessionId, args.idempotency_key)).toEqual([]);
    }

    await rejected({ ...first, taskId: undefined });
    await rejected({ ...first, taskId: "" });
    await rejected(unknown);
    await rejected({ ...first, taskId: other });
    await getDb().insert(taskSession).values({ taskId: other, sessionId: first.sessionId });
    await rejected(first);

    const args = { task_name: "child", message: "work", idempotency_key: crypto.randomUUID() };
    await expect(spawn(second, args)).rejects.toThrow(policyError);
    expect(await operations(second.sessionId, args.idempotency_key)).toMatchObject([
      { status: "failed", error: policyError },
    ]);
  });

  test("check the caller again before returning a completed child", async () => {
    const args = { task_name: "child", message: "work", idempotency_key: crypto.randomUUID() };
    await expect(spawn(second, args)).rejects.toThrow(policyError);
    const [failed] = await operations(second.sessionId, args.idempotency_key);
    if (!failed?.reservedSessionId) throw new Error("Expected a child session reservation");
    const result = { session_id: failed.reservedSessionId, canonical_task_name: args.task_name };
    const [before] = await getDb().update(coordinationOperation)
      .set({ status: "complete", result, error: null })
      .where(operationKey(second.sessionId, args.idempotency_key))
      .returning();
    await getDb().insert(taskSession).values({ taskId: other, sessionId: second.sessionId });
    await expect(spawn(second, args)).rejects.toThrow(identityError);
    expect(await operations(second.sessionId, args.idempotency_key)).toEqual([before]);

    await getDb()
      .delete(taskSession)
      .where(and(eq(taskSession.taskId, other), eq(taskSession.sessionId, second.sessionId)));
    expect(await spawn(second, args)).toEqual(result);
    await expect(spawn(second, { ...args, message: "different" })).rejects.toThrow(
      "idempotency key was already used with different arguments",
    );
  });
});
