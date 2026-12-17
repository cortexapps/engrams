import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { orgSecret } from "../control-plane/client.ts";
import {
  makeBackgroundModelGrantStore,
  type BackgroundGrantKey,
} from "../db/background-model-grants.ts";
import type { getDb } from "../db/client.ts";
import { readLegacyTitleBinding } from "../db/legacy-title-binding.ts";
import { makeRouterInventoryStore } from "../db/router-inventory.ts";
import { readTitleRollout } from "../db/title-route-rollout.ts";
import { backgroundIdentifier, OPENROUTER_TITLE_MODEL, type TitleChoice } from "./background.ts";
import {
  allowedRouters,
  getModelRouterDefinition,
  type TextAdapter,
  type TextInput,
} from "./registry.ts";

type Database = ReturnType<typeof getDb>;
type TitleRoute = Extract<TitleChoice, { kind: "route" }>;

export function titlePolicyRevision(source: "original" | "inventory", revision: number) {
  return `title:v1:${source}:${revision}`;
}

const targets = z.array(
  z.object({
    id: backgroundIdentifier,
    label: z.string().trim().min(1),
    protocols: z.array(backgroundIdentifier),
    features: z.array(backgroundIdentifier),
  }),
);

async function discovered(db: Database, key: BackgroundGrantKey, adapter: TextAdapter) {
  const snapshot = await makeRouterInventoryStore(db).read({ ...key, operation: "generate_text" });
  if (!snapshot?.lastSuccessfulSyncAt) return false;
  const parsed = targets.safeParse(snapshot.targets);
  if (!parsed.success) return false;
  const ids = new Set(parsed.data.map((target) => target.id));
  if (ids.size !== parsed.data.length) return false;
  const target = parsed.data.find((target) => target.id === key.modelId);
  return (
    !!target &&
    target.protocols.includes(adapter.protocol) &&
    adapter.requiredFeatures.every((feature) => target.features.includes(feature))
  );
}

async function eligible(
  db: Database,
  key: BackgroundGrantKey,
  adapter: TextAdapter,
  choice: TitleRoute | null,
  revision: number | undefined,
) {
  if (choice) {
    if (revision === undefined) return false;
    if (choice.policyRevision === titlePolicyRevision("inventory", revision)) {
      return discovered(db, key, adapter);
    }
    if (choice.policyRevision !== titlePolicyRevision("original", revision)) return false;
  }
  if (!adapter.supportsOriginalTitle?.(key.modelId)) return false;
  const binding = await readLegacyTitleBinding(db);
  if (!binding) return choice === null;
  return revision !== undefined && isDeepStrictEqual(binding, { singleton: true, ...key });
}

async function dispatchAllowed(db: Database, choice: TitleRoute | null) {
  const { active, enabled } = await readTitleRollout(db);
  return enabled && (!active || choice !== null);
}

export async function generateTitleForChoice(
  choice: TitleChoice | null,
  input: TextInput<{ title: string }>,
  db: Database,
): Promise<string | null> {
  if (choice?.kind === "skip") return null;
  try {
    if (!(await dispatchAllowed(db, choice))) return null;
    const routerId = choice?.routerId ?? "openrouter";
    const modelId = choice?.modelId ?? OPENROUTER_TITLE_MODEL;
    const router = getModelRouterDefinition(routerId);
    if (
      !router?.text ||
      router.id !== routerId ||
      !allowedRouters.includes(routerId) ||
      !router.operations.includes("generate_text")
    ) {
      return null;
    }
    const adapter = await router.text();
    const configurationRevision = await adapter.configurationRevision(db);
    if (
      choice &&
      (choice.protocol !== adapter.protocol ||
        choice.apiOperation !== adapter.apiOperation ||
        choice.adapterVersion !== adapter.adapterVersion ||
        choice.configurationRevision !== configurationRevision)
    ) {
      return null;
    }
    const key: BackgroundGrantKey = { purpose: "title", routerId, modelId, configurationRevision };
    const grants = makeBackgroundModelGrantStore(db);
    const grant = await grants.read(key);
    if (grant && grant.state !== "granted") return null;
    const checkTarget = () => eligible(db, key, adapter, choice, grant?.revision);
    if (!(await checkTarget()) || !(await router.checkReadiness(orgSecret))) return null;
    // Controls and grants can change while the client resolves.
    const canSend = async () =>
      (await checkTarget()) &&
      (await dispatchAllowed(db, choice)) &&
      isDeepStrictEqual(await grants.read(key), grant);
    const result = await adapter.generate({
      ...input,
      db,
      modelId,
      configurationRevision,
      canSend,
    });
    if (result.ok) return result.object.title;
    if (!result.retryable) return null;
  } catch {
    // A database or provider error can contain the prompt or connection settings.
  }
  throw new Error("Could not generate a task title.");
}
