import { isDeepStrictEqual } from "node:util";
import { and, eq, notInArray } from "drizzle-orm";
import { z } from "zod";

import { RUN_TERMINAL_STATUSES } from "../automations/engine/interpreter.ts";
import { legacyDecisions, type LegacyDecision } from "../automations/legacy-decisions.ts";
import type { DecisionCheckpoint } from "../workflows/decision-checkpoint.ts";
import { definitionOf, effectiveDefinition } from "./automations.ts";
import type { getDb } from "./client.ts";
import { automation, automationRun, automationVersion } from "./schema.ts";

const overrideSchema = z.record(z.string(), z.record(z.string(), z.unknown()));

type Database = ReturnType<typeof getDb>;

async function readState(automationId: string, tx: Database) {
  const [head] = await tx
    .select({
      currentVersion: automation.currentVersion,
      builtinKey: automation.builtinKey,
      blockOverrides: automation.blockOverrides,
    })
    .from(automation)
    .where(eq(automation.id, automationId));
  if (!head) throw new Error();

  const versions = await tx
    .select()
    .from(automationVersion)
    .where(eq(automationVersion.automationId, automationId))
    .orderBy(automationVersion.version);
  const runs = await tx
    .select({
      id: automationRun.id,
      automationId: automationRun.automationId,
      version: automationRun.version,
      entrypointId: automationRun.entrypointId,
      instanceId: automationRun.instanceId,
      status: automationRun.status,
      startedAt: automationRun.startedAt,
      endedAt: automationRun.endedAt,
    })
    .from(automationRun)
    .where(
      and(
        eq(automationRun.automationId, automationId),
        notInArray(automationRun.status, [...RUN_TERMINAL_STATUSES]),
      ),
    )
    .orderBy(automationRun.id);
  return { head, versions, runs };
}

const snapshot = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

/**
 * Pass the root database handle. A nested transaction uses a savepoint, inherits the
 * outer isolation level, and holds the connection during checkpoint reads.
 * The caller checks the state in its final transaction.
 */
export async function scanLegacyDecisions(
  automationId: string,
  db: Database,
  configurationRevision: string,
  checkpoint: DecisionCheckpoint,
) {
  const state = await db.transaction((tx) => readState(automationId, tx), snapshot);
  const { head, versions, runs } = state;
  const { builtinKey, blockOverrides } = head;
  overrideSchema.parse(blockOverrides);
  const current = versions.at(-1);
  if (!current || versions.length !== head.currentVersion) throw new Error();

  const sources = new Map<string, LegacyDecision[]>();
  function add(version: number, definition: unknown, entrypointId?: string) {
    const decisions = legacyDecisions(
      { automationId, version, builtinKey, configurationRevision, definition },
      entrypointId,
    );
    if (decisions.length) sources.set(`${version}:${decisions[0].definitionHash}`, decisions);
  }

  for (const [index, row] of versions.entries()) {
    if (row.version !== index + 1) throw new Error();
    add(row.version, definitionOf(row));
  }
  if (Object.keys(blockOverrides).length)
    add(current.version, effectiveDefinition(current, blockOverrides));

  for (const { status, startedAt, endedAt, ...run } of runs) {
    const pinned = versions[run.version - 1];
    if (!pinned || endedAt !== null) throw new Error();
    if (status === "pending" && startedAt === null) {
      add(run.version, effectiveDefinition(pinned, blockOverrides), run.entrypointId);
    } else if ((status === "running" || status === "waiting") && startedAt !== null) {
      add(run.version, await checkpoint(run), run.entrypointId);
    } else {
      throw new Error();
    }
  }

  return {
    selections: sources.values(),
    async checkState(tx: Database) {
      if (!isDeepStrictEqual(state, await readState(automationId, tx))) throw new Error();
    },
  };
}
