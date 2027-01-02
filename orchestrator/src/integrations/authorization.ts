import type { ExecutionIdentity } from "../auth/execution.ts";
import { Code, ConnectError } from "@connectrpc/connect";
import { createHash } from "node:crypto";
import { nativeAuthorization } from "../connectors/mcp.ts";
import { destination, type ResolvedConnection } from "../connectors/resolve.ts";
import { type Connector } from "../connectors/registry.ts";
import type { IntegrationConnectionSnapshot } from "../db/schema.ts";
import { makeBindingStore } from "../db/integration-bindings.ts";

export function authorizationTarget(
  connector: Connector,
  settings?: Readonly<Record<string, string>>,
) {
  return target(connector, destination(connector, settings).remote);
}

function target(connector: Connector, remote: ResolvedConnection["remote"]) {
  const auth = nativeAuthorization(connector);
  if (!auth || !remote)
    throw new ConnectError("Missing MCP authorization settings", Code.InvalidArgument);
  const endpoint = remote.url;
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

export function matchesTarget(
  row: { issuer: string; targetHash: string | null; scopes: string[] },
  { auth, fingerprint }: ReturnType<typeof authorizationTarget>,
) {
  return (
    row.issuer === auth.issuer &&
    row.targetHash === fingerprint &&
    auth.scopes.every((scope) => row.scopes.includes(scope))
  );
}

export async function resolveBinding(
  connection: Pick<ResolvedConnection, "connectionId" | "connector" | "credentialScope" | "remote">,
  execution: ExecutionIdentity = { kind: "unattended" },
  store?: ReturnType<typeof makeBindingStore>,
) {
  const member = execution.kind === "interactive" ? execution.memberId : undefined;
  const key = bindingKey(connection.connectionId, connection.credentialScope === "user", member);
  const expected = target(connection.connector, connection.remote);
  const row = await (store ?? makeBindingStore()).active(key);
  if (!row || !matchesTarget(row, expected)) {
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
  expected?: ReturnType<typeof authorizationTarget>,
) {
  if (!mcpBinding) return;
  const key = bindingKey(id, mcpBinding.ownerKind === "user", member);
  const row = await makeBindingStore().active(key);
  if (
    !row ||
    row.id !== mcpBinding.id ||
    row.revision !== mcpBinding.revision ||
    row.method !== mcpBinding.method ||
    (expected && !matchesTarget(row, expected))
  )
    throw new ConnectError(
      "The original MCP account is no longer available",
      Code.FailedPrecondition,
    );
}
