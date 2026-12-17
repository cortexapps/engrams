/** Child reservations and their task tree (ADR 0113). */

import { isDeepStrictEqual } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";
import { and, count, eq, ne } from "drizzle-orm";
import { z } from "zod";

import { config } from "../config.ts";
import { getDb } from "./client.ts";
import {
  automationSession,
  coordinationOperation,
  sessionListener,
  task,
  taskSession,
  type TaskLaunchPolicy,
} from "./schema.ts";
import { readSessionRollout } from "./route-rollout.ts";
import { decodeWorkerRow, workerColumns } from "./session-routes.ts";

type Caller = { taskId?: string; sessionId: string };
type Transaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type Parent = Awaited<ReturnType<typeof spawnParent>>;
type Operation = typeof coordinationOperation.$inferSelect;

export type OperationKey = Pick<Operation, "callerSessionId" | "operation" | "idempotencyKey">;

export function operationKey(key: OperationKey) {
  return and(
    eq(coordinationOperation.callerSessionId, key.callerSessionId),
    eq(coordinationOperation.operation, key.operation),
    eq(coordinationOperation.idempotencyKey, key.idempotencyKey),
  );
}

interface PreparedChild {
  session: typeof taskSession.$inferInsert;
  launchPolicy: TaskLaunchPolicy;
}

export async function spawnParent(ctx: Caller, db = getDb()) {
  const rows = await db
    .select({
      saved: workerColumns,
      id: task.id,
      rootTaskId: task.rootTaskId,
      canonicalTaskName: task.canonicalTaskName,
      createdByUserId: task.createdByUserId,
      launchPolicy: task.launchPolicy,
    })
    .from(taskSession)
    .innerJoin(task, eq(taskSession.taskId, task.id))
    .where(eq(taskSession.sessionId, ctx.sessionId))
    .limit(2)
    .for("share");
  if (!ctx.taskId || rows.length !== 1 || rows[0].id !== ctx.taskId) {
    throw new Error("Cannot identify the task for this session");
  }
  const [{ saved, ...parent }] = rows;
  return { ...parent, worker: await decodeWorkerRow(saved) };
}

function invalid(): never {
  throw new Error("Cannot verify the child session reservation");
}

const reservedId = z.string().uuid();

async function checkOperation(tx: Transaction, operation: Operation) {
  const { reservedTaskId: taskId, reservedSessionId: sessionId, promptId } = operation;
  if (
    operation.operation !== "spawn_session" ||
    !taskId ||
    !sessionId ||
    !promptId ||
    ![taskId, sessionId, promptId].every((id) => reservedId.safeParse(id).success)
  )
    invalid();

  // A send operation can target this session. Only one spawn can own it.
  const rows = await tx
    .select()
    .from(coordinationOperation)
    .where(
      and(
        eq(coordinationOperation.operation, "spawn_session"),
        eq(coordinationOperation.reservedSessionId, sessionId),
      ),
    )
    .limit(2)
    .for("update");
  const current = rows[0];
  if (
    rows.length !== 1 ||
    current.callerSessionId !== operation.callerSessionId ||
    current.idempotencyKey !== operation.idempotencyKey ||
    current.requestHash !== operation.requestHash ||
    current.reservedTaskId !== taskId ||
    current.promptId !== promptId
  )
    invalid();
  return { taskId, sessionId, promptId, current };
}

interface Lineage {
  parentTaskId: string;
  rootTaskId: string;
  spawningSessionId: string;
  localTaskName: string;
  canonicalTaskName: string;
}

const terminalTasks = ["cancelled", "done", "failed"];

async function savedChild(
  tx: Transaction,
  taskId: string,
  sessionId: string,
  lineage: Lineage,
  parent: Parent,
) {
  const [child] = await tx.select().from(task).where(eq(task.id, taskId)).for("update");
  const rows = await tx
    .select({ saved: workerColumns, role: taskSession.role })
    .from(taskSession)
    .where(eq(taskSession.sessionId, sessionId))
    .limit(2)
    .for("share");
  if (!child && !rows.length) return null;
  if (
    !child ||
    child.type !== "subsession" ||
    child.parentTaskId !== lineage.parentTaskId ||
    child.rootTaskId !== lineage.rootTaskId ||
    child.spawningSessionId !== lineage.spawningSessionId ||
    child.localTaskName !== lineage.localTaskName ||
    child.canonicalTaskName !== lineage.canonicalTaskName ||
    rows.length !== 1 ||
    rows[0].saved.taskId !== taskId ||
    rows[0].role !== "primary"
  )
    invalid();
  const worker = await decodeWorkerRow(rows[0].saved);
  if (Boolean(worker) !== Boolean(parent.worker)) invalid();
  return { worker, status: child.status, launchPolicy: child.launchPolicy };
}

async function insertChild(
  tx: Transaction,
  lineage: Lineage,
  createdByUserId: string | null,
  { session, launchPolicy }: PreparedChild,
) {
  const { rootTaskId, spawningSessionId, canonicalTaskName } = lineage;
  const [live] = await tx
    .select({ total: count() })
    .from(task)
    .where(
      and(eq(task.rootTaskId, rootTaskId), ne(task.id, rootTaskId), ne(task.status, "cancelled")),
    );
  if (live.total >= config.subSessionMaxDescendants) {
    throw new Error(`task tree already has ${config.subSessionMaxDescendants} live descendants`);
  }
  const [inserted] = await tx
    .insert(task)
    .values({
      ...lineage,
      id: session.taskId,
      type: "subsession",
      title: lineage.localTaskName,
      status: "open",
      createdByUserId,
      source: {},
      harness: launchPolicy.harness,
      modelRouter: launchPolicy.modelRouter,
      model: launchPolicy.model,
      effort: launchPolicy.effort,
      launchPolicy,
    })
    .onConflictDoNothing()
    .returning({ id: task.id });
  if (!inserted)
    throw new ConnectError(
      `canonical task name ${canonicalTaskName} was already used in this tree`,
      Code.AlreadyExists,
    );
  await tx.insert(taskSession).values(session);
  const [automation] = await tx
    .select({ runId: automationSession.runId })
    .from(automationSession)
    .where(eq(automationSession.sessionId, spawningSessionId));
  if (automation) {
    await tx.insert(automationSession).values({
      sessionId: session.sessionId,
      runId: automation.runId,
      blockId: "spawn_session",
      role: "child",
      keep: true,
    });
  }
}

interface Reservation {
  parent: Parent;
  operation: Operation;
  localTaskName: string;
}

async function inspectSpawn(tx: Transaction, { parent, operation, localTaskName }: Reservation) {
  const lineage = {
    parentTaskId: parent.id,
    rootTaskId: parent.rootTaskId ?? parent.id,
    spawningSessionId: operation.callerSessionId,
    localTaskName,
    canonicalTaskName: parent.canonicalTaskName
      ? parent.canonicalTaskName + "/" + localTaskName
      : localTaskName,
  };
  const [root] = await tx
    .select({ id: task.id })
    .from(task)
    .where(eq(task.id, lineage.rootTaskId))
    .for("update");
  if (!root) invalid();
  const caller = await spawnParent({ taskId: parent.id, sessionId: lineage.spawningSessionId }, tx);
  if (!isDeepStrictEqual(caller, parent)) invalid();
  const { taskId, sessionId, promptId, current } = await checkOperation(tx, operation);
  const result = { session_id: sessionId, canonical_task_name: lineage.canonicalTaskName };
  const child = await savedChild(tx, taskId, sessionId, lineage, parent);
  if (current.status === "complete") {
    // A historical legacy result can outlive the child rows.
    if ((!child && parent.worker) || !isDeepStrictEqual(current.result, result)) invalid();
    return { kind: "complete", result } as const;
  }
  if (current.status !== "reserved" && current.status !== "failed") invalid();
  const ids = { taskId, sessionId, promptId };
  const commitment = { committed: ids };
  if (current.result !== null && (!child?.worker || !isDeepStrictEqual(current.result, commitment)))
    invalid();
  if (child && terminalTasks.includes(child.status)) invalid();
  return { kind: "reserved", ids, child, lineage, result, commitment } as const;
}

/** The first pass checks for a committed child. Preparation runs outside the tree lock. */
export async function resolveSpawn(reservation: Reservation, prepared?: PreparedChild) {
  return getDb().transaction(async (tx) => {
    const state = await inspectSpawn(tx, reservation);
    if (state.kind === "complete") return state;
    const { ids, child, lineage, result } = state;
    if (child) return { kind: "saved", reservation, ids, child, result } as const;
    if (reservation.parent.worker && !(await readSessionRollout(tx)).admissionOpen) {
      throw new ConnectError("Child session admission is closed", Code.FailedPrecondition);
    }
    if (lineage.canonicalTaskName.split("/").length > config.subSessionMaxDepth) {
      throw new Error(`sub-session depth exceeds ${config.subSessionMaxDepth}`);
    }
    if (!prepared) return { kind: "prepare", ids } as const;
    if (prepared.session.taskId !== ids.taskId || prepared.session.sessionId !== ids.sessionId)
      invalid();
    await insertChild(tx, lineage, reservation.parent.createdByUserId, prepared);
    const inserted = await savedChild(tx, ids.taskId, ids.sessionId, lineage, reservation.parent);
    if (!inserted) invalid();
    if (inserted.worker) {
      // A failure keeps this marker so deletion cannot reopen the reservation.
      await tx
        .update(coordinationOperation)
        .set({ result: state.commitment })
        .where(operationKey(reservation.operation));
    }
    return { kind: "created", reservation, ids, child: inserted, result } as const;
  });
}

export type CommittedSpawn = Extract<
  Awaited<ReturnType<typeof resolveSpawn>>,
  { kind: "created" | "saved" }
>;

/** External calls can outlast cancellation, reassignment or another attempt. */
export async function recheckSpawn(
  spawn: CommittedSpawn,
  next: "verify" | "listen" | "prompt" = "verify",
) {
  return getDb().transaction(async (tx) => {
    const state = await inspectSpawn(tx, spawn.reservation);
    if (state.kind === "complete") return state.result;
    const { child, ids } = state;
    if (
      !child ||
      !isDeepStrictEqual(child.worker, spawn.child.worker) ||
      !isDeepStrictEqual(child.launchPolicy, spawn.child.launchPolicy)
    )
      invalid();
    if (next === "listen") {
      await tx.insert(sessionListener).values({ sessionId: ids.sessionId }).onConflictDoNothing();
    } else if (next === "prompt") {
      await tx.update(task).set({ status: "working" }).where(eq(task.id, ids.taskId));
    }
    return null;
  });
}
