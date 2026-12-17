import type { DBOSClient, WorkflowStatus } from "@dbos-inc/dbos-sdk";

import { MAIN_ENTRYPOINT_ID } from "../automations/engine/definition.ts";
import { SNAPSHOT_STEP } from "../automations/engine/step-name.ts";
import type { AutomationRunRow } from "../db/automations.ts";

export type DecisionRun = Pick<
  AutomationRunRow,
  "id" | "automationId" | "version" | "entrypointId" | "instanceId"
>;

export type DecisionCheckpoint = (run: DecisionRun) => Promise<unknown>;

interface CheckpointReader extends Pick<DBOSClient, "listWorkflowSteps"> {
  getWorkflow(
    id: string,
  ): Promise<Pick<WorkflowStatus, "workflowID" | "workflowName" | "input"> | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Check the DBOS run identity here. All graphs use the same validator during capture and verification. */
export async function readDecisionCheckpoint(
  run: DecisionRun,
  reader: CheckpointReader,
): Promise<unknown> {
  try {
    const status = await reader.getWorkflow(run.id);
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

    return snapshot.definition;
  } catch {
    throw new Error("Cannot verify the saved automation decision graph");
  }
}
