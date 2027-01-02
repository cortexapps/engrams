import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";

import type { DecisionCheckpoint } from "../workflows/decision-checkpoint.ts";
import type { getDb } from "./client.ts";
import { scanLegacyDecisions } from "./legacy-decision-sources.ts";
import { readLegacyOpenRouter } from "./legacy-openrouter.ts";
import {
  integrationConnection as connection,
  legacyDecisionCapture as control,
  legacyDecisionGrant as grant,
} from "./schema.ts";

type Database = ReturnType<typeof getDb>;

export type Mode = "capture" | "verify";

export function checkedControl(rows: (typeof control.$inferSelect)[], mode: Mode) {
  const [row] = rows;
  if (rows.length !== 1 || row.singleton !== true || typeof row.closed !== "boolean")
    throw new Error();
  if (mode === "capture" && row.closed) throw new Error();
  return row;
}

/** Pass the root database handle so the scan releases its connection before checkpoint reads. */
export async function migrateWorkflow(
  mode: Mode,
  automationId: string,
  db: Database,
  checkpoint: DecisionCheckpoint,
) {
  try {
    const original = await readLegacyOpenRouter(db);
    const { configurationRevision } = original;
    const scan = await scanLegacyDecisions(automationId, db, configurationRevision, checkpoint);
    return await db.transaction(
      async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '1500ms'`);
        // Take the lock before the snapshot. A default connection can appear at any time.
        await tx.execute(sql`LOCK TABLE ${connection} IN SHARE MODE NOWAIT`);
        const controls = await tx
          .select()
          .from(control)
          .for(mode === "capture" ? "update" : "share");
        const row = checkedControl(controls, mode);
        if (!isDeepStrictEqual(original, await readLegacyOpenRouter(tx))) throw new Error();
        await scan.checkState(tx);

        if (mode === "capture" && row.configurationRevision === null) {
          const pinned = await tx.update(control).set({ configurationRevision }).returning();
          if (!isDeepStrictEqual(pinned, [{ ...row, configurationRevision }])) throw new Error();
        } else if (row.configurationRevision !== configurationRevision) {
          throw new Error();
        }

        let total = 0;
        for (const decisions of scan.selections) {
          if (mode === "capture") await tx.insert(grant).values(decisions).onConflictDoNothing();
          // Compare all fields, including the revision, even on conflict.
          const { version, definitionHash } = decisions[0];
          const stored = await tx
            .select()
            .from(grant)
            .where(
              and(
                eq(grant.automationId, automationId),
                eq(grant.version, version),
                eq(grant.definitionHash, definitionHash),
              ),
            );
          if (!isDeepStrictEqual(new Set(stored), new Set(decisions))) throw new Error();
          total += decisions.length;
        }
        return total;
      },
      { isolationLevel: "repeatable read" },
    );
  } catch {
    throw new Error("Cannot confirm the original automation decisions.");
  }
}
