import { isDeepStrictEqual } from "node:util";
import { and, eq, notInArray } from "drizzle-orm";
import { z } from "zod";

import { registerEngineBlocks } from "../automations/engine/blocks/index.ts";
import {
  type AutomationDefinition,
  entrypointOf,
  validateDefinition,
} from "../automations/engine/definition.ts";
import { RUN_TERMINAL_STATUSES } from "../automations/engine/interpreter.ts";
import { legacyDecisions, type LegacyDecisionSource } from "../automations/legacy-decisions.ts";
import { resolveIntegrationHost } from "../integrations/run-op.ts";
import { getModelRouterDefinition, isSessionIdentifier } from "../model-routers/registry.ts";
import { type DecisionRun, readDecisionCheckpoint } from "../workflows/decision-checkpoint.ts";
import { definitionOf, effectiveDefinition } from "./automations.ts";
import { getDb } from "./client.ts";
import { automation, automationRun, automationVersion } from "./schema.ts";

const overrideSchema = z.record(z.string(), z.record(z.string(), z.unknown()));

type Database = ReturnType<typeof getDb>;
export type DecisionCheckpoint = (run: DecisionRun) => Promise<AutomationDefinition>;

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

  registerEngineBlocks();
  const sources = new Map<string, { source: LegacyDecisionSource; count: number }>();
  function add(version: number, definition: AutomationDefinition, entrypointId?: string) {
    const validated = validateDefinition(definition);
    if (entrypointId !== undefined && !entrypointOf(validated, entrypointId)) throw new Error();
    const source = { automationId, version, builtinKey, configurationRevision, definition };
    const decisions = legacyDecisions(source);
    const [decision] = decisions;
    if (decision) {
      sources.set(`${version}:${decision.definitionHash}`, { source, count: decisions.length });
    }
  }

  for (const [index, row] of versions.entries()) {
    if (row.version !== index + 1) throw new Error();
    add(row.version, definitionOf(row));
  }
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
    selections: [...sources.values()],
    async checkState(tx: Database) {
      if (!isDeepStrictEqual(state, await readState(automationId, tx))) throw new Error();
    },
  };
}

/** Return migration candidates only. If supplied, `db` must be the root database handle. */
export async function readLegacyDecisionSources(
  automationId: string,
  db?: Database,
  deps?: {
    checkpoint?: DecisionCheckpoint;
    host?: () => Promise<string>;
  },
): Promise<LegacyDecisionSource[]> {
  try {
    const database = db ?? getDb();
    const router = getModelRouterDefinition("openrouter");
    if (!router) throw new Error();
    const readHost = deps?.host ?? (() => resolveIntegrationHost(router.catalog.provider));
    const host = await readHost();
    if (!isSessionIdentifier(host)) throw new Error();
    const configurationRevision = router.catalog.configurationRevision(host);

    const scan = await scanLegacyDecisions(
      automationId,
      database,
      configurationRevision,
      deps?.checkpoint ?? readDecisionCheckpoint,
    );
    await database.transaction(scan.checkState, snapshot);
    if (host !== (await readHost())) throw new Error();
    return scan.selections.map(({ source }) => source);
  } catch {
    throw new Error("Cannot determine the original automation decisions");
  }
}
