import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";

import { OPENROUTER_TITLE_MODEL } from "../model-routers/background.ts";
import {
  makeBackgroundModelGrantStore,
  type BackgroundGrantKey,
} from "./background-model-grants.ts";
import { getDb } from "./client.ts";
import { readLegacyOpenRouter } from "./legacy-openrouter.ts";
import { integrationConnection as connection, legacyTitleBinding as binding } from "./schema.ts";

type Database = ReturnType<typeof getDb>;

async function originalTitle(db: Database | undefined, mode: "capture" | "verify") {
  try {
    return await (db ?? getDb()).transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '1500ms'`);
      // The default can appear while we work, even when there is no row to lock.
      await tx.execute(sql`LOCK TABLE ${connection} IN SHARE MODE NOWAIT`);
      const { routerId, configurationRevision } = await readLegacyOpenRouter(tx);
      const key: BackgroundGrantKey = {
        purpose: "title",
        routerId,
        modelId: OPENROUTER_TITLE_MODEL,
        configurationRevision,
      };
      const grants = makeBackgroundModelGrantStore(tx);
      const expected = { singleton: true, ...key };
      let rows = await tx.select().from(binding);
      if (mode === "capture" && rows.length === 0) {
        await grants.compareAndSet(key, null, "granted");
        await tx.insert(binding).values(expected).onConflictDoNothing();
        rows = await tx.select().from(binding);
      }
      if (!isDeepStrictEqual(rows, [expected])) throw new Error();
      const grant = await grants.read(key);
      if (!grant) throw new Error();
      return { key, ...grant };
    });
  } catch {
    throw new Error("Cannot confirm the original title configuration.");
  }
}

export function captureLegacyTitle(db?: Database) {
  return originalTitle(db, "capture");
}

export function verifyLegacyTitle(db?: Database) {
  return originalTitle(db, "verify");
}
