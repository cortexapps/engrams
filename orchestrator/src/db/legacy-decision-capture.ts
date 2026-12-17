import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";

import type { getDb } from "./client.ts";
import { makeLegacyDecisionGrantStore } from "./legacy-decision-grants.ts";
import { type DecisionCheckpoint, scanLegacyDecisions } from "./legacy-decision-sources.ts";
import { readLegacyOpenRouter } from "./legacy-openrouter.ts";
import { integrationConnection as connection, legacyDecisionCapture as control } from "./schema.ts";

type Database = ReturnType<typeof getDb>;

async function originalDecisions(
  automationId: string,
  db: Database,
  checkpoint: DecisionCheckpoint,
  mode: "capture" | "verify",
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
        const [row] = controls;
        if (controls.length !== 1 || row.singleton !== true || typeof row.closed !== "boolean") {
          throw new Error();
        }
        if (mode === "capture" && row.closed) throw new Error();
        if (!isDeepStrictEqual(original, await readLegacyOpenRouter(tx))) throw new Error();
        await scan.checkState(tx);

        if (mode === "capture" && row.configurationRevision === null) {
          const pinned = await tx.update(control).set({ configurationRevision }).returning();
          if (!isDeepStrictEqual(pinned, [{ ...row, configurationRevision }])) throw new Error();
        } else if (row.configurationRevision !== configurationRevision) {
          throw new Error();
        }

        const grants = makeLegacyDecisionGrantStore(tx);
        let total = 0;
        for (const { source, count } of scan.selections) {
          if (mode === "capture") {
            // The store verifies each insert, including conflicts, in this transaction.
            await grants.capture(source);
          } else if ((await grants.read(source)).length !== count) {
            throw new Error();
          }
          total += count;
        }
        return total;
      },
      { isolationLevel: "repeatable read" },
    );
  } catch {
    throw new Error("Cannot confirm the original automation decisions.");
  }
}

/** Pass the root database handle so the scan releases its connection before checkpoint reads. */
export function captureLegacyDecisions(
  automationId: string,
  db: Database,
  checkpoint: DecisionCheckpoint,
) {
  return originalDecisions(automationId, db, checkpoint, "capture");
}

/** Pass the root database handle so the scan releases its connection before checkpoint reads. */
export function verifyLegacyDecisions(
  automationId: string,
  db: Database,
  checkpoint: DecisionCheckpoint,
) {
  return originalDecisions(automationId, db, checkpoint, "verify");
}
