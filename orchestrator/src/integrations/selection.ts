import { Code, ConnectError } from "@connectrpc/connect";
import { connectionSettings, type Connector } from "../connectors/schema.ts";
import { resolveConnections, type ResolvedConnection } from "../connectors/resolve.ts";
import type { ResolvedIntegrationGrant } from "./grants.ts";

export function mcpEnabled() {
  return process.env.ENGRAM_MCP_ENABLED === "1";
}

export function selectConnections(
  grants: readonly (ResolvedIntegrationGrant & { visible?: boolean })[],
  registry: Map<string, Connector>,
) {
  try {
    return resolveConnections(
      grants.map(({ grant, connection, visible }) => ({
        ...grant,
        visible,
        connection,
        provider: connection.provider,
        settings: connectionSettings(connection),
      })),
      registry,
    );
  } catch (error) {
    if (error instanceof ConnectError) throw error;
    throw new ConnectError(
      error instanceof Error ? error.message : "Invalid integration selection",
      Code.InvalidArgument,
    );
  }
}

export class IntegrationBlocker extends ConnectError {
  constructor(
    readonly reason: "disabled" | "feature" | "account" | "cli" | "unattended",
    message: string,
  ) {
    super(message, Code.FailedPrecondition);
  }
}

export function requireAvailable(item: ResolvedConnection) {
  if (!mcpEnabled() && item.powers.some((p) => p.authority))
    throw new IntegrationBlocker("feature", "MCP is unavailable");
}
