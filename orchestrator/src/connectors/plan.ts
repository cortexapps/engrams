import type { ResolvedConnection } from "./resolve.ts";
import type { SessionPolicyInputs } from "./schema.ts";
import { projectPolicy } from "./policy.ts";
import { projectCli, projectMcp } from "./harness.ts";

export function projectSession(plan: ResolvedConnection[], inputs: SessionPolicyInputs) {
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
  return { cli, mcp, policy: projectPolicy(plan, inputs) };
}
