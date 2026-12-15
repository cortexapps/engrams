import { type McpBindingSnapshot } from "../db/schema.ts";
import { type ResolvedConnection, resolveConnections } from "./resolve.ts";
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
  bindingFor?: (item: ResolvedConnection) => Promise<McpBindingSnapshot>,
) {
  return projectSession(resolveConnections(grants, registry), inputs, bindingFor);
}

export async function projectSession(
  plan: ResolvedConnection[],
  inputs: SessionPolicyInputs,
  bindingFor?: (item: ResolvedConnection) => Promise<McpBindingSnapshot>,
) {
  const mcp = projectMcp(plan);
  const published = plan.filter((item) => item.publishCli);
  const cli = projectCli(published);
  for (const entry of cli.enabled) {
    if (mcp.both.has(entry.provider)) {
      entry.mcpServer = entry.provider;
      entry.mcpDoc =
        published.find((c) => c.connector.provider === entry.provider)?.connector.mcp?.doc ?? "";
    }
  }
  const bindings = new Map<string, McpBindingSnapshot>();
  for (const item of plan) {
    if (!item.native) continue;
    if (!bindingFor) throw new Error("Missing authorization resolver");
    bindings.set(item.connectionId, await bindingFor(item));
  }
  return { cli, mcp, bindings, policy: projectPolicy(plan, { ...inputs, bindings }) };
}
