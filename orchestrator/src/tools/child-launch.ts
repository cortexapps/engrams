import { encodeWorkerSession } from "../integrations/worker-launch.ts";
import {
  buildLaunchPolicy,
  compileWorkerChild,
  type CreatedTask,
  type SessionCompileDeps,
} from "../rpc/task-create.ts";
import type { ChildOverrides, Worker } from "../rpc/worker-session.ts";

/** Only the live input carries credentials. The worker projection precedes login. */
export async function prepareWorkerChild(
  worker: Worker,
  deps: SessionCompileDeps,
  overrides: ChildOverrides,
  { taskId, sessionId }: CreatedTask,
) {
  const { input, route, launch } = await compileWorkerChild(worker, deps, overrides);
  const session = encodeWorkerSession(
    { ...worker.authority, taskId, sessionId, route },
    launch,
    "primary",
  );
  const launchPolicy = buildLaunchPolicy(
    {
      id: session.profileId,
      harness: route.harness,
      includeUserTokens: launch.includeUserTokens,
      envVars: launch.envVars,
      network: launch.profileNetwork,
      secrets: [],
      repos: [],
      apps: [],
    },
    // The live request omits the integration environment when there are no grants.
    { ...input, integrationEnv: launch.integrationEnv },
  );
  return {
    input: { ...input, requestedSessionId: sessionId },
    session,
    launchPolicy: structuredClone(launchPolicy),
  };
}
