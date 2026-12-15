import { type McpBindingSnapshot } from "../db/schema.ts";
import { type PlannedOperationGrant, resolveOperations } from "./mcp.ts";
import {
  type Connector,
  type SessionPolicyInputs,
  type IntegrationGrantSelection,
} from "./schema.ts";
import { projectPolicy } from "./policy.ts";
import { projectCli, projectMcp } from "./harness.ts";

/** Extra capabilities can authorize egress without publishing a model tool. */
export async function compileSessionIntegrations(
  grants: readonly (IntegrationGrantSelection & { visible: boolean })[],
  registry: Map<string, Connector>,
  inputs: SessionPolicyInputs,
  bindingFor?: (item: PlannedOperationGrant) => Promise<McpBindingSnapshot>,
) {
  return projectSession(resolveOperations(grants, registry), registry, inputs, bindingFor);
}

export async function projectSession(
  plan: PlannedOperationGrant[],
  registry: Map<string, Connector>,
  inputs: SessionPolicyInputs,
  bindingFor?: (item: PlannedOperationGrant) => Promise<McpBindingSnapshot>,
) {
  const published = plan.filter(({ grant }) => grant.visible);
  const mcp = projectMcp(published);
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
  const bindings = new Map<string, McpBindingSnapshot>();
  for (const item of plan) {
    const { grant, credentials } = item;
    if (credentials.mcp !== "native" || bindings.has(grant.connectionId)) continue;
    if (!bindingFor) throw new Error("Missing authorization resolver");
    bindings.set(grant.connectionId, await bindingFor(item));
  }
  return { cli, mcp, bindings, policy: projectPolicy(plan, { ...inputs, bindings }) };
}

/** A connection can need both a legacy API credential and a native account. */
export function accountRequirements(plan: PlannedOperationGrant[]) {
  const accounts = new Map<
    string,
    { item: PlannedOperationGrant; legacy: boolean; native: boolean }
  >();
  for (const item of plan) {
    const id = item.grant.connectionId;
    const account = accounts.get(id) ?? { item, legacy: false, native: false };
    account.legacy ||= item.credentials.needsLegacy;
    account.native ||= item.credentials.mcp === "native";
    accounts.set(id, account);
  }
  return accounts;
}
