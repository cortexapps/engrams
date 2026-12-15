import { type PlannedOperationGrant, resolveOperations } from "./mcp.ts";
import {
  type Connector,
  type SessionPolicyInputs,
  type IntegrationGrantSelection,
} from "./schema.ts";
import { projectPolicy } from "./policy.ts";
import { projectCli, projectMcp } from "./harness.ts";
import { isTool } from "./mcp.ts";

/** Extra capabilities can authorize egress without publishing a model tool. */
export async function compileSessionIntegrations(
  grants: readonly (IntegrationGrantSelection & { visible: boolean })[],
  registry: Map<string, Connector>,
  inputs: SessionPolicyInputs,
  replaced: boolean,
  bindingFor?: (item: PlannedOperationGrant) => Promise<string>,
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
  const bindings = new Map<string, string>();
  if (!replaced) {
    for (const item of plan) {
      const { grant, connector, operations } = item;
      if (
        connector.mcp?.transport !== "http" ||
        !connector.mcp.authorization ||
        !operations.some((op) => isTool(op.match)) ||
        bindings.has(grant.connectionId)
      )
        continue;
      if (!bindingFor) throw new Error("Missing authorization resolver");
      bindings.set(grant.connectionId, await bindingFor(item));
    }
  }
  return { cli, mcp, policy: projectPolicy(replaced ? [] : plan, { ...inputs, bindings }) };
}
