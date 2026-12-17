import { z } from "zod";

import { canonicalHash } from "../integrations/grants.ts";
import { backgroundIdentifier } from "../model-routers/background.ts";
import { SLACK_BRAIN_BUILTIN_KEY } from "./builtins/slack-brain.ts";
import { DEFAULT_DECISION_MODEL } from "./engine/blocks/decide.ts";
import { isValueRef, overrideTargets, type AutomationDefinition } from "./engine/definition.ts";
import { isSafePath } from "./paths.ts";

const identity = z.object({
  automationId: backgroundIdentifier,
  version: z.int32().positive(),
  builtinKey: backgroundIdentifier.nullable(),
  configurationRevision: backgroundIdentifier,
});

export type LegacyDecisionSource = z.infer<typeof identity> & {
  definition: AutomationDefinition;
};

type Selection =
  | { selectionKind: "omitted" | "literal"; modelId: string }
  | { selectionKind: "template" | "reference"; modelId: null };

export type LegacyDecision = Selection &
  Omit<z.infer<typeof identity>, "builtinKey"> & {
    blockId: string;
    purpose: "slack_routing" | "decision";
    routerId: "openrouter";
    definitionHash: string;
  };

function reference(value: unknown): Selection {
  if (!isValueRef(value) || !isSafePath(value.$ref)) {
    throw new Error("Invalid decision reference");
  }
  return { selectionKind: "reference", modelId: null };
}

function selection(config: Record<string, unknown>): Selection {
  if (Object.hasOwn(config, "$ref") && Object.keys(config).length === 1) return reference(config);
  if (!Object.hasOwn(config, "model")) {
    return { selectionKind: "omitted", modelId: DEFAULT_DECISION_MODEL };
  }
  const model = config.model;
  if (typeof model !== "string") return reference(model);
  if (model.includes("${{")) return { selectionKind: "template", modelId: null };
  return { selectionKind: "literal", modelId: backgroundIdentifier.parse(model) };
}

/** Identify selections in a stored effective definition or run checkpoint. */
export function legacyDecisions(source: LegacyDecisionSource): LegacyDecision[] {
  const { builtinKey, ...scope } = identity.parse(source);
  const definitionHash = canonicalHash(source.definition);
  const seen = new Set<string>();
  const decisions: LegacyDecision[] = [];
  for (const block of overrideTargets(source.definition)) {
    const blockId = backgroundIdentifier.parse(block.id);
    if (seen.has(blockId)) throw new Error("Duplicate block ID");
    seen.add(blockId);
    if (block.type !== "decide") continue;
    decisions.push({
      ...scope,
      blockId,
      purpose:
        builtinKey === SLACK_BRAIN_BUILTIN_KEY && blockId === "route"
          ? "slack_routing"
          : "decision",
      routerId: "openrouter",
      definitionHash,
      ...selection(block.config),
    });
  }
  return decisions;
}
