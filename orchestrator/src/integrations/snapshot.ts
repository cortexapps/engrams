import { guestConfiguration, type LaunchSources } from "./launch.ts";
import type { TaskLaunchPolicy } from "../db/schema.ts";
import type { decodeWorkerLaunch } from "./worker-launch.ts";
import { credential } from "./mcp-accounts.ts";
import { authorizationTarget, validateBindingSnapshot } from "./authorization.ts";
import {
  compileCliIntegrations,
  loadRegistry,
  connectionSettings,
  type CredentialMintSourceJson,
  type IntegrationPolicyJson,
} from "../connectors/registry.ts";
import { grantsToCapabilities, resolveIntegrationGrants } from "./grants.ts";

type Worker = Awaited<ReturnType<typeof decodeWorkerLaunch>>;
type BindingMint = Extract<CredentialMintSourceJson, { oauth_binding: object }>["oauth_binding"];

async function validateCredentialSources(
  entries: { mint_source: CredentialMintSourceJson | null }[],
  owner: string | undefined,
  deps: LaunchSources,
  acceptBinding: (mint: BindingMint) => boolean,
) {
  const personal = new Set<string>();
  for (const entry of entries) {
    const source = entry.mint_source;
    if (source && "oauth_binding" in source && !acceptBinding(source.oauth_binding))
      throw new Error("The original MCP account was not recorded");
    if (source && "oauth_user" in source) {
      if (!owner || owner !== source.oauth_user.user_id)
        throw new Error("The original credential owner is unavailable");
      personal.add(source.oauth_user.provider);
    }
  }
  if (personal.size) {
    for (const row of (await deps.listUserConnectorCredentials?.()) ?? [])
      if (row.status === "connected") personal.delete(row.provider);
    if (personal.size) throw new Error("Reconnect the original personal credential");
  }
}

async function currentBindingTargets(
  { authority: { integrationConnections }, launch }: Worker,
  deps: LaunchSources,
  owner: string | undefined,
) {
  const rows = await deps.connections.getMany(integrationConnections.map(({ id }) => id));
  const current = new Map(rows.map((row) => [row.id, row]));
  const bound = integrationConnections.flatMap((saved) => {
    const row = current.get(saved.id);
    if (!row?.enabled || row.provider !== saved.provider)
      throw new Error("The original connection is unavailable");
    return saved.mcpBinding ? [{ saved, row, binding: saved.mcpBinding }] : [];
  });

  const targets = new Map<string, { provider: string; endpoint: string }>();
  if (!bound.length) return targets;
  const registry = await loadRegistry(deps.connectors);
  const member = launch.execution === "interactive" ? owner : undefined;
  await Promise.all(
    bound.map(async ({ saved, row, binding }) => {
      const { provider } = row;
      const connector = registry.get(provider);
      if (!connector) throw new Error("Missing connector");
      const target = authorizationTarget(connector, connectionSettings(row));
      await validateBindingSnapshot(saved, member, target);
      const server = launch.mcpServers.find((entry) => entry.name === provider);
      if (saved.mcpPowers && (server?.transport !== "http" || server.url !== target.endpoint))
        throw new Error("The original MCP endpoint is unavailable");
      if ((await credential(provider, binding.revision))?.status !== "connected")
        throw new Error("Reconnect the original MCP account");
      targets.set(binding.revision, { provider, endpoint: target.endpoint });
    }),
  );
  return targets;
}

/** The live rows determine eligibility. Only the decoded worker supplies the projection. */
export async function restoreWorkerIntegrations(worker: Worker, deps: LaunchSources) {
  try {
    const { authority, launch } = worker;
    const { integrationConnections, integrationGrants, capabilities, integrationPrincipalId } =
      authority;
    const { policy, integrationEnv, skills, surfacedCapabilities, mcpServers } = launch;
    const owner = launch.audience === "human" ? deps.oauthSubject?.id : undefined;
    if (launch.audience === "human" && (!owner || owner !== integrationPrincipalId))
      throw new Error("The original credential owner is unavailable");

    const targets = await currentBindingTargets(worker, deps, owner);
    await validateCredentialSources(
      [...policy.injects, ...(policy.mcp_injects ?? []), ...policy.tunnels],
      owner,
      deps,
      ({ revision, provider, endpoint }) => {
        const target = targets.get(revision);
        return target?.provider === provider && target.endpoint === endpoint;
      },
    );
    return structuredClone({
      policy,
      integrationEnv,
      bundles: skills,
      capabilities,
      surfacedCapabilities,
      droppedIntegrations: [],
      integrationGrants,
      integrationConnections,
      mcpServersJson: mcpServers.length ? JSON.stringify(mcpServers) : undefined,
    });
  } catch {
    throw new Error("Saved worker integrations are unavailable");
  }
}

/** Only account eligibility is live. Connection rows come from the launch snapshot. */
export async function restoreIntegrations(snapshot: TaskLaunchPolicy, deps: LaunchSources) {
  const owner = deps.oauthSubject?.id;
  for (const connection of snapshot.integrationConnections)
    await validateBindingSnapshot(connection, owner);
  const policy: IntegrationPolicyJson = snapshot.integrationPolicyJson
    ? JSON.parse(snapshot.integrationPolicyJson)
    : {
        network: { default: "deny", allow_hosts: [], allow_host_patterns: [] },
        injects: [],
        observes: [],
        secrets: [],
      };
  const revisions = new Set(
    snapshot.integrationConnections.map((c) => c.mcpBinding?.revision).filter(Boolean),
  );
  await validateCredentialSources(
    [...policy.injects, ...(policy.mcp_injects ?? [])],
    owner,
    deps,
    ({ revision }) => revisions.has(revision),
  );
  const grants = await resolveIntegrationGrants(snapshot.integrationGrants, deps.connections);
  let integrationEnv = snapshot.integrationEnv;
  // Sessions launched before the environment snapshot only have CLI capabilities.
  if (!integrationEnv && !snapshot.mcpServersJson && grants.length) {
    const settings = Object.fromEntries(
      grants.map(({ connection }) => [connection.provider, connectionSettings(connection)]),
    );
    const cli = compileCliIntegrations(
      grantsToCapabilities(grants),
      await loadRegistry(deps.connectors),
      settings,
    );
    integrationEnv = guestConfiguration(cli, grants).integrationEnv;
  }
  return {
    policy,
    integrationEnv: integrationEnv ?? {},
    bundles: snapshot.skills,
    capabilities: snapshot.capabilities,
    surfacedCapabilities: snapshot.surfacedCapabilities ?? grantsToCapabilities(grants),
    droppedIntegrations: [],
    integrationGrants: snapshot.integrationGrants,
    integrationConnections: snapshot.integrationConnections,
    mcpServersJson: snapshot.mcpServersJson,
  };
}
