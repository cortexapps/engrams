import { integrationSnapshotHash } from "../../integrations/grants.ts";
import type { WorkerAuthority, WorkerLaunch } from "../../integrations/worker-launch.ts";
import { policyFor } from "../../__tests__/projections.ts";

export const network = {
  default: "deny" as const,
  allowHosts: ["worker.example.test"],
  allowHostPatterns: [],
};

export function catalogWorker(
  ids: Pick<WorkerAuthority, "taskId" | "sessionId" | "profileId" | "integrationPrincipalId">,
  connection: WorkerAuthority["integrationConnections"][number],
  modelId: string | null,
  operations: string[],
) {
  const human = modelId === null;
  const snapshot = {
    ...ids,
    integrationConnections: [connection],
    integrationGrants: operations.map((operation) => ({
      connectionId: connection.id,
      operation,
      resourceConstraints: [],
    })),
  };
  const common = { version: 1, operation: "session", harness: "agent" } as const;
  const authority: WorkerAuthority = {
    ...snapshot,
    integrationSnapshotHash: integrationSnapshotHash(snapshot),
    capabilities: snapshot.integrationGrants.map((g) => "catalog:" + g.operation),
    route: human
      ? { ...common, kind: "native", modelId: "native", policyRevision: "session:v1:human" }
      : {
          ...common,
          kind: "routed",
          modelId,
          routerId: "openrouter",
          protocol: "anthropic_messages",
          adapterVersion: "1",
          apiOperation: "messages",
          configurationRevision: "openrouter:v1:openrouter.ai",
          policyRevision: "session:v1:programmatic",
        },
  };
  const profileNetwork = human ? { ...network, allowHosts: ["owner.example.test"] } : network;
  const launch: WorkerLaunch = {
    version: 1,
    audience: human ? "human" : "programmatic",
    execution: human ? "interactive" : "unattended",
    profileNetwork,
    imageUri: human ? "image:owner" : "image:worker",
    includeUserTokens: !human,
    effort: null,
    integrationEnv: {},
    envVars: {},
    skills: [],
    surfacedCapabilities: authority.capabilities,
    policy: policyFor([], undefined, { network: profileNetwork }),
    mcpServers: [],
  };
  return { authority, launch };
}
