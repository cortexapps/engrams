import { notifyMcpAuthorityChanged } from "./authority-notification.ts";
import { and, eq, sql } from "drizzle-orm";
import { create, fromJson, toJson, type JsonObject } from "@bufbuild/protobuf";
import { getDb } from "../db/client.ts";
import {
  integrationConnection as connection,
  mcpCatalog,
  mcpExecution,
  mcpAdmission,
  mcpDiscoveryAdmission,
} from "../db/schema.ts";
import {
  CredentialKind,
  CredentialStatusSchema,
  AuthorityContextSchema,
} from "../gen/engram/mcp/v1/control_pb.ts";
import { anonymousIdentity, validateMcpConfig, type McpConfig } from "./config.ts";

export class McpConnectionHasHistory extends Error {
  constructor() {
    super("MCP connection has retained history; disable or disconnect it instead");
  }
}

/** Only coordinator metadata. Secret values, callback codes and state never enter this type. */
export interface CredentialMetadata {
  status?: JsonObject;
  clientSecret?: JsonObject;
  flow?: {
    id: string;
    actorId: string;
    registrationId: string;
    context: JsonObject;
    expiresAt: number;
  };
  transition?: { id: string; actorId: string; startedAt: number };
}
/** Keep revoked receipts for the direct-secret conflict check. A pending
 * authorization or a live credential cannot coexist with anonymous access. */
export function assertAnonymousMetadata(metadata: CredentialMetadata) {
  if (
    metadata.flow ||
    [metadata.status, metadata.clientSecret].some(
      (saved) => saved && fromJson(CredentialStatusSchema, saved).status !== "revoked",
    )
  )
    throw Error("MCP credentials must be revoked before enabling anonymous access");
}
export interface CredentialClaim {
  id: string;
  token: string;
  revision: number;
  generation: number;
  metadata: CredentialMetadata;
  config: McpConfig;
}
export function statusMetadata(
  value: ReturnType<typeof create<typeof CredentialStatusSchema>>,
): JsonObject {
  // Protobuf JSON keeps int64 values exact and excludes transport/request fields.
  return toJson(CredentialStatusSchema, value) as JsonObject;
}
function checkedMetadata(value: CredentialMetadata): CredentialMetadata {
  return {
    ...(value.status
      ? { status: statusMetadata(fromJson(CredentialStatusSchema, value.status)) }
      : {}),
    ...(value.clientSecret
      ? { clientSecret: statusMetadata(fromJson(CredentialStatusSchema, value.clientSecret)) }
      : {}),
    ...(value.flow
      ? {
          flow: {
            id: value.flow.id,
            actorId: value.flow.actorId,
            registrationId: value.flow.registrationId,
            expiresAt: value.flow.expiresAt,
            context: toJson(
              AuthorityContextSchema,
              fromJson(AuthorityContextSchema, value.flow.context),
            ) as JsonObject,
          },
        }
      : {}),
    ...(value.transition
      ? {
          transition: {
            id: value.transition.id,
            actorId: value.transition.actorId,
            startedAt: value.transition.startedAt,
          },
        }
      : {}),
  };
}
export function makeCredentialMetadataStore(db = getDb()) {
  async function get(id: string) {
    const [row] = await db
      .select()
      .from(connection)
      .where(and(eq(connection.id, id), eq(connection.provider, "mcp")));
    if (!row) throw new Error("MCP connection not found");
    return row;
  }
  async function claim(
    id: string,
    revision: number,
    generation: number,
    actorId: string,
    config: unknown,
    now: Date,
    intent?: { kind: "callback"; flowId: string } | { kind: "remove" },
  ) {
    const callbackId = intent?.kind === "callback" ? intent.flowId : undefined;
    const target = validateMcpConfig(config);
    const result = await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(connection)
        .where(and(eq(connection.id, id), eq(connection.provider, "mcp")))
        .for("update");
      if (
        !row ||
        row.configRevision !== revision ||
        row.authGeneration !== generation ||
        row.mcpCredential.transition
      )
        throw new Error("stale credential transition");
      if (
        callbackId &&
        (row.mcpCredential.flow?.id !== callbackId ||
          row.mcpCredential.flow.actorId !== actorId ||
          row.mcpCredential.flow.expiresAt <= now.getTime())
      )
        throw new Error("stale authorization flow");
      if (intent?.kind === "remove") {
        // Producers lock this connection before inserting history. The claim then
        // advances its revision and revokes it, so later producers cannot insert.
        for (const history of [mcpCatalog, mcpExecution, mcpAdmission, mcpDiscoveryAdmission]) {
          const retained = await tx
            .select({ connectionId: history.connectionId })
            .from(history)
            .where(eq(history.connectionId, id))
            .limit(1);
          if (retained.length) throw new McpConnectionHasHistory();
        }
      }
      const metadata = checkedMetadata(row.mcpCredential);
      metadata.transition = { id: crypto.randomUUID(), actorId, startedAt: now.getTime() };
      // Keep the exact pending attempt until the lifecycle adapter has durably
      // canceled it. Clearing it here would lose the coordinator fence subject.
      const nextRevision = revision + (callbackId ? 0 : 1),
        nextGeneration = generation + (callbackId ? 0 : 1);
      await tx
        .update(connection)
        .set({
          mcpCredential: metadata,
          configRevision: nextRevision,
          authGeneration: nextGeneration,
          revoked: true,
          enabled: false,
          testedAt: null,
          updatedAt: now,
        })
        .where(eq(connection.id, id));
      return {
        id,
        token: metadata.transition.id,
        revision: nextRevision,
        generation: nextGeneration,
        metadata,
        config: target,
      };
    });
    notifyMcpAuthorityChanged();
    return result;
  }
  async function stage(claim: CredentialClaim, metadata: CredentialMetadata, now: Date) {
    const safe = checkedMetadata({ ...metadata, transition: claim.metadata.transition });
    const [row] = await db
      .update(connection)
      .set({ mcpCredential: safe, updatedAt: now })
      .where(
        and(
          eq(connection.id, claim.id),
          eq(connection.configRevision, claim.revision),
          eq(connection.authGeneration, claim.generation),
          sql`${connection.mcpCredential}->'transition'->>'id' = ${claim.token}`,
        ),
      )
      .returning();
    if (!row) throw new Error("stale credential transition");
    claim.metadata = safe;
  }
  async function publish(
    claim: CredentialClaim,
    config: unknown,
    status: JsonObject | "none" | undefined,
    now: Date,
    names?: { alias: string; displayName: string },
  ) {
    const target = validateMcpConfig(config);
    const anonymous = status === "none";
    const receipt = status && !anonymous ? fromJson(CredentialStatusSchema, status) : undefined;
    if (
      receipt &&
      (target.auth.kind === "none" ||
        receipt.protocol !== 1 ||
        receipt.status !== "connected" ||
        !receipt.context ||
        receipt.context.connectionId !== claim.id ||
        receipt.context.configRevision !== BigInt(claim.revision) ||
        receipt.context.authorizationGeneration !== BigInt(claim.generation + 1) ||
        receipt.context.resource?.endpoint !== target.endpoint ||
        receipt.context.resource.zoneId !== target.zone ||
        !receipt.context.credentialIdentity ||
        !receipt.reference ||
        (target.auth.kind === "api_key"
          ? receipt.reference.kind !== CredentialKind.API_KEY ||
            receipt.reference.connectionId !== claim.id ||
            receipt.reference.name !== target.auth.secretRef
          : receipt.reference.kind !== CredentialKind.OAUTH ||
            receipt.reference.registrationId !== target.auth.clientRegistrationId))
    )
      throw new Error("stale authority receipt");
    const metadata = checkedMetadata({
      ...claim.metadata,
      ...(status && !anonymous ? { status } : {}),
    });
    if (anonymous) assertAnonymousMetadata(metadata);
    delete metadata.transition;
    if (receipt) delete metadata.flow;
    const [row] = await db
      .update(connection)
      .set({
        ...names,
        config: target,
        mcpCredential: metadata,
        ...(anonymous
          ? {
              credentialIdentity: anonymousIdentity(
                claim.id,
                target,
                claim.revision,
                claim.generation,
              ),
              revoked: false,
            }
          : receipt
            ? {
                authGeneration: claim.generation + 1,
                credentialIdentity: receipt.context!.credentialIdentity,
                revoked: false,
              }
            : {}),
        enabled: false,
        testedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(connection.id, claim.id),
          eq(connection.configRevision, claim.revision),
          eq(connection.authGeneration, claim.generation),
          sql`${connection.mcpCredential}->'transition'->>'id' = ${claim.token}`,
        ),
      )
      .returning();
    if (!row) throw new Error("stale credential transition");
    notifyMcpAuthorityChanged();
    return row;
  }
  return {
    get,
    claim,
    stage,
    publish,
    async remove(claim: CredentialClaim) {
      const rows = await db
        .delete(connection)
        .where(
          and(
            eq(connection.id, claim.id),
            eq(connection.configRevision, claim.revision),
            eq(connection.authGeneration, claim.generation),
            sql`${connection.mcpCredential}->'transition'->>'id' = ${claim.token}`,
          ),
        )
        .returning({ id: connection.id });
      if (!rows.length) throw new Error("stale credential transition");
      notifyMcpAuthorityChanged();
      return true;
    },
    async recover(id: string, revision: number, generation: number, actorId: string, now: Date) {
      const result = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(connection).where(eq(connection.id, id)).for("update");
        if (
          !row ||
          row.provider !== "mcp" ||
          row.configRevision !== revision ||
          row.authGeneration !== generation ||
          !row.mcpCredential.transition ||
          row.mcpCredential.transition.startedAt + 35000 > now.getTime()
        )
          throw new Error("stale or active credential transition");
        const metadata = checkedMetadata(row.mcpCredential);
        metadata.transition = { id: crypto.randomUUID(), actorId, startedAt: now.getTime() };
        await tx
          .update(connection)
          .set({ mcpCredential: metadata, updatedAt: now })
          .where(eq(connection.id, id));
        return {
          id,
          token: metadata.transition.id,
          revision,
          generation,
          metadata,
          config: validateMcpConfig(row.config),
        };
      });
      notifyMcpAuthorityChanged();
      return result;
    },
  };
}
export type CredentialMetadataStore = ReturnType<typeof makeCredentialMetadataStore>;
