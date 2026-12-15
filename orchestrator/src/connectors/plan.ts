import { type PlannedOperationGrant, resolveOperations } from "./mcp.ts";
import {
  type Connector,
  type SessionPolicyInputs,
  type IntegrationGrantSelection,
} from "./schema.ts";
import { projectPolicy } from "./policy.ts";
import { projectCli, projectMcp } from "./harness.ts";

/** Extra capabilities can authorize egress without publishing a model tool. */
export function compileSessionIntegrations(
  grants: readonly (IntegrationGrantSelection & { visible: boolean })[],
  registry: Map<string, Connector>,
  inputs: SessionPolicyInputs,
  replaced: boolean,
) {
  const visible = new Set<IntegrationGrantSelection>(grants.filter((g) => g.visible));
  const plan = resolveOperations(grants, registry);
  const published = plan.filter(({ grant }) => visible.has(grant));
  const mcp = projectMcp(replaced ? [] : published);
  const settings: Record<string, Readonly<Record<string, string>>> = Object.create(null);
  const owners = new Map<string, string>();
  for (const { grant, connector, surface, operations } of published) {
    if (surface === "mcp" || !connector.cli || !operations.length) continue;
    const owner = owners.get(grant.provider);
    if (owner && owner !== grant.connectionId)
      throw new Error("Two connections cannot configure the same CLI");
    owners.set(grant.provider, grant.connectionId);
    settings[grant.provider] = grant.settings ?? {};
  }
  const cli = projectCli(owners.keys(), registry, settings);
  for (const entry of cli.enabled) {
    if (mcp.both.has(entry.provider)) {
      entry.mcpServer = entry.provider;
      entry.mcpDoc = registry.get(entry.provider)?.mcp?.doc ?? "";
    }
  }
  return { cli, mcp, policy: projectPolicy(replaced ? [] : plan, inputs) };
}
