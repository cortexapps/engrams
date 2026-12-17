import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";

import {
  legacyDecisions,
  type LegacyDecision,
  type LegacyDecisionSource,
} from "../automations/legacy-decisions.ts";
import { getDb } from "./client.ts";
import { legacyDecisionGrant as grant } from "./schema.ts";

async function verifiedDecisions(
  db: ReturnType<typeof getDb>,
  decisions: LegacyDecision[],
): Promise<LegacyDecision[]> {
  if (!decisions.length) return [];
  const { automationId, version, definitionHash } = decisions[0];
  const rows = await db
    .select()
    .from(grant)
    .where(
      and(
        eq(grant.automationId, automationId),
        eq(grant.version, version),
        eq(grant.definitionHash, definitionHash),
      ),
    );
  const byBlock = new Map(rows.map((row) => [row.blockId, row]));
  const matches = decisions.filter((decision) => {
    const row = byBlock.get(decision.blockId);
    if (!row) return false;
    byBlock.delete(decision.blockId);
    // A different host revision cannot hide an inconsistent selection.
    if (
      !isDeepStrictEqual(row, { ...decision, configurationRevision: row.configurationRevision })
    ) {
      throw new Error("Stored decision does not match its workflow");
    }
    return row.configurationRevision === decision.configurationRevision;
  });
  if (byBlock.size) throw new Error("Stored decision is missing from its workflow");
  return matches;
}

/** Evidence of the original selection. Each call still needs permission for its resolved target. */
export function makeLegacyDecisionGrantStore(db = getDb()) {
  return {
    async capture(source: LegacyDecisionSource): Promise<void> {
      const decisions = legacyDecisions(source);
      if (!decisions.length) return;
      await db.transaction(async (tx) => {
        await tx.insert(grant).values(decisions).onConflictDoNothing();
        const matches = await verifiedDecisions(tx, decisions);
        if (matches.length !== decisions.length) {
          throw new Error("Cannot capture decisions for a different router revision");
        }
      });
    },

    async read(source: LegacyDecisionSource): Promise<LegacyDecision[]> {
      return verifiedDecisions(db, legacyDecisions(source));
    },
  };
}
