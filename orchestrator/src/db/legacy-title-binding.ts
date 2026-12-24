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
      let row = await readLegacyTitleBinding(tx);
      if (mode === "capture" && !row) {
        await grants.compareAndSet(key, null, "granted");
        await tx.insert(binding).values(expected).onConflictDoNothing();
        row = await readLegacyTitleBinding(tx);
      }
      if (!isDeepStrictEqual(row, expected)) throw new Error();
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

/** Dispatch reads the singleton without the migration's lock on connection changes. */
export async function readLegacyTitleBinding(db: Database) {
  const rows = await db.select().from(binding);
  if (rows.length > 1) throw new Error("Invalid original title binding.");
  return rows[0] ?? null;
}
