import { isDeepStrictEqual } from "node:util";
import {
  effectiveHosts,
  resolveSettings,
  type Connector,
  type IntegrationGrantSelection,
  type Operation,
} from "./schema.ts";
import { isTool, operationsFor, remoteHost, requirements, surfaces, type Surface } from "./mcp.ts";

export function destination(connector: Connector, stored?: Readonly<Record<string, string>>) {
  const settings = resolveSettings(connector, stored);
  const hosts = effectiveHosts(connector, settings);
  const mcp = connector.mcp;
  if (mcp?.transport !== "http") return { settings, hosts, remote: undefined };
  const host = remoteHost(mcp, connector.hosts.length ? connector.hosts : hosts);
  return { settings, hosts, remote: { host, url: `https://${host}${mcp.endpoint}` } };
}

export function settingsEnvironment(connector: Connector, settings: Readonly<Record<string, string>>) {
  const env: Record<string, string> = {};
  for (const setting of connector.settings ?? []) {
    const value = settings[setting.name];
    if (setting.env !== undefined && value !== undefined) env[setting.env] = value;
  }
  return env;
}

interface Power {
  grant: IntegrationGrantSelection;
  operations: Operation[];
  authority?: string;
}

export type ResolvedConnection = ReturnType<typeof destination> & {
  connectionId: string;
  connector: Connector;
  surface: Surface;
  credentialScope: "user" | "org";
  powers: Power[];
  legacy: boolean;
  native: boolean;
  publishCli: boolean;
};

/** One operation targets either the MCP endpoint or the connection's API hosts. */
export function operationHosts(connection: ResolvedConnection, op: Operation): string[] | undefined {
  const { hosts, remote } = connection;
  if (isTool(op.match)) return remote ? [remote.host] : undefined;
  if (!op.match && connection.connector.mcp?.transport === "stdio") return undefined;
  return hosts.filter((host) => hosts.length === 1 || host !== remote?.host);
}

export function selectedHosts(connection: ResolvedConnection): string[] {
  return [...new Set(connection.powers.flatMap(({ operations }) =>
    operations.flatMap((op) => operationHosts(connection, op) ?? []),
  ))];
}

export function resolveConnections(
  grants: readonly IntegrationGrantSelection[],
  registry: Map<string, Connector>,
): ResolvedConnection[] {
  const connections = new Map<string, ResolvedConnection>();
  for (const grant of grants) {
    const { connectionId, provider } = grant;
    const connector = registry.get(provider);
    if (!connector) {
      if (grant.authority || grant.surface === "mcp" || grant.surface === "both")
        throw new Error("Missing integration definition");
      continue;
    }
    const options = surfaces(connector);
    const surface = grant.surface ?? options[0]!;
    const credentialScope = grant.credentialScope ?? "org";
    let connection = connections.get(connectionId);
    if (!connection) {
      connection = {
        connectionId,
        connector,
        surface,
        credentialScope,
        ...destination(connector, grant.settings),
        powers: [],
        legacy: false,
        native: false,
        publishCli: false,
      };
      connections.set(connectionId, connection);
    }
    if (connection.connector !== connector) throw new Error("Conflicting connection providers");
    if (connection.surface !== surface) throw new Error("Choose one surface for each connection");
    if (connection.credentialScope !== credentialScope)
      throw new Error("Choose one credential owner per connection");
    const operations = operationsFor(connector, grant.operation, surface);
    if (!options.includes(surface) || (connector.mcp && !operations.length))
      throw new Error(`Unsupported surface for ${provider} ${grant.operation}`);
    const {
      authority,
      mcp,
      needsLegacy,
      personal: canUsePersonal,
    } = requirements(connector, surface, operations);
    if (grant.authority && grant.authority !== authority)
      throw new Error(
        "Integration authentication changed. Remove the old grant and review the connection.",
      );
    if (credentialScope === "user" && !canUsePersonal)
      throw new Error(`connector "${provider}" does not support user-scoped credentials`);
    connection.powers.push({ grant, operations, authority });
    connection.legacy ||= needsLegacy;
    connection.native ||= mcp === "native";
    connection.publishCli ||=
      grant.visible !== false && surface !== "mcp" && !!connector.cli && operations.length > 0;
  }
  const servers = new Set<string>();
  const personal = new Set<string>();
  const cli = new Map<string, ResolvedConnection>();
  for (const c of connections.values()) {
    const { provider, mcp } = c.connector;
    if (c.legacy && c.credentialScope === "user") {
      if (personal.has(provider))
        throw new Error("Personal API credentials allow one connection per provider");
      personal.add(provider);
    }
    if (c.surface !== "cli" && mcp) {
      if (servers.has(provider)) throw new Error("Duplicate MCP server name");
      servers.add(provider);
      if (
        mcp.transport === "http" &&
        !c.powers.some((p) => p.operations.some((op) => isTool(op.match)))
      )
        throw new Error("Select at least one MCP tool for this connection");
    }
    if (c.publishCli) {
      const prior = cli.get(provider);
      if (
        prior &&
        (mcp ||
          !isDeepStrictEqual(
            settingsEnvironment(c.connector, prior.settings),
            settingsEnvironment(c.connector, c.settings),
          ))
      )
        throw new Error("Two connections cannot configure the same CLI");
      cli.set(provider, c);
    }
  }
  return [...connections.values()];
}
