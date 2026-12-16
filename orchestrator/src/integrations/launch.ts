import { Code, ConnectError } from "@connectrpc/connect";
import { IntegrationBlocker, selectConnections, requireAvailable } from "./selection.ts";
import { credential } from "./mcp-accounts.ts";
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

async function resolveLaunchGrants(
  profile: Pick<ProfileRow, "integrationGrants">,
  deps: LaunchSources,
  opts: IntegrationOptions,
) {
  // Override lookup and profile resolution share one connection snapshot.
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
  const base = opts.capabilityOverride === undefined ? profile.integrationGrants : [];
  const resolved = await resolveIntegrationGrants([...base, ...overrides], connections);
  return resolved.map((entry, index) => ({
    ...entry,
    visible: opts.capabilityOverride !== undefined || index < base.length,
  }));
}

export async function assessIntegrations(
  profile: Pick<ProfileRow, "integrationGrants" | "network" | "secrets">,
  deps: LaunchSources,
  opts: IntegrationOptions,
) {
  const isHuman = !opts.programmatic;
  const registry = await loadRegistry(deps.connectors);
  const resolvedEffectiveGrants = await resolveLaunchGrants(profile, deps, opts);
  const plan = selectConnections(resolvedEffectiveGrants, registry);
  const unavailable = new Map<string, IntegrationBlocker>();
  for (const { connection } of resolvedEffectiveGrants) {
    if (!connection.enabled)
      unavailable.set(
        connection.id,
        new IntegrationBlocker(
          "disabled",
          `integration connection "${connection.alias}" is disabled`,
        ),
      );
  }
  const personal = plan.filter((c) => isHuman && c.credentialScope === "user" && c.legacy);
  const omittedIds = new Set<string>();
  const droppedIntegrations: string[] = [];
  if (personal.length) {
    const rows = (await deps.listUserConnectorCredentials?.()) ?? [];
    const connected = new Set(
      rows.filter((row) => row.status === "connected").map((row) => row.provider),
    );
    for (const c of personal) {
      if (unavailable.has(c.connectionId) || connected.has(c.connector.provider)) continue;
      if (c.native)
        unavailable.set(
          c.connectionId,
          new IntegrationBlocker("cli", "Connect your CLI account to use both surfaces"),
        );
      omittedIds.add(c.connectionId);
      droppedIntegrations.push(c.connector.display.name);
    }
  }
  const activeResolvedGrants = resolvedEffectiveGrants.filter(
    ({ connection }) => !omittedIds.has(connection.id),
  );
  const capabilities = grantsToCapabilities(activeResolvedGrants);
  const surfacedCapabilities = grantsToCapabilities(
    activeResolvedGrants.filter(({ visible }) => visible),
  );
  const execution =
    opts.execution?.kind === "interactive" &&
    opts.execution.memberId === deps.oauthSubject?.id &&
    isHuman
      ? opts.execution
      : undefined;
  const accounts = new Map<string, Awaited<ReturnType<typeof resolveBinding>>>();
  await Promise.all(
    plan.map(async (item) => {
      const id = item.connectionId;
      if (omittedIds.has(id) || unavailable.has(id)) return;
      try {
        if (item.native && item.credentialScope === "user" && !execution)
          throw new IntegrationBlocker(
            "unattended",
            "Select an organization connection for unattended runs",
          );
        requireAvailable(item);
        if (!item.native) return;
        const binding = await resolveBinding(item, execution);
        if ((await credential(item.connector.provider, binding.revision))?.status !== "connected")
          throw new IntegrationBlocker("account", "Reconnect the selected MCP account");
        accounts.set(id, binding);
      } catch (error) {
        if (!(error instanceof ConnectError) || error.code !== Code.FailedPrecondition) throw error;
        unavailable.set(
          id,
          error instanceof IntegrationBlocker
            ? error
            : new IntegrationBlocker("account", error.rawMessage),
        );
      }
    }),
  );
  const active = plan.filter(
    (c) => !omittedIds.has(c.connectionId) && !unavailable.has(c.connectionId),
  );
  const projection = projectSession(active, {
    bindings: accounts,
    network: opts.networkOverride ?? profile.network,
    secrets: opts.dropProfileSecretsAndEnv ? [] : profile.secrets,
    ...(isHuman && deps.oauthSubject ? { userSubjectId: deps.oauthSubject.id } : {}),
  });
  return {
    projection: { ...projection, bindings: accounts },
    plan,
    unavailable,
    omittedIds,
    registry,
    activeResolvedGrants,
    capabilities,
    surfacedCapabilities,
    droppedIntegrations,
  };
}

export async function planIntegrations(
  profile: ProfileRow,
  deps: LaunchSources,
  opts: IntegrationOptions,
) {
  const {
    projection,
    unavailable,
    registry,
    activeResolvedGrants,
    capabilities,
    surfacedCapabilities,
    droppedIntegrations,
  } = await assessIntegrations(profile, deps, opts);
  for (const error of unavailable.values()) throw error;
  const { cli: cliPlan, mcp: mcpPlan, bindings, policy } = projection;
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
