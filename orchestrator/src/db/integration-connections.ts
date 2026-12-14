import { notifyMcpAuthorityChanged } from "../mcp/authority-notification.ts";
/** Named integration connection store (ADR 0109). */

import { anonymousIdentity, validateMcpConfig } from "../mcp/config.ts";
import { and, asc, eq, inArray, ne } from "drizzle-orm";

import { getDb } from "./client.ts";
import { integrationConnection as connectionTable } from "./schema.ts";

export interface GoogleCloudConnectionConfig {
  workloadIdentityProvider: string;
  serviceAccountEmail: string;
  endpoints: string[];
  /** Exact public-IP PostgreSQL instance exposed through the host tunnel. */
  cloudSqlPostgresInstance?: string;
}

export interface IntegrationConnectionRow {
  mcp?: import("../mcp/types.ts").McpConnectionState;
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
  markTested(id: string, testedAt: Date): Promise<IntegrationConnectionRow | null>;
  setEnabled(id: string, enabled: boolean): Promise<IntegrationConnectionRow | null>;
  /** Replace the non-secret config only. Unlike `update` this keeps `enabled`
   * and `testedAt`: a connector's settings (e.g. its API host) are part of a
   * singleton default connection that is never disabled. */
  setConfig(id: string, config: Record<string, unknown>): Promise<IntegrationConnectionRow | null>;
  ensureDefault(provider: string, displayName: string): Promise<IntegrationConnectionRow>;
}

function toRow(r: typeof connectionTable.$inferSelect): IntegrationConnectionRow {
  return {
    ...(r.provider === "mcp"
      ? {
          mcp: {
            configRevision: r.configRevision,
            authGeneration: r.authGeneration,
            credentialIdentity: r.credentialIdentity,
            catalogRevision: r.catalogRevision,
            revoked: r.revoked,
          },
        }
      : {}),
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
      const id = crypto.randomUUID();
      const config = input.provider === "mcp" ? validateMcpConfig(input.config) : undefined;
      if (config) input = { ...input, config };
      const rows = await db
        .insert(connectionTable)
        .values({
          id,
          ...input,
          genericOidcIssuer: true,
          enabled: false,
          ...(config?.auth.kind === "none"
            ? { credentialIdentity: anonymousIdentity(id, config, 1, 1) }
            : {}),
        })
        .returning();
      if (input.provider === "mcp") notifyMcpAuthorityChanged();
      return toRow(rows[0]!);
    },

    async update(id, input) {
      const rows = await db
        .update(connectionTable)
        .set({ ...input, enabled: false, testedAt: null, updatedAt: new Date() })
        .where(and(eq(connectionTable.id, id), ne(connectionTable.provider, "mcp")))
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    async delete(id) {
      const rows = await db
        .delete(connectionTable)
        .where(eq(connectionTable.id, id))
        .returning({ id: connectionTable.id, provider: connectionTable.provider });
      if (rows[0]?.provider === "mcp") notifyMcpAuthorityChanged();
      return rows.length > 0;
    },

    async markTested(id, testedAt) {
      const rows = await db
        .update(connectionTable)
        .set({ testedAt, updatedAt: testedAt })
        .where(and(eq(connectionTable.id, id), ne(connectionTable.provider, "mcp")))
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    async setEnabled(id, enabled) {
      const rows = await db
        .update(connectionTable)
        .set({ enabled, updatedAt: new Date() })
        .where(and(eq(connectionTable.id, id), ne(connectionTable.provider, "mcp")))
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    async setConfig(id, config) {
      const rows = await db
        .update(connectionTable)
        .set({ config, updatedAt: new Date() })
        .where(and(eq(connectionTable.id, id), ne(connectionTable.provider, "mcp")))
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    async ensureDefault(provider, displayName) {
      if (provider === "mcp") throw new Error("MCP requires an explicit named connection");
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
