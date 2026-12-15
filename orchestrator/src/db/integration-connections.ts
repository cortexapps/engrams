/** Named integration connection store (ADR 0109). */

import { gt, notExists, isNotNull, and, asc, eq, inArray } from "drizzle-orm";

import { getDb } from "./client.ts";
import {
  connector,
  integrationConnection as connectionTable,
  integrationBinding,
  mcpRetirement,
} from "./schema.ts";

export interface GoogleCloudConnectionConfig {
  workloadIdentityProvider: string;
  serviceAccountEmail: string;
  endpoints: string[];
  /** Exact public-IP PostgreSQL instance exposed through the host tunnel. */
  cloudSqlPostgresInstance?: string;
}

export interface IntegrationConnectionRow {
  id: string;
  alias: string;
  provider: string;
  displayName: string;
  isDefault: boolean;
  config: Record<string, unknown>;
  /** See `connectionIssuer`. Set on create; no ordinary update changes it. */
  genericOidcIssuer: boolean;
  enabled: boolean;
  testedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IntegrationConnectionInput {
  alias: string;
  provider: string;
  displayName: string;
  config: Record<string, unknown>;
}

export interface IntegrationConnectionStore {
  list(): Promise<IntegrationConnectionRow[]>;
  get(id: string): Promise<IntegrationConnectionRow | null>;
  /** Fetch a set of connections in ONE query. Missing ids are simply absent. */
  getMany(ids: readonly string[]): Promise<IntegrationConnectionRow[]>;
  getDefault(provider: string): Promise<IntegrationConnectionRow | null>;
  create(input: IntegrationConnectionInput): Promise<IntegrationConnectionRow>;
  /**
   * Replace the editable fields. The connection is disabled and must pass its
   * test again. `genericOidcIssuer: true` moves it to the deployment's issuer;
   * without it the issuer does not change.
   */
  update(
    id: string,
    input: Omit<IntegrationConnectionInput, "provider"> & { genericOidcIssuer?: true },
  ): Promise<IntegrationConnectionRow | null>;
  delete(id: string): Promise<boolean>;
  markTested(
    id: string,
    testedAt: Date,
    expectedConfig: IntegrationConnectionRow["config"],
  ): Promise<IntegrationConnectionRow | null>;
  setEnabled(id: string, enabled: boolean): Promise<IntegrationConnectionRow | null>;
  /** Replace the non-secret config only. Unlike `update` this keeps `enabled`
   * and `testedAt`: a connector's settings (e.g. its API host) are part of a
   * singleton default connection that is never disabled. */
  setConfig(id: string, config: Record<string, unknown>): Promise<IntegrationConnectionRow | null>;
  ensureDefault(provider: string, displayName: string): Promise<IntegrationConnectionRow>;
}

function toRow(r: typeof connectionTable.$inferSelect): IntegrationConnectionRow {
  return {
    id: r.id,
    alias: r.alias,
    provider: r.provider,
    displayName: r.displayName,
    isDefault: r.isDefault,
    config: (r.config ?? {}) as Record<string, unknown>,
    genericOidcIssuer: r.genericOidcIssuer,
    enabled: r.enabled,
    testedAt: r.testedAt ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function makeIntegrationConnectionStore(
  db: ReturnType<typeof getDb> = getDb(),
): IntegrationConnectionStore {
  async function getDefault(provider: string): Promise<IntegrationConnectionRow | null> {
    const rows = await db
      .select()
      .from(connectionTable)
      .where(and(eq(connectionTable.provider, provider), eq(connectionTable.isDefault, true)))
      .limit(1);
    return rows[0] ? toRow(rows[0]) : null;
  }

  // A custom definition can change the destination without editing the connection.
  const definitionUnchanged = (since: Date | typeof connectionTable.testedAt) =>
    notExists(
      db
        .select({ provider: connector.provider })
        .from(connector)
        .where(
          and(eq(connector.provider, connectionTable.provider), gt(connector.updatedAt, since)),
        ),
    );
  return {
    async list() {
      return (await db.select().from(connectionTable).orderBy(asc(connectionTable.alias))).map(
        toRow,
      );
    },

    async get(id) {
      const rows = await db
        .select()
        .from(connectionTable)
        .where(eq(connectionTable.id, id))
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    async getMany(ids) {
      if (ids.length === 0) return [];
      const rows = await db
        .select()
        .from(connectionTable)
        .where(inArray(connectionTable.id, [...ids]));
      return rows.map(toRow);
    },

    getDefault,

    async create(input) {
      const rows = await db
        .insert(connectionTable)
        .values({ id: crypto.randomUUID(), ...input, genericOidcIssuer: true, enabled: false })
        .returning();
      return toRow(rows[0]!);
    },

    async update(id, input) {
      const rows = await db
        .update(connectionTable)
        .set({ ...input, enabled: false, testedAt: null, updatedAt: new Date() })
        .where(eq(connectionTable.id, id))
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    async delete(id) {
      return db.transaction(async (tx) => {
        // Lock the parent before removing slots so a new consent cannot race deletion.
        const [connection] = await tx
          .select()
          .from(connectionTable)
          .where(eq(connectionTable.id, id))
          .for("update");
        if (!connection) return false;
        const slots = await tx
          .delete(integrationBinding)
          .where(
            and(eq(integrationBinding.connectionId, id), eq(integrationBinding.endpoint, "mcp")),
          )
          .returning();
        const jobs = slots
          .filter((s) => s.status !== "pending")
          .map(({ revision }) => ({
            revision,
            provider: connection.provider,
            retireAt: new Date(),
          }));
        if (jobs.length) await tx.insert(mcpRetirement).values(jobs).onConflictDoNothing();
        await tx.delete(connectionTable).where(eq(connectionTable.id, id));
        return true;
      });
    },

    async markTested(id, testedAt, expectedConfig) {
      const rows = await db
        .update(connectionTable)
        .set({ testedAt, updatedAt: testedAt })
        .where(
          and(
            eq(connectionTable.id, id),
            eq(connectionTable.config, expectedConfig),
            definitionUnchanged(testedAt),
          ),
        )
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    async setEnabled(id, enabled) {
      const rows = await db
        .update(connectionTable)
        .set({ enabled, updatedAt: new Date() })
        .where(
          and(
            eq(connectionTable.id, id),
            enabled
              ? and(
                  isNotNull(connectionTable.testedAt),
                  definitionUnchanged(connectionTable.testedAt),
                )
              : undefined,
          ),
        )
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    async setConfig(id, config) {
      const rows = await db
        .update(connectionTable)
        .set({ config, updatedAt: new Date() })
        .where(eq(connectionTable.id, id))
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    async ensureDefault(provider, displayName) {
      const existing = await getDefault(provider);
      if (existing) return existing;
      await db
        .insert(connectionTable)
        .values({
          id: crypto.randomUUID(),
          alias: `${provider}-default`,
          provider,
          displayName,
          isDefault: true,
          config: {},
          genericOidcIssuer: true,
          enabled: true,
          testedAt: new Date(0),
        })
        .onConflictDoNothing();
      const created = await getDefault(provider);
      if (!created) {
        throw new Error(`failed to create default integration connection for "${provider}"`);
      }
      return created;
    },
  };
}
