import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { storedSettingsOf } from "../connectors/schema.ts";
import { resolveIntegrationHost } from "../integrations/run-op.ts";
import { getModelRouterDefinition } from "../model-routers/registry.ts";
import type { getDb } from "./client.ts";
import { integrationConnection as connection } from "./schema.ts";

// Connections can carry other metadata. Only settings can specify a host.
const configuration = z.object({
  api_host: z.never().optional(),
  settings: z.strictObject({ api_host: z.string().optional() }).optional(),
});

/** The caller controls the transaction and any lock on the default connection. */
export async function readLegacyOpenRouter(db: ReturnType<typeof getDb>) {
  try {
    const router = getModelRouterDefinition("openrouter");
    if (!router) throw new Error();
    const { catalog } = router;
    // Read the driver's JSON value once. The connection store treats JSON null as empty.
    const rows = await db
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
      routerId: router.id,
      host,
      configurationRevision: catalog.configurationRevision(host),
    };
  } catch {
    throw new Error("Cannot read the original OpenRouter configuration.");
  }
}
