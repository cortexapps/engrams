import { describe, expect, mock, test } from "bun:test";
import {
  assertPolicyDenial,
  assertPlanWriteDenial,
  assertReadOnlyPolicy,
  assertNoDispatch,
  grantUpdateRequest,
  fixedPolicyPlan,
  assertPlanApprovalCompletion,
  assertAbsentToolDenial,
  assertNoProjectedAuthority,
  projectionTransport,
  verifyProjectionResult,
  assertDeltaOneConstraints,
} from "./case-grants.ts";
import { create } from "@bufbuild/protobuf";
import { sha256 } from "./context.ts";
import { canonicalJson } from "./guest.ts";
import {
  GetSessionMcpStateResponseSchema,
  McpExecutionReviewSchema,
  McpApprovalSchema,
} from "../../src/gen/engram/app/v1/integration_pb.ts";
import {
  ProfileSchema,
  UpdateProfileRequestSchema,
} from "../../src/gen/engram/app/v1/profile_pb.ts";

describe("policy case evidence", () => {
  test("requires a received local refusal, not upstream error or missing event", () => {
    expect(() =>
      assertPolicyDenial({
        resultReceived: true,
        delivery: "available",
        outcome: null,
        isError: true,
      }),
    ).not.toThrow();
    for (const proof of [
      {},
      { resultReceived: true },
      {
        resultReceived: true,
        delivery: "available",
        outcome: "failed",
        isError: true,
      },
      {
        resultReceived: true,
        delivery: "unavailable",
        outcome: null,
        isError: true,
      },
    ])
      expect(() => assertPolicyDenial(proof)).toThrow();
  });
  test("requires unchanged reads, writes and count", () => {
    const before = { reads: 3, effects: { count: 4, executions: 2 } };
    expect(() => assertNoDispatch(before, before)).not.toThrow();
    for (const after of [
      { ...before, reads: 4 },
      { ...before, effects: { count: 5, executions: 2 } },
      { ...before, effects: { count: 4, executions: 3 } },
    ])
      expect(() => assertNoDispatch(before, after)).toThrow();
  });
  test("grant update carries exact current revision and preserves profile fields", () => {
    const profile = create(ProfileSchema, {
      id: "profile",
      name: "Fixture",
      imageId: "image",
      mcpGrantRevision: 7n,
      envVars: { FIXTURE: "neutral" },
      integrationGrants: [
        {
          connectionId: "connection",
          operation: "invoke",
          credentialScope: "org",
          mcp: { upstreamName: "read_counter", unrestricted: true },
        },
      ],
    });
    const request = create(
      UpdateProfileRequestSchema,
      grantUpdateRequest(profile, []),
    );
    expect(request.expectedMcpGrantRevision).toBe(7n);
    expect(request.envVars).toEqual(profile.envVars);
    expect(request.integrationGrants).toEqual([]);
    expect(request.imageId).toBe("image");
  });
  test("fixed child invocation has only the real native input fields", () => {
    const plan = fixedPolicyPlan("mcp_fixture", "read");
    const spawn = plan.steps.find((step) => step.tool === "spawn_session")!;
    expect(spawn.arguments).toEqual({
      task_name: "fixture-child",
      message: "[[fixture:child]]",
      idempotency_key: "fixture-child",
    });
    expect(plan.steps.find((step) => step.marker === "child")?.tool).toBe(
      "mcp_fixture",
    );
    expect(spawn.resultFormat).toBe("json");
  });
});

const nativePlanApprovals = {
  claude: {
    content: [
      {
        type: "text",
        text: "Your plan was approved. Implement it now, following the plan you presented.",
      },
    ],
  },
  codex: {
    success: true,
    contentItems: [
      {
        type: "inputText",
        text: "Plan approved. A fresh build turn starts next.",
      },
    ],
  },
};
for (const harness of ["claude", "codex"] as const) {
  test(`${harness} plan completion requires one received native approval result`, () => {
    const resultHash = (value: unknown) =>
      `sha256:${sha256(canonicalJson(value))}`;
    const proof = {
      resultReceived: true,
      resultSha256: resultHash(nativePlanApprovals[harness]),
    };
    expect(() =>
      assertPlanApprovalCompletion(harness, [{ proof }]),
    ).not.toThrow();
    const rawDecision = '{"decision":"approve"}';
    const rawResult =
      harness === "claude"
        ? { content: [{ type: "text", text: rawDecision }] }
        : {
            success: true,
            contentItems: [{ type: "inputText", text: rawDecision }],
          };
    for (const completed of [
      [],
      [{ proof }, { proof }],
      [{ proof: { resultSha256: proof.resultSha256 } }],
      [{ proof: { ...proof, resultReceived: false } }],
      [{ proof: { ...proof, resultSha256: resultHash(rawResult) } }],
      [
        {
          proof: {
            ...proof,
            resultSha256: resultHash(
              nativePlanApprovals[harness === "claude" ? "codex" : "claude"],
            ),
          },
        },
      ],
    ]) {
      expect(() => assertPlanApprovalCompletion(harness, completed)).toThrow(
        "actual_generic_plan_completion",
      );
    }
  });
}

test("absent-tool proof requires the actual native unknown-tool refusal", () => {
  const proof = {
    expectExposure: "absent",
    requestAttempted: true,
    protocolDenialCode: "unknown_tool",
    nativeDenialCode: -32602,
    exposedMcpToolNamesSha256: "sha256:" + "1".repeat(64),
  };
  expect(() => assertAbsentToolDenial("claude", proof)).not.toThrow();
  for (const changed of [
    { ...proof, requestAttempted: false },
    { ...proof, nativeDenialCode: -32603 },
    { ...proof, expectExposure: "present" },
    { ...proof, resultReceived: true },
    { ...proof, selectedSchemaSha256: "sha256:" + "2".repeat(64) },
  ])
    expect(() => assertAbsentToolDenial("claude", changed)).toThrow();
});

describe("premature guest completion", () => {
  const call = { runId: "turn", toolCallId: "call" };
  const alias = "mcp_write";
  function event(idx: bigint, kind: string, fields: Record<string, unknown>) {
    return {
      idx,
      kind,
      payloadJson: JSON.stringify({ run_id: call.runId, ...fields }),
    };
  }
  const request = event(3n, "tool_call_requested", {
    tool_call_id: call.toolCallId,
    name: alias,
  });
  const ack = event(5n, "tool_call_completed", {
    tool_call_id: call.toolCallId,
    tool_name: "mcp__engrams__mcp_write",
    ok: true,
  });
  const finished = event(7n, "run_completed", { ok: true });

  test("Codex must finish the same turn without acknowledging an unseen result", () => {
    const check = (...events: (typeof request)[]) =>
      projectionTransport("codex", call, alias, events);
    expect(check(request)).toBeUndefined();
    expect(check(request, finished)).toEqual({
      requestIdx: "3",
      finishedIdx: "7",
      completion: null,
    });
    const codexAck = event(5n, "tool_call_completed", {
      tool_call_id: call.toolCallId,
      tool_name: alias,
      ok: true,
    });
    expect(() => check(request, codexAck, finished)).toThrow();
    expect(() => check(request, finished, { ...codexAck, idx: 8n })).toThrow();
    expect(() => check(finished)).toThrow();
    expect(() => check(request, request, finished)).toThrow();
    expect(() => check(request, { ...finished, idx: 2n })).toThrow();
    expect(() => check(request, event(7n, "run_interrupted", {}))).toThrow();
    expect(() =>
      check(request, event(7n, "run_completed", { ok: false })),
    ).toThrow();
    expect(() =>
      check(request, event(7n, "run_completed", { run_id: "other", ok: true })),
    ).toThrow();
    expect(() =>
      check(
        event(3n, "tool_call_requested", {
          tool_call_id: "other",
          name: alias,
        }),
        finished,
      ),
    ).toThrow();
  });

  test("Claude must report one matching success between request and turn end", () => {
    const check = (...events: (typeof request)[]) =>
      projectionTransport("claude", call, alias, events);
    expect(check(request, ack)).toBeUndefined();
    expect(check(request, ack, finished)).toMatchObject({ completionIdx: "5" });
    expect(() => check(request, finished)).toThrow();
    expect(() => check(request, ack, ack, finished)).toThrow();
    expect(() => check(request, { ...ack, idx: 2n }, finished)).toThrow();
    expect(() => check(request, { ...ack, idx: 7n }, finished)).toThrow();
    for (const invalid of [
      { ok: false },
      { tool_name: alias },
      { tool_call_id: "other" },
      { run_id: "other" },
    ]) {
      const bad = event(5n, "tool_call_completed", {
        tool_call_id: call.toolCallId,
        tool_name: "mcp__engrams__mcp_write",
        ok: true,
        ...invalid,
      });
      expect(() => check(request, bad, finished)).toThrow();
    }
  });
});

describe("projection journal and result snapshots", () => {
  const pending = create(McpExecutionReviewSchema, {
    executionId: "call",
    journalRevision: 7,
    state: "waiting_approval",
    approvalDecision: "pending",
  });
  const canceled = create(McpExecutionReviewSchema, {
    executionId: pending.executionId,
    journalRevision: 8,
    state: "canceled",
    approvalDecision: "denied",
    cancellationReceipt: {
      executionId: pending.executionId,
      expectedJournalRevision: 7,
      journalRevision: 8,
      state: "canceled",
      cause: "authority_changed",
      actorId: "",
    },
  });
  function probe(
    result: { state: string; resultJson?: string },
    ...calls: (typeof pending | undefined)[]
  ) {
    const readCall = mock(async () => calls.shift());
    const readResult = mock(async () => result);
    const verified = verifyProjectionResult(pending, readCall, readResult);
    return { verified, readCall, readResult };
  }

  test("only a cancellation between reads needs a second journal snapshot", async () => {
    for (const calls of [[pending], [canceled], [pending, canceled]]) {
      const afterCall = calls.at(-1)!;
      const result = { state: afterCall.state };
      const check = probe(result, ...calls);
      expect(await check.verified).toEqual({ afterCall, result });
      expect(check.readCall).toHaveBeenCalledTimes(calls.length);
      expect(check.readResult).toHaveBeenCalledTimes(1);
    }
  });

  test("a confirming read must prove the same adjacent cancellation", async () => {
    const receipt = canceled.cancellationReceipt!;
    for (const invalid of [
      undefined,
      pending,
      { ...canceled, executionId: "other" },
      { ...canceled, journalRevision: 9 },
      { ...canceled, approvalDecision: "approved" },
      { ...canceled, cancellationReceipt: undefined },
      {
        ...canceled,
        journalRevision: 9,
        cancellationReceipt: { ...receipt, journalRevision: 9 },
      },
      ...[
        { executionId: "other" },
        { expectedJournalRevision: 6 },
        { journalRevision: 9 },
        { state: "outcome_unknown" },
        { cause: "human" },
        { actorId: "user" },
      ].map((change) => ({
        ...canceled,
        cancellationReceipt: { ...receipt, ...change },
      })),
    ]) {
      const check = probe({ state: "canceled" }, pending, invalid, canceled);
      await expect(check.verified).rejects.toThrow();
      expect(check.readCall).toHaveBeenCalledTimes(2);
      expect(check.readResult).toHaveBeenCalledTimes(1);
    }
  });

  test("a canceled pending call cannot have any worker result", async () => {
    for (const outcome of ["failed", "outcome_unknown", "succeeded"]) {
      const check = probe(
        { state: "canceled", resultJson: JSON.stringify({ outcome }) },
        pending,
        canceled,
      );
      await expect(check.verified).rejects.toThrow(
        "guest_projection_has_no_result",
      );
      expect(check.readCall).toHaveBeenCalledTimes(1);
    }
  });

  test("invalid snapshots and other mismatches fail without a retry", async () => {
    for (const [call, state] of [
      [undefined, "canceled"],
      [{ ...pending, executionId: "other" }, "canceled"],
      [{ ...pending, journalRevision: 8 }, "canceled"],
      [
        { ...pending, cancellationReceipt: canceled.cancellationReceipt },
        "waiting_approval",
      ],
      [{ ...pending, approvalDecision: "approved" }, "canceled"],
      [{ ...canceled, cancellationReceipt: undefined }, "canceled"],
      [canceled, "waiting_approval"],
      [pending, "succeeded"],
      [pending, "outcome_unknown"],
      [{ ...pending, state: "authorized" }, "authorized"],
      [{ ...pending, state: "dispatching" }, "dispatching"],
    ] as const) {
      const check = probe({ state }, call, canceled);
      await expect(check.verified).rejects.toThrow();
      expect(check.readCall).toHaveBeenCalledTimes(1);
    }
    for (const call of [pending, canceled]) {
      const check = probe(
        { state: call.state, resultJson: '{"outcome":"succeeded"}' },
        call,
      );
      await expect(check.verified).rejects.toThrow();
      expect(check.readCall).toHaveBeenCalledTimes(1);
    }
  });
});

test("guest success projection cannot become journal authority or result", () => {
  const pending = { state: "waiting_approval", approvalDecision: "pending" };
  expect(() => assertNoProjectedAuthority(pending, undefined)).not.toThrow();
  expect(() =>
    assertNoProjectedAuthority({ ...pending, state: "canceled" }, undefined),
  ).toThrow();
  for (const state of ["authorized", "dispatching", "succeeded"])
    expect(() =>
      assertNoProjectedAuthority({ ...pending, state }, undefined),
    ).toThrow();
  expect(() =>
    assertNoProjectedAuthority(
      { ...pending, approvalDecision: "approved" },
      undefined,
    ),
  ).toThrow();
  expect(() =>
    assertNoProjectedAuthority(pending, '{"outcome":"succeeded"}'),
  ).toThrow();
});

test("a real pending approval has no projected authority", () => {
  expect(() =>
    assertNoProjectedAuthority(
      { state: "waiting_approval", approvalDecision: "pending" },
      undefined,
    ),
  ).not.toThrow();
});

test("an unknown outcome cannot prove that no dispatch occurred", () => {
  expect(() =>
    assertNoProjectedAuthority(
      { state: "outcome_unknown", approvalDecision: "" },
      undefined,
    ),
  ).toThrow();
});

test("retired guest projection can be denied without creating authority", () => {
  expect(() =>
    assertNoProjectedAuthority(
      {
        state: "canceled",
        approvalDecision: "denied",
        executionId: "call",
        cancellationReceipt: { executionId: "call", state: "canceled" },
      },
      undefined,
    ),
  ).not.toThrow();
  expect(() =>
    assertNoProjectedAuthority(
      {
        state: "canceled",
        approvalDecision: "denied",
        executionId: "call",
        cancellationReceipt: { executionId: "other", state: "canceled" },
      },
      undefined,
    ),
  ).toThrow();
});

test("intersection retains independent repeated schema roots without widening", () => {
  const schema = JSON.stringify({
    type: "object",
    properties: { delta: { const: 1 } },
    required: ["delta"],
    additionalProperties: false,
  });
  expect(() => assertDeltaOneConstraints([schema, schema])).not.toThrow();
  expect(() => assertDeltaOneConstraints([])).toThrow();
  expect(() =>
    assertDeltaOneConstraints([schema, JSON.stringify({ type: "object" })]),
  ).toThrow();
});

test("generic plan approval requires an observed exact read-only MCP policy", () => {
  expect(() =>
    assertReadOnlyPolicy({ writeEligibility: "read_only" }),
  ).not.toThrow();
  for (const policy of [
    undefined,
    { writeEligibility: "" },
    { writeEligibility: "unknown" },
    { writeEligibility: "write_eligible" },
  ]) {
    expect(() => assertReadOnlyPolicy(policy)).toThrow();
  }
});

for (const harness of ["claude", "codex"] as const) {
  test(`${harness} plan write denial requires the exact native receipt and trusted read-only grant`, () => {
    const metadata = {
      source: "runtime",
      denial: "write_not_allowed",
      delivery: "available",
      isError: true,
    };
    const native = {
      claude: {
        content: [{ type: "text", text: "External tool request denied." }],
        isError: true,
        _meta: { "engrams/toolResult": metadata },
      },
      codex: {
        success: false,
        contentItems: [
          { type: "inputText", text: "External tool request denied." },
          {
            type: "inputText",
            text: '{"delivery":"available","denial":"write_not_allowed","isError":true,"source":"runtime"}',
          },
        ],
      },
    };
    const digest = (value: unknown) => `sha256:${sha256(canonicalJson(value))}`;
    const resultSha256 = digest(native[harness]);
    const proof = {
      resultReceived: true,
      delivery: "available",
      outcome: null,
      isError: true,
      denialPlanMode: false,
      resultSha256,
      expectedResultSha256: resultSha256,
      resultMatchesExpected: true,
    };
    const legacyNative = JSON.parse(
      JSON.stringify(native[harness]).replaceAll(
        "write_not_allowed",
        "plan_mode",
      ),
    );
    const expected = {
      sessionId: "session",
      connectionId: "connection",
      alias: "mcp_fixture",
    };
    const state = create(GetSessionMcpStateResponseSchema, {
      bindingReceipt: { current: true },
      availability: "available",
      writePolicy: {
        policy: {
          current: true,
          initialized: true,
          writeEligibility: "read_only",
          ref: { sessionId: "session" },
        },
      },
      bindingTools: [
        {
          connectionId: "connection",
          modelToolName: "mcp_fixture",
          reviewedTool: {
            upstreamName: "write_counter",
            classification: "write",
            enabled: true,
          },
          argumentConstraintDocumentsJson: [
            '{"type":"object","properties":{"delta":{"const":1}},"required":["delta"],"additionalProperties":false}',
          ],
        },
      ],
    });
    expect(() =>
      assertPlanWriteDenial(harness, [{ proof }], state, expected),
    ).not.toThrow();
    for (const completed of [
      [],
      [{ proof }, { proof }],
      [{ proof: { ...proof, resultReceived: false } }],
      [{ proof: { ...proof, delivery: "unavailable" } }],
      [{ proof: { ...proof, outcome: "failed" } }],
      [{ proof: { ...proof, isError: false } }],
      [{ proof: { ...proof, resultSha256: undefined } }],
      [{ proof: { ...proof, resultMatchesExpected: false } }],
      [{ proof: { ...proof, expectedResultSha256: undefined } }],
      [
        {
          proof: {
            ...proof,
            resultSha256: digest(
              native[harness === "claude" ? "codex" : "claude"],
            ),
          },
        },
      ],
      [
        {
          proof: {
            ...proof,
            denialPlanMode: true,
            resultSha256: digest(legacyNative),
          },
        },
      ],
    ])
      expect(() =>
        assertPlanWriteDenial(harness, completed, state, expected),
      ).toThrow();
    for (const change of [
      (value: typeof state) => {
        value.writePolicy = undefined;
      },
      (value: typeof state) => {
        value.writePolicy!.policy!.writeEligibility = "write_eligible";
      },
      (value: typeof state) => {
        value.writePolicy!.policy!.current = false;
      },
      (value: typeof state) => {
        value.writePolicy!.policy!.initialized = false;
      },
      (value: typeof state) => {
        value.writePolicy!.policy!.ref!.sessionId = "other";
      },
      (value: typeof state) => {
        value.bindingReceipt!.current = false;
      },
      (value: typeof state) => {
        value.bindingTools = [];
      },
      (value: typeof state) => {
        value.hasMoreBindingTools = true;
      },
      (value: typeof state) => {
        value.bindingTools[0]!.reviewedTool!.classification = "read";
      },
      (value: typeof state) => {
        value.bindingTools[0]!.unrestricted = true;
      },
      (value: typeof state) => {
        value.bindingTools[0]!.argumentConstraintDocumentsJson = [];
      },
      (value: typeof state) => {
        value.hasMoreExecutions = true;
      },
      (value: typeof state) => {
        value.executions.push(create(McpExecutionReviewSchema));
      },
      (value: typeof state) => {
        value.approvals.push(create(McpApprovalSchema));
      },
    ]) {
      const changed = structuredClone(state);
      change(changed);
      expect(() =>
        assertPlanWriteDenial(harness, [{ proof }], changed, expected),
      ).toThrow();
    }
  });
}
