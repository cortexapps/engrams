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

async function readState(automationId: string, db: ReturnType<typeof getDb>) {
  return db.transaction(
    async (tx) => {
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
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** Return migration candidates only. This scan does not grant access. */
export async function readLegacyDecisionSources(
  automationId: string,
  db?: ReturnType<typeof getDb>,
  deps?: {
    checkpoint?: (run: DecisionRun) => Promise<AutomationDefinition>;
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

    const state = await readState(automationId, database);
    const { head, versions, runs } = state;
    const { builtinKey, blockOverrides } = head;
    overrideSchema.parse(blockOverrides);
    const current = versions.at(-1);
    if (!current || versions.length !== head.currentVersion) throw new Error();

    registerEngineBlocks();
    const sources = new Map<string, LegacyDecisionSource>();
    function add(version: number, definition: AutomationDefinition, entrypointId?: string) {
      const validated = validateDefinition(definition);
      if (entrypointId !== undefined && !entrypointOf(validated, entrypointId)) throw new Error();
      const source = { automationId, version, builtinKey, configurationRevision, definition };
      const [decision] = legacyDecisions(source);
      if (decision) sources.set(`${version}:${decision.definitionHash}`, source);
    }

    for (const [index, row] of versions.entries()) {
      if (row.version !== index + 1) throw new Error();
      add(row.version, definitionOf(row));
    }
    add(current.version, effectiveDefinition(current, blockOverrides));

    const checkpoint = deps?.checkpoint ?? readDecisionCheckpoint;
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

    // Checkpoints can take time. A concurrent edit or run transition invalidates this pass.
    if (
      !isDeepStrictEqual(state, await readState(automationId, database)) ||
      host !== (await readHost())
    ) {
      throw new Error();
    }
    return [...sources.values()];
  } catch {
    throw new Error("Cannot determine the original automation decisions");
  }
}
