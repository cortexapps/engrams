import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";

import type { readWorkerLaunch } from "../db/session-routes.ts";
import { OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import { savedRouteUnavailable } from "../model-routers/session.ts";
import type {
  HarnessDescriptorView,
  SessionCompileDeps,
  SessionCompileOpts,
} from "./task-create.ts";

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
  const sameHarness = (harness ?? route.harness) === route.harness;
  // Each native harness owns its model aliases. A router owns them across harnesses.
  if (route.kind === "native" && !sameHarness && model === undefined) throw savedRouteUnavailable();
  const inherited = sameHarness && (model ?? route.modelId) === route.modelId;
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

export const workerFields: ReadonlySet<string> = new Set([
  "ENGRAM_USER_NAME",
  "ENGRAM_USER_EMAIL",
  "ENGRAM_TOOLS",
  "ENGRAM_MCP_SERVERS",
  "ENGRAM_APPEND_SYSTEM_PROMPT",
  "ENGRAM_BROWSER_VIEW_ENABLED",
]);

/** A saved secret cannot enable an inactive login or replace an active one. */
export function checkWorkerSecrets(
  worker: Worker,
  auth: HarnessDescriptorView["auth"],
  activeLogin: string | undefined,
) {
  if (activeLogin && workerFields.has(activeLogin)) throw savedRouteUnavailable();
  for (const { env_var } of worker.launch.policy.secrets) {
    if (workerFields.has(env_var) || env_var === auth?.userEnv || env_var === auth?.orgEnv)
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
