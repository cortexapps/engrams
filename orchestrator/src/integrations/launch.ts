import { Code, ConnectError } from "@connectrpc/connect";
import { resolveConnections } from "../connectors/resolve.ts";
import { projectSession } from "../connectors/plan.ts";
import { resolveBinding } from "./authorization.ts";
import {
  connectionSettings,
  loadRegistry,
  resolveConnectorFederated,
  type Connector,
} from "../connectors/registry.ts";
import { connectorExtension } from "../connectors/extensions.ts";
import type { FederatedSpec } from "./federated-exchange.ts";
import type { ProfileRow } from "../db/profiles.ts";
import type { IntegrationConnectionRow } from "../db/integration-connections.ts";
import type { CustomConnectorSource } from "../connectors/registry.ts";
import type { IntegrationConnectionStore } from "../db/integration-connections.ts";
import type { ProfileNetwork } from "../db/schema.ts";
import type { ExecutionIdentity } from "../auth/execution.ts";
import { log, errorMessage } from "../log.ts";
import {
  defaultConnectionGrants,
  grantsToCapabilities,
  extensionGrants,
  resolveIntegrationGrants,
  snapshotConnection,
  withConnectionMemo,
  type ResolvedIntegrationGrant,
} from "./grants.ts";
import type { CliIntegrationPlan } from "../connectors/harness.ts";
export interface LaunchSources {
  connectors: CustomConnectorSource;
  connections: IntegrationConnectionStore;
  oauthSubject?: { id: string };
  listUserConnectorCredentials?: () => Promise<Array<{ provider: string; status: string }>>;
}

export interface IntegrationOptions {
  extraCapabilities?: readonly string[];
  capabilityOverride?: readonly string[];
  networkOverride?: ProfileNetwork;
  dropProfileSecretsAndEnv?: boolean;
  /** Service accounts use organization credentials. Human API keys retain the
   * owner's harness credentials but cannot borrow interactive MCP consent. */
  programmatic?: boolean;
  execution?: ExecutionIdentity;
}

export async function planIntegrations(
  profile: ProfileRow,
  deps: LaunchSources,
  opts: IntegrationOptions,
) {
  const isHuman = !opts.programmatic;
  const registry = await loadRegistry(deps.connectors);
  // One memo per create: every grant-resolution step below reuses the rows the
  // first step fetched, so a create resolves each connection id exactly once.
  const connections = withConnectionMemo(deps.connections);
  const overrideGrants = await defaultConnectionGrants(
    opts.capabilityOverride ?? opts.extraCapabilities ?? [],
    connections,
  );
  const overrides = overrideGrants.map((grant) => {
    const original = profile.integrationGrants.find(
      (g) => g.connectionId === grant.connectionId && g.operation === grant.operation,
    );
    const connection =
      original ?? profile.integrationGrants.find((g) => g.connectionId === grant.connectionId);
    if (!connection) return grant;
    // Legacy overrides select organization powers. Native accounts must retain their owner.
    if (
      opts.capabilityOverride !== undefined &&
      !connection.authority &&
      (!connection.surface || connection.surface === "cli")
    )
      return grant;
    return {
      ...grant,
      ...(connection.surface ? { surface: connection.surface } : {}),
      ...(connection.credentialScope ? { credentialScope: connection.credentialScope } : {}),
      ...(original?.authority ? { authority: original.authority } : {}),
    };
  });
  const effectiveGrants =
    opts.capabilityOverride !== undefined
      ? overrides
      : [...profile.integrationGrants, ...overrides];
  const resolvedEffectiveGrants = await resolveIntegrationGrants(effectiveGrants, connections);
  const disabledConnection = resolvedEffectiveGrants.find(({ connection }) => !connection.enabled);
  if (disabledConnection) {
    throw new ConnectError(
      `integration connection "${disabledConnection.connection.alias}" is disabled`,
      Code.FailedPrecondition,
    );
  }
  const profileGrants = new Set(profile.integrationGrants);
  const visible = (grant: (typeof effectiveGrants)[number]) =>
    opts.capabilityOverride !== undefined || profileGrants.has(grant);
  const plan = resolveConnections(
    resolvedEffectiveGrants.map(({ grant, connection }) => ({
      ...grant,
      visible: visible(grant),
      provider: connection.provider,
      connection,
      settings: connectionSettings(connection),
    })),
    registry,
  );
  const personal = plan.filter((c) => isHuman && c.credentialScope === "user" && c.legacy);
  const disabledIds = new Set<string>();
  const droppedIntegrations: string[] = [];
  if (personal.length) {
    const rows = (await deps.listUserConnectorCredentials?.()) ?? [];
    const connected = new Set(
      rows.filter((row) => row.status === "connected").map((row) => row.provider),
    );
    for (const c of personal) {
      if (connected.has(c.connector.provider)) continue;
      if (c.native)
        throw new ConnectError(
          "Connect your CLI account to use both surfaces",
          Code.FailedPrecondition,
        );
      disabledIds.add(c.connectionId);
      droppedIntegrations.push(c.connector.display.name);
    }
  }
  const activeResolvedGrants = resolvedEffectiveGrants.filter(
    ({ connection }) => !disabledIds.has(connection.id),
  );
  const capabilities = grantsToCapabilities(activeResolvedGrants);
  const surfacedCapabilities = grantsToCapabilities(
    activeResolvedGrants.filter(({ grant }) => visible(grant)),
  );
  const execution =
    opts.execution?.kind === "interactive" &&
    opts.execution.memberId === deps.oauthSubject?.id &&
    isHuman
      ? opts.execution
      : undefined;
  const {
    cli: cliPlan,
    mcp: mcpPlan,
    bindings,
    policy,
  } = await projectSession(
    plan.filter((c) => !disabledIds.has(c.connectionId)),
    {
      network: opts.networkOverride ?? profile.network,
      secrets: opts.dropProfileSecretsAndEnv ? [] : profile.secrets,
      ...(isHuman && deps.oauthSubject ? { userSubjectId: deps.oauthSubject.id } : {}),
    },
    (item) => resolveBinding(item, execution),
  );
  if (
    (mcpPlan.servers.length ||
      policy.gates?.length ||
      policy.mcp_injects?.length ||
      policy.observes.some((o) => o.mcp_tool || o.success_no_mcp_error)) &&
    process.env.ENGRAM_MCP_ENABLED !== "1"
  )
    throw new Error("MCP is unavailable");
  const { integrationEnv, bundles } = guestConfiguration(
    cliPlan,
    activeResolvedGrants,
    mcpPlan.bundles,
  );
  return {
    policy,
    integrationEnv,
    bundles,
    capabilities,
    surfacedCapabilities,
    droppedIntegrations,
    mcpServersJson: mcpPlan.servers.length ? JSON.stringify(mcpPlan.servers) : undefined,

    // The snapshot records the authority the session ACTUALLY holds — a
    // dropped user-scoped integration leaves no grant behind.
    integrationGrants: activeResolvedGrants.map(({ grant }) => grant),
    integrationConnections: [
      ...new Map(
        activeResolvedGrants.map(({ connection }) => [
          connection.id,
          {
            ...snapshotConnection(connection, launchFederated(registry, connection)),
            ...(mcpPlan.powers.has(connection.id)
              ? { mcpPowers: mcpPlan.powers.get(connection.id) }
              : {}),
            ...(bindings.has(connection.id) ? { mcpBinding: bindings.get(connection.id) } : {}),
          },
        ]),
      ).values(),
    ],
  };
}

/**
 * The exchange a federated connector's connection launches with. Undefined
 * for another credential source, and for an exchange that does not resolve:
 * the policy then holds no entry for the connection either. Undefined also
 * for a connector with an extension: the broker resolves that exchange from
 * the snapshot config, which is the snapshot shape every build reads.
 */
function launchFederated(
  registry: Map<string, Connector>,
  connection: IntegrationConnectionRow,
): FederatedSpec | undefined {
  const connector = registry.get(connection.provider);
  if (!connector || connectorExtension(connection.provider)) return undefined;
  try {
    return resolveConnectorFederated(connector, connectionSettings(connection)) ?? undefined;
  } catch (error) {
    log.warn(
      { provider: connection.provider, connectionId: connection.id, error: errorMessage(error) },
      "task-create: federated connection is not configured; the session gets no credential for it",
    );
    return undefined;
  }
}

export function guestConfiguration(
  cliPlan: CliIntegrationPlan,
  activeResolvedGrants: readonly ResolvedIntegrationGrant[],
  mcpBundles: readonly string[] = [],
) {
  const activeExtensions = extensionGrants(activeResolvedGrants);
  // The CLIs of connector `cli` facets, then the CLIs of extensions.
  const enabledCli = [
    ...cliPlan.enabled,
    ...activeExtensions.map(({ provider, extension }) => ({
      provider,
      displayName: extension.cli.displayName,
      bins: [...extension.cli.bins],
      doc: extension.cli.doc,
    })),
  ];
  const integrationEnv: Record<string, string> = { ...cliPlan.dummyEnv, ...cliPlan.settingsEnv };
  if (enabledCli.length) integrationEnv.ENGRAM_CLI_INTEGRATIONS = JSON.stringify(enabledCli);
  for (const { extension } of activeExtensions) Object.assign(integrationEnv, extension.guestEnv);
  const bundles = [
    ...cliPlan.bundles,
    ...mcpBundles,
    ...activeExtensions.flatMap(({ extension }) => [...extension.guestBundles]),
  ];
  return { integrationEnv, bundles: [...new Set(bundles)] };
}
