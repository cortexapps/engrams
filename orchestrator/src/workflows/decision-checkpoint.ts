import { DBOS, type ListWorkflowStepsOptions, type WorkflowStatus } from "@dbos-inc/dbos-sdk";

import { registerEngineBlocks } from "../automations/engine/blocks/index.ts";
import {
  type AutomationDefinition,
  entrypointOf,
  MAIN_ENTRYPOINT_ID,
  validateDefinition,
} from "../automations/engine/definition.ts";
import { SNAPSHOT_STEP } from "../automations/engine/step-name.ts";
import type { AutomationRunRow } from "../db/automations.ts";

export type DecisionRun = Pick<
  AutomationRunRow,
  "id" | "automationId" | "version" | "entrypointId" | "instanceId"
>;

interface CheckpointReader {
  getWorkflowStatus(
    id: string,
  ): Promise<Pick<WorkflowStatus, "workflowID" | "workflowName" | "input"> | null>;
  listWorkflowSteps(
    id: string,
    options: ListWorkflowStepsOptions,
  ): ReturnType<typeof DBOS.listWorkflowSteps>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read only the graph the interpreter replays for this run. */
export async function readDecisionCheckpoint(
  run: DecisionRun,
  reader: CheckpointReader = DBOS,
): Promise<AutomationDefinition> {
  try {
    const status = await reader.getWorkflowStatus(run.id);
    const input = status?.input?.[0];
    if (
      status?.workflowID !== run.id ||
      status.workflowName !== "AutomationRunWorkflow" ||
      !Array.isArray(status.input) ||
      !isRecord(input) ||
      input.runId !== run.id ||
      input.automationId !== run.automationId
    ) {
      throw new Error();
    }

    const steps = await reader.listWorkflowSteps(run.id, { limit: 1 });
    const step = steps?.[0];
    if (
      steps?.length !== 1 ||
      step?.functionID !== 0 ||
      step.name !== SNAPSHOT_STEP ||
      step.childWorkflowID !== null ||
      step.error !== null
    ) {
      throw new Error();
    }

    const snapshot = step.output;
    if (
      !isRecord(snapshot) ||
      snapshot.automationId !== run.automationId ||
      snapshot.version !== run.version ||
      ("entrypointId" in snapshot ? snapshot.entrypointId : MAIN_ENTRYPOINT_ID) !==
        run.entrypointId ||
      ("instanceId" in snapshot ? snapshot.instanceId : "") !== run.instanceId
    ) {
      throw new Error();
    }

    registerEngineBlocks();
    const original = snapshot.definition;
    const definition = validateDefinition(original);
    if (!entrypointOf(definition, run.entrypointId)) throw new Error();
    // The hash covers the original graph, including fields the validator omits.
    return original as AutomationDefinition;
  } catch {
    throw new Error("Cannot verify the saved automation decision graph");
  }
}
