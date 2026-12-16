import type { taskSession } from "../db/schema.ts";
import { workerLaunchDigest } from "../integrations/worker-launch.ts";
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
  const authority = structuredClone({ ...worker.authority, taskId, sessionId, route });
  const { route: sessionRoute, ...columns } = authority;
  const session = {
    ...columns,
    role: "primary",
    sessionRoute,
    workerLaunch: { ...launch, digest: workerLaunchDigest(authority, launch) },
  } satisfies typeof taskSession.$inferInsert;
  const launchPolicy = buildLaunchPolicy(
    {
      id: authority.profileId,
      harness: route.harness,
      includeUserTokens: launch.includeUserTokens,
      envVars: launch.envVars,
      network: structuredClone(launch.profileNetwork),
      secrets: [],
      repos: [],
      apps: [],
    },
    // The live request omits the integration environment when there are no grants.
    { ...input, integrationEnv: launch.integrationEnv },
  );
  return { input: { ...input, requestedSessionId: sessionId }, session, launchPolicy };
}
