import {
  connectorRegistry,
  type IntegrationGrantSelection,
  type SessionPolicyInputs,
} from "../connectors/registry.ts";
import { projectPolicy } from "../connectors/policy.ts";
import { projectMcp } from "../connectors/harness.ts";
import { projectSession } from "../connectors/plan.ts";
import { resolveConnections, type ResolvedConnection } from "../connectors/resolve.ts";
import type { McpBindingSnapshot } from "../db/schema.ts";

export function policyFor(
  grants: readonly IntegrationGrantSelection[],
  registry = connectorRegistry(),
  inputs?: SessionPolicyInputs,
) {
  return projectPolicy(resolveConnections(grants, registry), inputs);
}
export function serversFor(
  grants: readonly IntegrationGrantSelection[],
  registry = connectorRegistry(),
) {
  return projectMcp(resolveConnections(grants, registry));
}
export async function sessionFor(
  grants: readonly IntegrationGrantSelection[],
  registry = connectorRegistry(),
  inputs: SessionPolicyInputs,
  bind?: (item: ResolvedConnection) => Promise<McpBindingSnapshot>,
) {
  const plan = resolveConnections(grants, registry);
  const bindings = new Map<string, McpBindingSnapshot>();
  for (const item of plan)
    if (item.native && bind) bindings.set(item.connectionId, await bind(item));
  return { ...projectSession(plan, { ...inputs, bindings }), bindings };
}
