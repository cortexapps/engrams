import { Code, ConnectError } from "@connectrpc/connect";
import { createHash } from "node:crypto";
import { nativeAuthorization, remoteHost, type PlannedOperationGrant } from "../connectors/mcp.ts";
import { effectiveHosts, resolveSettings, type Connector } from "../connectors/registry.ts";
import type { IntegrationConnectionSnapshot } from "../db/schema.ts";
import { makeBindingStore } from "../db/integration-bindings.ts";

export function authorizationTarget(
  connector: Connector,
  settings?: Readonly<Record<string, string>>,
) {
  const mcp = connector.mcp;
  const auth = nativeAuthorization(connector);
  if (!auth || mcp?.transport !== "http")
    throw new ConnectError("Missing MCP authorization settings", Code.InvalidArgument);
  const host = remoteHost(mcp, effectiveHosts(connector, resolveSettings(connector, settings)));
  const endpoint = `https://${host}${mcp.endpoint}`;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([connector.provider, endpoint, auth]))
    .digest("hex");
  return { endpoint, auth, fingerprint };
}

export function bindingKey(connectionId: string, personal: boolean, userId?: string) {
  if (personal && !userId)
    throw new ConnectError(
      "Select an organization connection for unattended runs",
      Code.FailedPrecondition,
    );
  return {
    connectionId,
    endpoint: "mcp" as const,
    ownerKind: personal ? ("user" as const) : ("org" as const),
    ownerId: userId && personal ? userId : connectionId,
  };
}

export async function resolveBinding(
  {
    grant,
    connector,
  }: {
    connector: Connector;
    grant: Pick<PlannedOperationGrant["grant"], "connectionId" | "settings" | "credentialScope">;
  },
  member?: string,
  store?: ReturnType<typeof makeBindingStore>,
) {
  const key = bindingKey(grant.connectionId, grant.credentialScope === "user", member);
  const target = authorizationTarget(connector, grant.settings);
  const row = await (store ?? makeBindingStore()).read(key);
  if (
    !row || row.status!=="active" ||
    row.issuer !== target.auth.issuer ||
    row.targetHash !== target.fingerprint ||
    target.auth.scopes.some((s) => !row.scopes.includes(s))
  ) {
    throw new ConnectError(
      "Connect the selected MCP account before launch",
      Code.FailedPrecondition,
    );
  }
  const { id, revision, ownerKind, method } = row;
  return { id, revision, ownerKind, method };
}

export async function validateBindingSnapshot(
  { id, mcpBinding }: Pick<IntegrationConnectionSnapshot, "id" | "mcpBinding">,
  member?: string,
) {
  if (!mcpBinding) return;
  const key = bindingKey(id, mcpBinding.ownerKind === "user", member);
  const row = await makeBindingStore().read(key);
  if (
    !row || row.status!=="active" ||
    row.id !== mcpBinding.id ||
    row.revision !== mcpBinding.revision ||
    row.method !== mcpBinding.method
  )
    throw new ConnectError(
      "The original MCP account is no longer available",
      Code.FailedPrecondition,
    );
}
