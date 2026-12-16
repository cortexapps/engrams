import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { backgroundIdentifier } from "../model-routers/background.ts";
import { getDb } from "./client.ts";
import { backgroundModelGrant as grant } from "./schema.ts";

const grantKey = z.object({
  purpose: z.enum(grant.purpose.enumValues),
  routerId: backgroundIdentifier,
  modelId: backgroundIdentifier,
  configurationRevision: backgroundIdentifier,
});
const grantState = z.enum(grant.state.enumValues);
const revision = z.int32().positive().nullable();

export type BackgroundGrantKey = z.infer<typeof grantKey>;
type Grant = { state: z.infer<typeof grantState>; revision: number };

function matches(key: BackgroundGrantKey) {
  return and(
    eq(grant.purpose, key.purpose),
    eq(grant.routerId, key.routerId),
    eq(grant.modelId, key.modelId),
    eq(grant.configurationRevision, key.configurationRevision),
  );
}

/** An explicit administrator choice alone does not authorize a call. */
export function makeBackgroundModelGrantStore(db = getDb()) {
  const fields = { state: grant.state, revision: grant.revision };

  return {
    async read(key: BackgroundGrantKey): Promise<Grant | null> {
      const target = grantKey.parse(key);
      const [row] = await db.select(fields).from(grant).where(matches(target));
      return row ?? null;
    },

    async compareAndSet(
      key: BackgroundGrantKey,
      expectedRevision: number | null,
      state: Grant["state"],
    ): Promise<Grant | null> {
      const target = grantKey.parse(key);
      grantState.parse(state);
      revision.parse(expectedRevision);
      if (expectedRevision === null) {
        const [row] = await db
          .insert(grant)
          .values({ ...target, state, revision: 1 })
          .onConflictDoNothing()
          .returning(fields);
        return row ?? null;
      }

      const [row] = await db
        .update(grant)
        .set({
          state,
          revision: sql`CASE WHEN ${grant.state} = ${state} THEN ${grant.revision} ELSE ${grant.revision} + 1 END`,
        })
        .where(and(matches(target), eq(grant.revision, expectedRevision)))
        .returning(fields);
      return row ?? null;
    },
  };
}
