import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { storedSettingsOf } from "../connectors/schema.ts";
import { resolveIntegrationHost } from "../integrations/run-op.ts";
import { OPENROUTER_TITLE_MODEL } from "../model-routers/background.ts";
import { getModelRouterDefinition } from "../model-routers/registry.ts";
import {
  makeBackgroundModelGrantStore,
  type BackgroundGrantKey,
} from "./background-model-grants.ts";
import { getDb } from "./client.ts";
import { integrationConnection as connection, legacyTitleBinding as binding } from "./schema.ts";

type Database = ReturnType<typeof getDb>;
// Connections can carry other metadata. Only settings can specify a host.
const configuration = z.object({
  api_host: z.never().optional(),
  settings: z.strictObject({ api_host: z.string().optional() }).optional(),
});

async function titleKey(tx: Database): Promise<BackgroundGrantKey> {
  const router = getModelRouterDefinition("openrouter");
  if (!router) throw new Error();
  const { catalog } = router;
  // Read the driver's JSON value once. The connection store treats JSON null as empty.
  const rows = await tx
    .select({ config: sql<unknown>`${connection.config}` })
    .from(connection)
    .where(and(eq(connection.provider, catalog.provider), eq(connection.isDefault, true)));
  if (rows.length > 1) throw new Error();
  const settings = storedSettingsOf(configuration.parse(rows.length ? rows[0].config : {}));
  const host = await resolveIntegrationHost(catalog.provider, {
    // A custom connector cannot replace a built-in. Loading it can log private data.
    connectors: { list: async () => [] },
    settingsFor: async () => settings,
  });
  if (settings.api_host !== undefined && settings.api_host !== host) throw new Error();
  return {
    purpose: "title",
    routerId: router.id,
    modelId: OPENROUTER_TITLE_MODEL,
    configurationRevision: catalog.configurationRevision(host),
  };
}

async function originalTitle(db: Database | undefined, mode: "capture" | "verify") {
  try {
    return await (db ?? getDb()).transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '1500ms'`);
      // The default can appear while we work, even when there is no row to lock.
      await tx.execute(sql`LOCK TABLE ${connection} IN SHARE MODE NOWAIT`);
      const key = await titleKey(tx);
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
