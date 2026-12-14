import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import { fromJson } from "@bufbuild/protobuf";
import type { IntegrationService } from "../gen/engram/app/v1/integration_pb.ts";
import { CredentialKind, CredentialStatusSchema } from "../gen/engram/mcp/v1/control_pb.ts";
import type { CredentialAdmin } from "./credential-admin.ts";
import { anonymousIdentity, validateMcpConfig } from "./config.ts";
import { requireAdmin, type GetSession } from "../rpc/require.ts";
import type {
  IntegrationConnectionRow,
  IntegrationConnectionStore,
} from "../db/integration-connections.ts";
import {
  mcpOperation,
  requireMcp,
  requireMcpHook,
  requireMcpServices,
  type McpServices,
} from "./contracts.ts";

export async function requireMcpHumanAdmin(ctx: HandlerContext, getSession: GetSession) {
  const actor = await requireAdmin(ctx, getSession);
  if (actor.serviceAccount)
    throw new ConnectError("a human administrator is required", Code.PermissionDenied);
  return actor;
}
async function statusToProto(
  { row, status }: Awaited<ReturnType<CredentialAdmin["status"]>>,
  policy: McpServices["credentialPolicy"],
) {
  const config = validateMcpConfig(row.config);
  const isPublic = config.auth.kind === "none";
  const receipt = isPublic ? undefined : status;
  let state = receipt?.status ?? "not_configured";
  if (isPublic)
    state =
      row.credentialIdentity ===
      anonymousIdentity(row.id, config, row.configRevision, row.authGeneration)
        ? "connected"
        : "disconnected";
  if (row.revoked || row.mcpCredential.transition) state = "disconnected";
  if (state === "connected" && policy) {
    // The authority context stores bare hex. The operator publishes a prefixed digest.
    try {
      const expected = await policy(config);
      if (
        !isPublic &&
        (receipt?.context?.policyRevision !== expected.policyRevision ||
          `sha256:${receipt?.context?.policyDigest}` !== expected.policyDigest)
      )
        state = "stale_policy";
    } catch {
      // Keep the reference visible so an administrator can still revoke or recover it.
      state = "policy_unavailable";
    }
  }
  return {
    status: state,
    reference: receipt?.reference?.name || receipt?.reference?.registrationId || "",
    kind: isPublic
      ? "none"
      : receipt?.reference?.kind === CredentialKind.API_KEY
        ? "api_key"
        : receipt?.reference?.kind === CredentialKind.OAUTH
          ? "oauth"
          : "",
    credentialIdentity: isPublic
      ? row.credentialIdentity
      : (receipt?.context?.credentialIdentity ?? ""),
    version: receipt?.version ?? 0n,
    reservationGeneration: receipt?.reference?.generation ?? 0n,
  };
}
type Methods =
  | "putMcpCredential"
  | "getMcpSetup"
  | "completeMcpAuthorization"
  | "recoverMcpCredential"
  | "authorizeMcp"
  | "disconnectMcp";
export function credentialHandlers(deps: {
  services?: McpServices;
  connections: IntegrationConnectionStore;
  getSession: GetSession;
  connectionToProto: (row: IntegrationConnectionRow) => { id: string };
}): Pick<ServiceImpl<typeof IntegrationService>, Methods> {
  function admin() {
    return requireMcpHook(requireMcp(deps.services).credentials);
  }
  function recoveryAdmin() {
    return requireMcpHook(requireMcpServices(deps.services).credentials);
  }
  async function result(id: string) {
    const row = await deps.connections.get(id);
    if (!row || row.provider !== "mcp")
      throw new ConnectError("MCP connection not found", Code.NotFound);
    const snapshot = await recoveryAdmin().status(id);
    return {
      connection: deps.connectionToProto(row),
      credential: await statusToProto(snapshot, deps.services?.credentialPolicy),
    };
  }
  return {
    async putMcpCredential(req, ctx) {
      const actor = await requireMcpHumanAdmin(ctx, deps.getSession);
      const service = admin();
      const kind =
        req.kind === "api_key"
          ? CredentialKind.API_KEY
          : req.kind === "client_secret"
            ? CredentialKind.CLIENT_SECRET
            : CredentialKind.UNSPECIFIED;
      return mcpOperation(async () => {
        await service.putSecret(
          req.connectionId,
          req.expectedRevision,
          req.expectedGeneration,
          actor.id,
          kind,
          req.header,
          req.value,
        );
        return result(req.connectionId);
      });
    },
    async authorizeMcp(req, ctx) {
      const actor = await requireMcpHumanAdmin(ctx, deps.getSession);
      const service = admin();
      return mcpOperation(() =>
        service.begin(
          req.connectionId,
          req.expectedRevision,
          req.expectedGeneration,
          actor.id,
          req.shareWithOrgSessions,
        ),
      );
    },
    async completeMcpAuthorization(req, ctx) {
      const actor = await requireMcpHumanAdmin(ctx, deps.getSession);
      const service = admin();
      return mcpOperation(async () => {
        await service.complete(
          req.connectionId,
          req.expectedRevision,
          req.expectedGeneration,
          actor.id,
          {
            flowId: req.flowId,
            state: req.state,
            code: req.code,
            issuer: req.issuer,
            redirectUri: req.redirectUri,
          },
        );
        return result(req.connectionId);
      });
    },
    async disconnectMcp(req, ctx) {
      const actor = await requireMcpHumanAdmin(ctx, deps.getSession);
      const service = recoveryAdmin();
      return mcpOperation(async () => {
        await service.disconnect(
          req.connectionId,
          req.expectedRevision,
          req.expectedGeneration,
          actor.id,
        );
        return result(req.connectionId);
      });
    },
    async recoverMcpCredential(req, ctx) {
      const actor = await requireMcpHumanAdmin(ctx, deps.getSession);
      const service = recoveryAdmin();
      return mcpOperation(async () => {
        await service.recover(
          req.connectionId,
          req.expectedRevision,
          req.expectedGeneration,
          actor.id,
        );
        return result(req.connectionId);
      });
    },
    async getMcpSetup(req, ctx) {
      await requireMcpHumanAdmin(ctx, deps.getSession);
      const service = deps.services;
      return mcpOperation(async () => {
        const base = {
          enabled: service?.enabled ?? false,
          recoveryAvailable: !!service?.credentials,
          discoveryAvailable: !!service?.enabled && !!service.discovery,
          registrations: service?.credentials?.registrations() ?? [],
          destinations: (await service?.destinations?.()) ?? [],
        };
        if (!req.connectionId) return base;
        const snapshot = await requireMcpHook(service?.credentials).status(req.connectionId);
        const { row } = snapshot;
        const connection = await deps.connections.get(row.id);
        if (!connection) throw new Error("connection not found");
        const client = row.mcpCredential.clientSecret
          ? fromJson(CredentialStatusSchema, row.mcpCredential.clientSecret)
          : undefined;
        return {
          ...base,
          current: {
            connection: deps.connectionToProto(connection),
            credential: await statusToProto(snapshot, service?.credentialPolicy),
          },
          transitionPending: !!row.mcpCredential.transition,
          flowId: row.mcpCredential.flow?.id ?? "",
          flowExpiresAt: row.mcpCredential.flow
            ? new Date(row.mcpCredential.flow.expiresAt).toISOString()
            : "",
          clientSecretConfigured: client?.status === "connected",
        };
      });
    },
  };
}
