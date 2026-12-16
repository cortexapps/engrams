import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";

import type { readWorkerLaunch } from "../db/session-routes.ts";
import { OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import { savedRouteUnavailable } from "../model-routers/session.ts";
import type { SessionCompileDeps, SessionCompileOpts } from "./task-create.ts";

export type Worker = NonNullable<Awaited<ReturnType<typeof readWorkerLaunch>>>;
export type ChildOverrides = Pick<SessionCompileOpts, "harness" | "model" | "effort" | "owner">;

const childOverrides = z.strictObject({
  harness: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  owner: z.strictObject({ name: z.string(), email: z.string() }).optional(),
});

/** Only a change to the harness or model starts a new route selection. */
export function workerSession(
  worker: Worker,
  subject: SessionCompileDeps["oauthSubject"],
  overrides: ChildOverrides,
) {
  const {
    authority: { route, integrationPrincipalId },
    launch,
  } = worker;
  const human = launch.audience === "human";
  if (human && (subject?.kind !== OauthSubjectKind.USER || subject.id !== integrationPrincipalId)) {
    throw new Error("Saved worker integrations are unavailable");
  }
  const parsed = childOverrides.safeParse(overrides);
  if (!parsed.success) throw savedRouteUnavailable();
  const { harness, model, effort, owner } = parsed.data;
  const inherited =
    (harness ?? route.harness) === route.harness && (model ?? route.modelId) === route.modelId;
  return {
    worker,
    profile: {
      harness: route.harness,
      modelRouter: route.kind === "routed" ? route.routerId : null,
      model: route.modelId,
      effort: launch.effort,
      includeUserTokens: launch.includeUserTokens,
      envVars: launch.envVars,
      skills: launch.skills,
    },
    opts: {
      harness,
      model,
      effort,
      owner: human ? owner : undefined,
      programmatic: !human,
      excludeHumanInteractionTools: true,
      expectedRoute: inherited ? route : undefined,
    },
  };
}

/** Host-side secrets must not replace the child's login, identity or published tools. */
export function checkWorkerSecrets(worker: Worker, userEnv?: string, orgEnv?: string) {
  const reserved = new Set([
    userEnv,
    orgEnv,
    "ENGRAM_USER_NAME",
    "ENGRAM_USER_EMAIL",
    "ENGRAM_TOOLS",
    "ENGRAM_MCP_SERVERS",
  ]);
  if (worker.launch.policy.secrets.some(({ env_var }) => reserved.has(env_var))) {
    throw savedRouteUnavailable();
  }
}

export function workerEffort(
  saved: string | null,
  requested: string | undefined,
  options: readonly { id: string }[],
  supported: boolean,
) {
  const effort = requested ?? saved;
  if (effort === null) return undefined;
  if (supported && options.some(({ id }) => id === effort)) return effort;
  if (requested === undefined) throw savedRouteUnavailable();
  throw new ConnectError(
    "The selected effort is not available for this session.",
    Code.InvalidArgument,
  );
}
