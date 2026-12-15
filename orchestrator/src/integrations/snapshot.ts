import type { TaskLaunchPolicy } from "../db/schema.ts";
import type { SessionCompileDeps } from "../rpc/task-create.ts";
import { validateBindingSnapshot } from "./authorization.ts";
import {
  compileCliIntegrations,
  loadRegistry,
  connectionSettings,
  type IntegrationPolicyJson,
} from "../connectors/registry.ts";
import { grantsToCapabilities, resolveIntegrationGrants } from "./grants.ts";

/** Only account eligibility is live. Connection rows come from the launch snapshot. */
export async function restoreIntegrations(snapshot: TaskLaunchPolicy, deps: SessionCompileDeps) {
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
  const personal = new Set<string>();
  for (const entry of [...policy.injects, ...(policy.mcp_injects ?? [])]) {
    const source = entry.mint_source;
    if (source && "oauth_binding" in source && !revisions.has(source.oauth_binding.revision))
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
    integrationEnv = { ...cli.dummyEnv, ...cli.settingsEnv };
    if (cli.enabled.length) integrationEnv.ENGRAM_CLI_INTEGRATIONS = JSON.stringify(cli.enabled);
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
