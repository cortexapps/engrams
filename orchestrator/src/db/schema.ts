/**
 * Orchestrator database schema — ADR 0051 §3/§10.
 *
 * Tables:
 *   - task / task_session: task model (Task 15).
 *   - user / session / account / verification: better-auth core tables (Task 16).
 *     The `user` table carries admin-plugin fields (role, banned, banReason,
 *     banExpires) and the `session` table carries `impersonatedBy` from the
 *     admin plugin.
 *
 * Schema generated via:
 *   bunx --bun @better-auth/cli@latest generate \
 *     --config src/auth/better-auth.ts --output /tmp/better-auth-schema.ts --yes
 * then merged manually below (relations included for completeness; drizzle
 * does not require them for queries but they document the FK graph).
 */

import { relations, sql } from "drizzle-orm";
import type { FederatedSpec } from "../integrations/federated-exchange.ts";
import type {
  GapFindingKind,
  GapFindingSeverity,
  GapProposedDiff,
  SpecTicketSyncState,
  SpecTranscriptChip,
  TraceabilityMatrix,
} from "@engrams/spec-document";
import {
  pgTable,
  text,
  bigserial,
  integer,
  jsonb,
  timestamp,
  boolean,
  primaryKey,
  foreignKey,
  index,
  uniqueIndex,
  customType,
  bigint,
  uuid,
  check,
} from "drizzle-orm/pg-core";

/** Raw binary column (Postgres `bytea`). node-postgres maps `bytea` ⇄ Buffer. */
const bytea = customType<{ data: Buffer }>({
  dataType() {
    return "bytea";
  },
});

// ---------------------------------------------------------------------------
// Task model (Task 15)
// ---------------------------------------------------------------------------

/** ADR 0113: immutable, non-secret inputs used to launch descendants. */
export interface TaskLaunchPolicy {
  version: 1;
  profileId: string;
  imageUri: string;
  harness: string;
  modelRouter?: string;
  model?: string;
  effort?: string;
  includeUserTokens: boolean;
  envVars: Record<string, string>;
  skills: string[];
  capabilities: string[];
  integrationPolicyJson: string;
  integrationGrants: ProfileIntegrationGrant[];
  integrationConnections: IntegrationConnectionSnapshot[];
  mcpBindingEnvelope?: import("../mcp/binding-store.ts").McpBindingEnvelope;
  network: ProfileNetwork;
  secrets: ProfileSecret[];
  repos: ProfileRepo[];
  apps: ProfileApp[];
}

/**
 * ADR 0118: one service a session hosts. `name` is the app half of its public
 * hostname; `port` is where it listens inside the guest.
 *
 * There is deliberately no per-app "which env var carries my address" field.
 * Roughly half the addresses a service needs are a PEER's, not its own — a CORS
 * allowlist and a post-login redirect target both live on the API and want the
 * frontend's address — so the platform injects `<NAME>_INGRESS_HOST` and
 * `<NAME>_INGRESS_URL` for EVERY app instead, and `profile.envVars` remaps them
 * with `${…}` interpolation. See src/apps/env.ts.
 */
export interface ProfileApp {
  name: string;
  port: number;
}

export const task = pgTable(
  "task",
  {
    id: text("id").primaryKey(), // nanoid/uuid
    type: text("type").notNull(), // 'chat' (UI) | 'slack_thread' (ADR 0060 trigger)
    // Session titles. The effective display title is DERIVED (buildTask):
    //   custom_title ?? liveSuggested(session) ?? suggested_title ?? title
    // `title` is the truncated-prompt DEFAULT set at create; `suggested_title`
    // snapshots the coordinator's live harness suggestion so it survives session
    // GC; `custom_title` is the user's STICKY rename (harness suggestions never
    // override it) — null once reset.
    title: text("title"),
    suggestedTitle: text("suggested_title"),
    customTitle: text("custom_title"),
    status: text("status").notNull().default("open"), // open|working|awaiting_review|done|failed|cancelled
    createdByUserId: text("created_by_user_id"), // better-auth user id; null = automation (future)
    source: jsonb("source"), // type-specific trigger ref
    workflowRunId: text("workflow_run_id"), // DBOS run — null for chat (ADR §4)
    // ADR 0063 B2 and ADR 0117 echo: the effective harness/router/model/effort
    // run with, resolved at create time (override ?? profile ?? catalog default)
    // and persisted so reads can show it. Null on rows that pre-date the columns.
    harness: text("harness"),
    modelRouter: text("model_router"),
    model: text("model"),
    effort: text("effort"),
    // ADR 0113: a root has null parent/name fields and root_task_id = id. Child
    // names are immutable and root-relative. IDs are logical self-references;
    // root deletion is an explicit recursive operation so every control-plane
    // session is terminated before the rows cascade.
    parentTaskId: text("parent_task_id"),
    rootTaskId: text("root_task_id"),
    localTaskName: text("local_task_name"),
    canonicalTaskName: text("canonical_task_name"),
    spawningSessionId: text("spawning_session_id"),
    launchPolicy: jsonb("launch_policy").$type<TaskLaunchPolicy>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // The profile picker's channel histogram: last-N Slack tasks per (team,
    // channel), newest first.
    index("task_slack_channel_created_idx")
      .on(sql`(source->>'team')`, sql`(source->>'channel')`, t.createdAt.desc())
      .where(sql`source->>'provider' = 'slack'`),
    index("task_parent_idx").on(t.parentTaskId),
    index("task_root_idx").on(t.rootTaskId),
    uniqueIndex("task_root_canonical_name_unique")
      .on(t.rootTaskId, t.canonicalTaskName)
      .where(sql`canonical_task_name IS NOT NULL`),
  ],
);

export const taskSession = pgTable(
  "task_session",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => task.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(), // control-plane session id
    role: text("role"), // nullable until multi-session types exist
    // ADR 0053: which profile started this session. Real intra-DB FK (§2).
    // Nullable for pre-feature / out-of-band sessions. Profiles are only ever
    // soft-deleted, so the target always exists; ON DELETE is moot.
    profileId: text("profile_id").references(() => profile.id),
    // The session's EFFECTIVE granted capabilities at create time (profile caps,
    // or a capabilityOverride/extraCapabilities set — e.g. a review worker's
    // clamped `engram:pr_review` + repo-scoped read). The tool-exec gate reads
    // these so an override is honored; NULL means a legacy row → fall back to
    // the profile's capabilities.
    capabilities: jsonb("capabilities").$type<string[]>(),
    // ADR 0109: immutable connection/operation/resource authority used to
    // authorize host-side credential refresh. This keeps the identity tied to
    // the operation after the profile changes. Null means a pre-ADR row.
    integrationGrants: jsonb("integration_grants").$type<ProfileIntegrationGrant[]>(),
    // Immutable configured identities used by the grants above. Credential
    // refresh reads this snapshot, not the mutable connection table.
    integrationConnections:
      jsonb("integration_connections").$type<IntegrationConnectionSnapshot[]>(),
    // Immutable user or automation principal that received this authorization
    // snapshot. This makes broker audit records attributable without consulting
    // mutable workflow state.
    integrationPrincipalId: text("integration_principal_id"),
    // Candidate metadata only. The host must separately acknowledge deny enforcement.
    mcpBindingEnvelope:
      jsonb("mcp_binding_envelope").$type<import("../mcp/binding-store.ts").McpBindingEnvelope>(),
    mcpManagedLifecycle:
      jsonb("mcp_managed_lifecycle").$type<
        import("../mcp/managed-lifecycle.ts").ManagedLifecycle
      >(),
    // ADR 0109: content-hash of the compiled authorization snapshot
    // (profileId + grants + connections). The broker emits it as the
    // `engrams_profile_snapshot` OIDC claim, so Google-side audit logs join
    // back to THIS row. Null means a pre-hash row.
    integrationSnapshotHash: text("integration_snapshot_hash"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.sessionId] }),
    index("task_session_session_idx").on(t.sessionId), // the authz join (ADR §6) hits this
  ],
);

// ---------------------------------------------------------------------------
// Generic tool protocol pending-call ledger (ADR 0089 P1)
// ---------------------------------------------------------------------------

/** Durable lifecycle bookkeeping for generic tool calls. The coordinator event
 *  log remains the wire source of truth; this orchestrator-owned projection
 *  supports external-completion policy and stale session-call watchdogs. */
export const pendingToolCall = pgTable(
  "pending_tool_calls",
  {
    sessionId: text("session_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    toolName: text("tool_name").notNull(),
    handling: text("handling").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("pending_tool_calls_session_tool_call_unique").on(t.sessionId, t.toolCallId),
    index("pending_tool_calls_session_idx").on(t.sessionId),
    // ADR 0107 (PR #927 review): the task list derives `awaiting_review` from
    // "session-handled and unsubmitted" on every load, and this table is
    // append-only (rows are marked, never deleted). Without a matching index
    // that predicate seq-scans every tool call ever made, on a polled hot
    // path. PARTIAL, so it stays the size of the currently-parked set rather
    // than the history.
    index("pending_tool_calls_awaiting_idx")
      .on(t.sessionId)
      .where(sql`${t.handling} = 'session' AND ${t.submittedAt} IS NULL`),
  ],
);

// ---------------------------------------------------------------------------
// Recursive session coordination (ADR 0113)
// ---------------------------------------------------------------------------

export const coordinationOperation = pgTable(
  "coordination_operation",
  {
    callerSessionId: text("caller_session_id").notNull(),
    operation: text("operation").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    status: text("status").notNull().default("reserved"),
    reservedTaskId: text("reserved_task_id"),
    reservedSessionId: text("reserved_session_id"),
    promptId: text("prompt_id"),
    result: jsonb("result").$type<Record<string, unknown>>(),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.callerSessionId, t.operation, t.idempotencyKey] }),
    index("coordination_operation_reserved_session_idx").on(t.reservedSessionId),
  ],
);

// ---------------------------------------------------------------------------
// Collaborative spec documents (ADR 0114)
// ---------------------------------------------------------------------------

export interface SpecTemplateLayer {
  key: string;
  title: string;
  description?: string;
}

export interface SpecTemplateSection {
  key: string;
  title: string;
  layerKey: string;
  guidance: string;
  doneCriteria: string[];
  required: boolean;
  allowNa: boolean;
}

export const specTemplate = pgTable(
  "spec_template",
  {
    id: uuid("id").primaryKey(),
    orgId: text("org_id"), // null = built-in template
    name: text("name").notNull(),
    description: text("description"),
    layers: jsonb("layers").$type<SpecTemplateLayer[]>().notNull(),
    sections: jsonb("sections").$type<SpecTemplateSection[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("spec_template_org_idx").on(t.orgId)],
);

export const spec = pgTable(
  "spec",
  {
    id: uuid("id").primaryKey(),
    orgId: text("org_id").notNull(),
    ownerUserId: text("owner_user_id").references(() => user.id, { onDelete: "set null" }),
    sessionId: uuid("session_id"), // logical reference to the coordinator session
    templateId: uuid("template_id")
      .notNull()
      .references(() => specTemplate.id),
    title: text("title").notNull(),
    phase: text("phase").notNull(), // 'ideation' | 'drafting' | 'published'
    currentDocSeq: bigint("current_doc_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    currentSemanticDocSeq: bigint("current_semantic_doc_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    publishedCheckpointId: uuid("published_checkpoint_id"),
    publishedBy: text("published_by").references(() => user.id, { onDelete: "set null" }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("spec_org_updated_idx").on(t.orgId, t.updatedAt),
    index("spec_owner_idx").on(t.ownerUserId),
    index("spec_session_idx").on(t.sessionId),
  ],
);

export type SpecDraftingSeedState = "pending" | "delivered";

/** Durable outbox for the first turn after ideation becomes drafting. */
export const specDraftingSeed = pgTable(
  "spec_drafting_seed",
  {
    specId: uuid("spec_id")
      .primaryKey()
      .references(() => spec.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull(),
    /** Stable across retries; the coordinator deduplicates SendPrompt on it. */
    promptId: text("prompt_id").notNull().unique(),
    text: text("text").notNull(),
    state: text("state").$type<SpecDraftingSeedState>().notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
    lastError: text("last_error"),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    index("spec_drafting_seed_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.state} = 'pending'`),
  ],
);

/** One clean human turn in the shared spec conversation. The author name is a
 * snapshot, so account changes do not rewrite conversation history. */
export const specChatMessage = pgTable(
  "spec_chat_message",
  {
    promptId: text("prompt_id").primaryKey(),
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    authorUserId: text("author_user_id").references(() => user.id, { onDelete: "set null" }),
    authorName: text("author_name").notNull(),
    text: text("text").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("spec_chat_message_spec_created_idx").on(t.specId, t.createdAt)],
);

export const specUpdateLog = pgTable(
  "spec_update_log",
  {
    seq: bigint("seq", { mode: "bigint" }).notNull(),
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    update: bytea("update").notNull(),
    semanticDocSeq: bigint("semantic_doc_seq", { mode: "bigint" }).notNull(),
    clientId: text("client_id"),
    /** Section ids this update changed — the section-scoped write fence reads
     *  these to reject only mutations whose TARGET section moved. */
    changedSectionIds: text("changed_section_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.specId, t.seq] })],
);

export const specSnapshot = pgTable("spec_snapshot", {
  specId: uuid("spec_id")
    .primaryKey()
    .references(() => spec.id, { onDelete: "cascade" }),
  state: bytea("state").notNull(),
  stateVector: bytea("state_vector").notNull(),
  coveredSeq: bigint("covered_seq", { mode: "bigint" }).notNull(),
  coveredSemanticDocSeq: bigint("covered_semantic_doc_seq", { mode: "bigint" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const specCheckpoint = pgTable(
  "spec_checkpoint",
  {
    id: uuid("id").primaryKey(),
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    state: bytea("state").notNull(),
    stateVector: bytea("state_vector").notNull(),
    renderedMarkdown: text("rendered_markdown").notNull(),
    docSeq: bigint("doc_seq", { mode: "bigint" }).notNull(),
    label: text("label").notNull(),
    authorUserId: text("author_user_id").references(() => user.id, { onDelete: "set null" }),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("spec_checkpoint_spec_created_idx").on(t.specId, t.createdAt)],
);

export const specSectionState = pgTable(
  "spec_section_state",
  {
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    sectionId: text("section_id").notNull(),
    state: text("state").notNull(),
    naReason: text("na_reason"),
    settledBy: text("settled_by").references(() => user.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.specId, t.sectionId] })],
);

export const specTranscriptAction = pgTable(
  "spec_transcript_action",
  {
    id: text("id").primaryKey(),
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    sectionId: text("section_id").notNull(),
    requestFingerprint: text("request_fingerprint").notNull(),
    chip: jsonb("chip").$type<SpecTranscriptChip>().notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    index("spec_transcript_action_pending_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.deliveredAt} IS NULL`),
  ],
);

export const specOpenQuestion = pgTable(
  "spec_open_question",
  {
    id: uuid("id").primaryKey(),
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    sectionId: text("section_id").notNull(),
    text: text("text").notNull(),
    openedBy: text("opened_by").references(() => user.id, { onDelete: "set null" }),
    requestFingerprint: text("request_fingerprint").notNull(),
    state: text("state").notNull(),
    resolutionNote: text("resolution_note"),
    resolvedBy: text("resolved_by").references(() => user.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("spec_open_question_spec_section_idx").on(t.specId, t.sectionId)],
);

export const specParticipant = pgTable(
  "spec_participant",
  {
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    connectionEpoch: bigint("connection_epoch", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.specId, t.clientId] }),
    index("spec_participant_live_idx").on(t.specId, t.leaseExpiresAt),
  ],
);

export const specProjection = pgTable(
  "spec_projection",
  {
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    rev: bigint("rev", { mode: "bigint" }).notNull(),
    sessionId: uuid("session_id").notNull(),
    docSeq: bigint("doc_seq", { mode: "bigint" }).notNull(),
    semanticDocSeq: bigint("semantic_doc_seq", { mode: "bigint" }).notNull(),
    sha256: text("sha256").notNull(),
    rendered: bytea("rendered").notNull(),
    documentState: bytea("document_state").notNull(),
    digest: bytea("digest").notNull(),
    digestSha256: text("digest_sha256").notNull(),
    stagingPath: text("staging_path").notNull(),
    state: text("state").notNull(),
    requestedSource: text("requested_source").notNull(),
    discardNotice: boolean("discard_notice").notNull().default(false),
    pushedAt: timestamp("pushed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.specId, t.rev] }),
    index("spec_projection_session_state_idx").on(t.sessionId, t.state, t.rev),
  ],
);

/**
 * One gap-check pass over a spec (ADR 0114 D6, R33).
 *
 * `semanticDocSeq` is the revision the pass covered. A run is stale, and the
 * publish gate must ask for a fresh one, when the spec has moved past it.
 */
export const specGapCheckRun = pgTable(
  "spec_gap_check_run",
  {
    id: uuid("id").primaryKey(),
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id"),
    requestFingerprint: text("request_fingerprint").notNull(),
    semanticDocSeq: bigint("semantic_doc_seq", { mode: "bigint" }).notNull(),
    /** Set when a fatal finding stopped the pass outside-in (R32). */
    stoppedAtLayerKey: text("stopped_at_layer_key"),
    suppressedCount: integer("suppressed_count").notNull().default(0),
    matrix: jsonb("matrix").$type<TraceabilityMatrix>().notNull(),
    startedBy: text("started_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("spec_gap_check_run_fingerprint_idx").on(t.specId, t.requestFingerprint),
    index("spec_gap_check_run_spec_created_idx").on(t.specId, t.createdAt),
  ],
);

/**
 * One finding of a gap-check run, with the disposition a person gave it.
 * A finding never edits the document by itself (R28): it becomes an open
 * question at its anchor, or a proposed diff that somebody accepts.
 */
export const specGapCheckFinding = pgTable(
  "spec_gap_check_finding",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => specGapCheckRun.id, { onDelete: "cascade" }),
    findingId: text("finding_id").notNull(),
    /** Reported order, outermost layer first. */
    ordinal: integer("ordinal").notNull(),
    kind: text("kind").$type<GapFindingKind>().notNull(),
    severity: text("severity").$type<GapFindingSeverity>().notNull(),
    layerKey: text("layer_key").notNull(),
    sectionId: text("section_id").notNull(),
    sectionTitle: text("section_title").notNull(),
    requirementId: text("requirement_id"),
    summary: text("summary").notNull(),
    detail: text("detail").notNull(),
    proposedDiff: jsonb("proposed_diff").$type<GapProposedDiff>(),
    disposition: text("disposition").$type<GapFindingDisposition>().notNull().default("pending"),
    openQuestionId: uuid("open_question_id"),
    disposedBy: text("disposed_by").references(() => user.id, { onDelete: "set null" }),
    disposedAt: timestamp("disposed_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.runId, t.findingId] })],
);

/** What a person did with a finding. `pending` means nobody has acted yet. */
export type GapFindingDisposition = "pending" | "question_opened" | "diff_accepted" | "dismissed";

/**
 * The publish lifecycle of one spec (ADR 0114 D10, R36).
 *
 * The states run forward only:
 *
 *   requested → pinned → artifact_published → complete
 *              ↘ blocked
 *
 * `requested` records the intent, and a scanner drives every later step
 * (ADR 0034). The checkpoint id and the artifact id are minted with the
 * request, so a replayed step reuses them and the publish stays exactly-once.
 *
 * `blocked` is the one edge that does not go forward: the pin re-checks the
 * gate against the revision it is about to pin, and a document that moved out
 * of the gate lands here with the reason in `last_error`. Nothing was pinned,
 * so the owner settles the section and publishes again. It is terminal until
 * they do, because a publish must be a deliberate act on the pinned content.
 */
export type SpecPublishState =
  | "requested"
  | "pinned"
  | "artifact_published"
  | "complete"
  | "blocked";

/**
 * One publish per spec. The primary key is the spec id because v1 has no
 * unpublish and no revise (R38): rework is a new spec.
 */
export const specPublish = pgTable(
  "spec_publish",
  {
    specId: uuid("spec_id")
      .primaryKey()
      .references(() => spec.id, { onDelete: "cascade" }),
    /** The drafting session, which carries the artifact bytes and the hand-off. */
    sessionId: uuid("session_id").notNull(),
    /** Minted with the request, so the pin inserts one checkpoint under replay. */
    checkpointId: uuid("checkpoint_id").notNull(),
    /** Minted with the request, so the artifact leg creates one artifact. */
    artifactId: text("artifact_id").notNull(),
    artifactVersion: integer("artifact_version"),
    state: text("state").$type<SpecPublishState>().notNull(),
    /** The approver identity, stamped from day one (R37, ADR 0114 D12). */
    requestedBy: text("requested_by").references(() => user.id, { onDelete: "set null" }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    /** What the person acknowledged carrying into the tickets (R35). */
    acknowledgedQuestionCount: integer("acknowledged_question_count").notNull().default(0),
    acknowledgedQuestionIds: jsonb("acknowledged_question_ids").$type<string[]>().notNull(),
    gapCheckRunId: uuid("gap_check_run_id"),
    attempts: integer("attempts").notNull().default(0),
    /** The scanner's claim and its backoff in one column. */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
    lastError: text("last_error"),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    index("spec_publish_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.state} <> 'complete'`),
  ],
);

/**
 * One proposed ticket (ADR 0114 D6, R39-R40).
 *
 * The agent proposes the first tree from the *pinned* spec, and after that a
 * person shapes it by hand: retitle, edit, split, merge, reorder, re-parent,
 * add, delete. The tree is therefore ordinary mutable rows, not a projection
 * of the agent's last proposal.
 *
 * `section_id` is the §backlink. Every draft carries one, and it always names
 * a section of the pinned checkpoint, so a backlink stays resolvable for the
 * life of the spec. The open questions a draft carries are derived from that
 * same id (R29) rather than stored, so a re-parent or a merge can never leave
 * a question attached to a ticket that no longer covers its section.
 */
export const specTicketDraft = pgTable(
  "spec_ticket_draft",
  {
    id: uuid("id").primaryKey(),
    specId: uuid("spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    /** Null for a root ticket. A delete takes the whole subtree with it. */
    parentId: uuid("parent_id"),
    /** Dense order among siblings, from 0. The service rewrites it on a move. */
    ordinal: integer("ordinal").notNull(),
    title: text("title").notNull(),
    /** Markdown. It opens with the link back to the pinned section. */
    description: text("description").notNull(),
    /** The §backlink: a section of the pinned checkpoint. */
    sectionId: text("section_id").notNull(),
    /** Ids of sibling drafts this one waits for. */
    dependsOn: jsonb("depends_on").$type<string[]>().notNull().default([]),
    syncState: text("sync_state").$type<SpecTicketSyncState>().notNull().default("draft"),
    linearId: text("linear_id"),
    syncError: text("sync_error"),
  },
  (t) => [
    index("spec_ticket_draft_tree_idx").on(t.specId, t.parentId, t.ordinal),
    foreignKey({
      columns: [t.parentId],
      foreignColumns: [t.id],
      name: "spec_ticket_draft_parent_id_fk",
    }).onDelete("cascade"),
  ],
);

/** The status of one reserved sync operation. */
export type SpecTicketSyncOperationStatus = "reserved" | "complete" | "failed";

/**
 * The Linear sync idempotency ledger (ADR 0114 D6, N4).
 *
 * The shape is `coordination_operation` from ADR 0113: a primary key of
 * (caller, operation, idempotency key), a canonical hash of the request, the
 * ids the operation reserved before it ran, a status, and the result. The
 * caller here is the spec, because a batch belongs to a spec and not to a
 * session — the person who starts a sync may close the tab, and the batch must
 * still finish.
 *
 * `reserved_external_id` is what makes a retry safe. A Linear issue id is
 * chosen by us before the create, so a driver that dies between the create and
 * the ledger write can look the issue up by that id and adopt it, instead of
 * creating a second one.
 */
export const specTicketSyncOperation = pgTable(
  "spec_ticket_sync_operation",
  {
    callerSpecId: uuid("caller_spec_id")
      .notNull()
      .references(() => spec.id, { onDelete: "cascade" }),
    operation: text("operation").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    status: text("status").$type<SpecTicketSyncOperationStatus>().notNull().default("reserved"),
    reservedTicketId: uuid("reserved_ticket_id"),
    /** The Linear id this operation will create, chosen before it runs. */
    reservedExternalId: text("reserved_external_id"),
    /** How many times a driver has run this operation. 0 means never. */
    attempts: integer("attempts").notNull().default(0),
    result: jsonb("result").$type<Record<string, unknown>>(),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.callerSpecId, t.operation, t.idempotencyKey] }),
    index("spec_ticket_sync_operation_ticket_idx").on(t.reservedTicketId),
  ],
);

/**
 * The per-spec sync target (R45).
 *
 * Team, project and labels default from the org connector's configuration. A
 * person may override them for one spec at sync time, and the override lands
 * here — never back on the org default, which is the whole point of the
 * requirement. A spec with no row uses the org defaults.
 *
 * The names ride beside the ids so the ledger can say "team · Platform"
 * without a second call to Linear.
 */
export const specTicketSyncConfig = pgTable("spec_ticket_sync_config", {
  specId: uuid("spec_id")
    .primaryKey()
    .references(() => spec.id, { onDelete: "cascade" }),
  teamId: text("team_id"),
  teamName: text("team_name"),
  projectId: text("project_id"),
  projectName: text("project_name"),
  labelIds: jsonb("label_ids").$type<string[]>().notNull().default([]),
  labelNames: jsonb("label_names").$type<string[]>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// ---------------------------------------------------------------------------
// Papercuts
// ---------------------------------------------------------------------------

/** Small, concrete sources of friction reported by agents while they work. */
export const papercut = pgTable(
  "papercuts",
  {
    id: text("id").primaryKey(), // uuid string (crypto.randomUUID())
    summary: text("summary").notNull(),
    description: text("description").notNull(),
    category: text("category").notNull(),
    severity: text("severity"),
    tags: jsonb("tags").$type<string[]>().default([]),
    sessionId: text("session_id").notNull(),
    toolCallId: text("tool_call_id"),
    taskId: text("task_id"),
    profileId: text("profile_id"),
    userId: text("user_id"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("papercuts_session_tool_call_unique").on(t.sessionId, t.toolCallId),
    index("papercuts_created_at_idx").on(t.createdAt),
    index("papercuts_archived_at_idx").on(t.archivedAt),
  ],
);

// ---------------------------------------------------------------------------
// Pull request references (ADR 0100)
// ---------------------------------------------------------------------------

/** Durable link from a PR observed in a session to the task that authored it. */
export const prRef = pgTable(
  "pr_ref",
  {
    id: text("id").primaryKey(), // uuid string (crypto.randomUUID())
    repo: text("repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    authoringTaskId: text("authoring_task_id").references(() => task.id, {
      onDelete: "set null",
    }),
    sessionId: text("session_id").notNull(),
    title: text("title").notNull(),
    url: text("url").notNull(),
    headBranch: text("head_branch").notNull(),
    baseBranch: text("base_branch").notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("pr_ref_repo_pr_number_unique").on(t.repo, t.prNumber),
    index("pr_ref_authoring_task_idx").on(t.authoringTaskId),
    index("pr_ref_session_idx").on(t.sessionId),
  ],
);

// ---------------------------------------------------------------------------
// Pull request reviews (ADR 0100)
// ---------------------------------------------------------------------------

/** The only statuses that represent a live pass. Store queries, guarded
 * transitions, and the partial unique index all derive from this vocabulary. */
export const ACTIVE_REVIEW_STATUSES = ["queued", "finding", "verifying"] as const;

export function isActiveReviewStatus(
  status: string,
): status is (typeof ACTIVE_REVIEW_STATUSES)[number] {
  return ACTIVE_REVIEW_STATUSES.some((candidate) => candidate === status);
}

/**
 * The change under review — one row, however many times we review it (ADR 0100
 * decision 11).
 *
 * A pull request is a durable entity and a pass is an event about it. Modelling
 * only the event meant every pass carried its own copy of the name, so a pass
 * that failed before it could capture one erased the identity from the UI, and a
 * renamed pull request kept showing the old title forever.
 *
 * Deliberately NOT GitHub-shaped. `provider` + `provider_id` is the identity, so
 * a second forge (GitLab merge requests, say) needs no column rename and no
 * migration of this table — only a new `provider` value. Nothing GitHub-specific
 * survives here: the GraphQL `node_id` was dropped because nothing read it.
 */
export const reviewTarget = pgTable(
  "review_target",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Which forge this came from. Text, not an enum, like `trigger_mode` below.
    provider: text("provider").notNull().default("github"),
    // The forge's own stable id — the identity, and the only field a rename or a
    // transfer cannot move. Null in exactly two cases: a row backfilled from
    // passes that predate this table, and a pull request we can no longer read.
    // The hydrator fills the first kind in; see `hydration_failed_at`.
    providerId: text("provider_id"),
    // `owner/name` AS OF the last capture. Mutable, and a reusable name at that,
    // which is why it is a fact and never an identity.
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    title: text("title"),
    author: text("author"),
    // open | draft | closed | merged — CURRENT, not a snapshot.
    state: text("state"),
    url: text("url"),
    // The forge's own last-modified time, NOT ours. Webhook deliveries are not
    // ordered, so this is what lets a late delivery be recognised as stale
    // instead of overwriting newer facts.
    providerUpdatedAt: timestamp("provider_updated_at", { withTimezone: true }),
    // Set when the hydrator gives up reading this row's pull request (404/401/403
    // — deleted, transferred away, or our install lost access). It exists purely
    // to stop an unreachable row being retried, and ERROR-logged, on every tick
    // forever; that noise would bury real errors.
    hydrationFailedAt: timestamp("hydration_failed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The identity, and the upsert's conflict target. Safe as a conflict target
    // precisely because it never changes — the coordinate is not, which is why
    // an earlier draft of this table deadlocked itself on renames. Postgres
    // permits many NULLs in a unique index, so un-hydrated rows coexist here.
    uniqueIndex("review_target_provider_id_unique").on(t.provider, t.providerId),
    // A plain index, NOT unique: two rows can share a coordinate while one is
    // still waiting for its id, and a reused repo name is a different change at
    // the same coordinate.
    index("review_target_coordinate_idx").on(t.provider, t.repo, t.number),
  ],
);

/** One durable review pass over a pull request at a pinned head SHA. */
export const review = pgTable(
  "review",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    targetId: uuid("target_id")
      .notNull()
      .references(() => reviewTarget.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => task.id),
    headSha: text("head_sha").notNull(),
    baseSha: text("base_sha").notNull(),
    trigger: text("trigger").notNull(),
    status: text("status").notNull().default("queued"), // queued|finding|verifying|posted|failed|superseded|halted
    githubReviewId: text("github_review_id"),
    // The worker sessions, stamped at kickoff so the UI can offer a live
    // "watch" link while the phase runs. The session is deleted when its phase
    // ends, but the id is kept as the durable record of which session ran.
    finderSessionId: text("finder_session_id"),
    verifierSessionId: text("verifier_session_id"),
    // ADR 0119 phase 4: the automation run that drove this pass when the
    // built-in automation (not the legacy DBOS graph) ran it. Nullable during
    // the parallel window; the legacy path never sets it.
    automationRunId: text("automation_run_id"),
    summaryMd: text("summary_md"),
    // What THIS pass read (ADR 0100 decision 11). The PR's name and state live
    // on the target row because they describe the PR; these describe the code
    // reviewed at this head, so they are never rewritten — the diff grows with
    // every push and a PR can be retargeted mid-life. Nullable: a pass whose
    // head resolution failed still gets a durable record, just an incomplete one.
    headBranch: text("head_branch"),
    baseBranch: text("base_branch"),
    additions: integer("additions"),
    deletions: integer("deletions"),
    changedFiles: integer("changed_files"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("review_target_idx").on(t.targetId),
    index("review_task_idx").on(t.taskId),
    uniqueIndex("review_one_active_per_target_idx")
      .on(t.targetId)
      .where(sql`${t.status} IN ('queued', 'finding', 'verifying')`),
    // ADR 0100 decision 10: these were added for a derived transcript-read rule
    // that was reverted before merge. Migration 0038 is immutable, so the
    // now-unused indexes remain rather than earning a drop migration.
    index("review_finder_session_idx").on(t.finderSessionId),
    index("review_verifier_session_idx").on(t.verifierSessionId),
  ],
);

/** A finder-reported candidate and its durable lifecycle state. */
export const reviewFinding = pgTable(
  "review_finding",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reviewId: uuid("review_id")
      .notNull()
      .references(() => review.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    startLine: integer("start_line"),
    endLine: integer("end_line"),
    side: text("side"),
    category: text("category").notNull(),
    severity: text("severity").notNull(),
    confidence: text("confidence").notNull(),
    title: text("title").notNull(),
    bodyMd: text("body_md").notNull(),
    suggestedFix: text("suggested_fix"),
    evidence: jsonb("evidence").$type<string[]>().notNull().default([]),
    // candidate|confirmed|suppressed_refuted|posted|ui_only|suppressed_by_config|superseded
    state: text("state").notNull().default("candidate"),
    verdictReason: text("verdict_reason"),
    githubThreadId: text("github_thread_id"),
    resolution: text("resolution"),
    sessionId: text("session_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("review_finding_session_tool_call_unique").on(t.sessionId, t.toolCallId),
    index("review_finding_review_idx").on(t.reviewId),
  ],
);

/** The first verifier judgment recorded for a finding. */
export const reviewVerdict = pgTable(
  "review_verdict",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    findingId: uuid("finding_id")
      .notNull()
      .references(() => reviewFinding.id, { onDelete: "cascade" }),
    verdict: text("verdict").notNull(), // confirmed|refuted
    confidence: text("confidence").notNull(),
    reasoning: text("reasoning").notNull(),
    sessionId: text("session_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("review_verdict_session_tool_call_unique").on(t.sessionId, t.toolCallId),
    uniqueIndex("review_verdict_finding_unique").on(t.findingId),
  ],
);

/** A review's step-by-step activity log (ADR 0100). Append-only milestones the
 *  control plane records as it drives the review, so the UI can show progress
 *  inside a phase ("cloning repo", "reviewing") — not just the coarse status.
 *  The worker sessions are deleted per phase, so this outlives them. */
export const reviewEvent = pgTable(
  "review_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reviewId: uuid("review_id")
      .notNull()
      .references(() => review.id, { onDelete: "cascade" }),
    // queued|finder_started|cloning|reviewing|verifier_started|verifying|posted|failed|halted
    kind: text("kind").notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("review_event_review_idx").on(t.reviewId, t.createdAt)],
);

/** Per-repository PR-review enrollment. The text fields are constrained by
 * ReviewService to triggerMode: auto|manual and autofix: auto|manual|off. */

// ---------------------------------------------------------------------------
// Stream-fed session listeners (ingest v2)
// ---------------------------------------------------------------------------

/** Desired listener rows also serve as cross-process leases. Terminal rows are
 * retained so a completed session is never accidentally listened to again.
 * A dormant row (ADR 0119 amendment, 2026-10-05) is a parked session: it is
 * not desired until a wake clears it. */
export const sessionListener = pgTable("session_listeners", {
  sessionId: text("session_id").primaryKey(),
  owner: text("owner"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  terminalAt: timestamp("terminal_at", { withTimezone: true }),
  /** Set when the listener stood down for a parked session; cleared by a wake. */
  dormantAt: timestamp("dormant_at", { withTimezone: true }),
  /** The last wake (a resuming session RPC); a stand-down inside its grace
   * is refused, so a resume under way is never missed. */
  wokenAt: timestamp("woken_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Durable progress is independent for each consumer of a session event log. */
export const consumerCursor = pgTable(
  "consumer_cursors",
  {
    sessionId: text("session_id").notNull(),
    consumer: text("consumer").notNull(),
    lastIdx: bigint("last_idx", { mode: "bigint" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.consumer] })],
);

// ---------------------------------------------------------------------------
// DBOS orphan sweep (ADR 0104)
// ---------------------------------------------------------------------------

/** Per-pod application-version heartbeats used to distinguish live versions
 * from abandoned workflow versions. */
export const dbosVersionHeartbeats = pgTable(
  "dbos_version_heartbeats",
  {
    applicationVersion: text("application_version").notNull(),
    podName: text("pod_name").notNull(),
    lastSeen: timestamp("last_seen", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.applicationVersion, t.podName] })],
);

/** Durable per-workflow sweep history and operator-control flags. */
// ---------------------------------------------------------------------------
// Org settings: one row per setting key, the value a JSON document the
// owning module validates (db/org-settings.ts). Policies an admin chooses
// on the Settings page — retention first.
// ---------------------------------------------------------------------------

export const orgSetting = pgTable("org_setting", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<unknown>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedByUserId: text("updated_by_user_id"),
});

export const dbosSweepLedger = pgTable("dbos_sweep_ledger", {
  workflowUuid: text("workflow_uuid").primaryKey(),
  workflowName: text("workflow_name").notNull(),
  sweepCount: integer("sweep_count").notNull().default(0),
  firstSweptAt: timestamp("first_swept_at", { withTimezone: true }),
  lastSweptAt: timestamp("last_swept_at", { withTimezone: true }),
  suppressed: boolean("suppressed").notNull().default(false),
  alertedAt: timestamp("alerted_at", { withTimezone: true }),
  // Sweep-decision alerts and terminal-failure alerts are distinct streams;
  // sharing one dedup key would let a decision alert (e.g. an adoption-race
  // error) suppress the later terminal-failure alarm.
  terminalAlertedAt: timestamp("terminal_alerted_at", { withTimezone: true }),
});

/** Single-row cross-pod lease for one sweep owner per cycle. */
export const dbosSweepLease = pgTable("dbos_sweep_lease", {
  name: text("name").primaryKey(),
  owner: text("owner").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// ---------------------------------------------------------------------------
// Session profiles (ADR 0053)
//
// Admin-curated session starting points. Orchestrator-only data — the control
// plane never learns about profiles. `image_id` is a LOGICAL ref to the
// coordinator's enabled_images.id (not a DB FK — different tier, ADR §3);
// integrity is enforced in application code. Soft delete only (deleted_at).
// ---------------------------------------------------------------------------

// ADR 0057: profile-defined egress + secret policy, lifted off the image
// manifest. Carried as jsonb on the profile and compiled into the per-session
// SessionPolicy at create (B2). The org secret store holds the values; a
// ProfileSecret only references one by `ref`.
export interface ProfileNetwork {
  default: "deny" | "allow"; // posture for hosts not matched by an allow entry
  allowHosts: string[]; // exact hostnames
  allowHostPatterns: string[]; // leading-wildcard globs (*.example.com)
}

export interface ProfileSecret {
  ref: string; // org-secret name (the value-store key)
  envVar: string; // env var the value is exposed as
  mode: "broker" | "literal"; // broker = placeholder + proxy substitution
  allowHosts: string[]; // broker-mode substitution hosts
  allowHostPatterns: string[];
}

/** ADR 0109: one named-connection grant. The connection fixes the provider
 * identity; the operation and resource constraints stay associated with it. */
export interface ProfileIntegrationGrant {
  connectionId: string;
  operation: string;
  resourceConstraints: string[];
  /** ADR 0115: which credential the session wields for this integration.
   * Absent = "org" (the connection's shared credential). "user" = the
   * launching user's personal credential; human launches then REQUIRE it,
   * while programmatic sessions always compile the org credential. Rides the
   * grant array through launch_policy and the task_session snapshot. */
  credentialScope?: "org" | "user";
  mcp?: import("../mcp/types.ts").McpToolGrant;
}

/** A parsed forge remote — enough to join against the GitHub integration. */
export interface ProfileRepoRemote {
  host: string; // e.g. "github.com"
  owner: string;
  name: string;
}

/** One git checkout inside the profile's image — explicit, user-controlled
 * config (set by hand or via repo autodiscovery). The Slack routing picker
 * feeds these into its capability cards. */
export interface ProfileRepo {
  path: string; // in-guest checkout path
  remoteUrl: string; // primary remote URL as configured, "" if none
  remote: ProfileRepoRemote | null; // parsed identity when the URL parses
}

/** Immutable non-secret connection configuration stamped onto a session. */
export interface IntegrationConnectionSnapshot {
  mcp?: import("../mcp/session-bindings.ts").McpSessionBinding;
  id: string;
  alias: string;
  provider: string;
  displayName: string;
  config: Record<string, unknown>;
  /** Absent on a snapshot an earlier build wrote. See `connectionIssuer`. */
  genericOidcIssuer?: boolean;
  /** A federated connector's exchange, with the settings of launch time
   * applied. The broker mints from this and never reads the connector again. */
  federated?: FederatedSpec;
}

export const DEFAULT_PROFILE_NETWORK: ProfileNetwork = {
  default: "deny",
  allowHosts: [],
  allowHostPatterns: [],
};

export const profile = pgTable("profile", {
  id: text("id").primaryKey(), // uuid string (crypto.randomUUID())
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  icon: text("icon").notNull().default("Bot"), // lucide icon name
  imageId: text("image_id").notNull(), // logical ref → enabled_images.id (§3)
  // ADR 0062/0063: the default harness (a HarnessCatalogService catalog name)
  // this profile's sessions run, with default model + effort (catalog option
  // ids). `harness` is REQUIRED — a profile always names a concrete harness (the
  // "inherit deployment default" semantics were superseded; existing rows were
  // backfilled to `claude`). model/effort stay nullable → the harness
  // descriptor's defaults. All overridable per session.
  harness: text("harness").notNull(),
  modelRouter: text("model_router"),
  model: text("model"),
  effort: text("effort"),
  programmaticOnly: boolean("programmatic_only").notNull().default(false),
  includeUserTokens: boolean("include_user_tokens").notNull().default(false),
  envVars: jsonb("env_vars").notNull().default({}), // { KEY: VALUE }
  // ADR 0055: dynamic skill bundle names this profile's sessions mount (e.g.
  // ["skills", "browser"]). Resolved by the coordinator to reserved-slot
  // mounts at session create. Empty = base session (no skills).
  skills: jsonb("skills").$type<string[]>().notNull().default([]),
  // ADR 0109: structured integration authority. Unlike the retired flat
  // capability array, this preserves which configured identity an operation
  // uses and keeps its resource constraints attached.
  mcpGrantPublication: jsonb("mcp_grant_publication").$type<{
    revision: number;
    actorId: string;
    grantsHash: string;
  }>(),
  integrationGrants: jsonb("integration_grants")
    .$type<ProfileIntegrationGrant[]>()
    .notNull()
    .default([]),
  // ADR 0057: egress network allow-list (deny by default) + secrets this
  // profile's sessions get, lifted off the image manifest. Additive in B1;
  // compiled into the per-session SessionPolicy + consumed at boot in B2.
  network: jsonb("network").$type<ProfileNetwork>().notNull().default(DEFAULT_PROFILE_NETWORK),
  secrets: jsonb("secrets").$type<ProfileSecret[]>().notNull().default([]),
  // Git repositories this profile's image contains — explicit, user-managed
  // (by hand or via DiscoverProfileRepos). Fed to the routing picker's cards.
  repos: jsonb("repos").$type<ProfileRepo[]>().notNull().default([]),
  // ADR 0118: the services every session from this profile hosts. The
  // orchestrator reserves one hostname per app BEFORE it creates the session
  // (inside the transaction below this one) and injects each app's address
  // into the guest's env, so a sibling app is configured with an address the
  // user's browser can reach too. Empty = no apps.
  apps: jsonb("apps").$type<ProfileApp[]>().notNull().default([]),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
  deletedAt: timestamp("deleted_at"), // null = active; soft delete only (§4)
});

// ---------------------------------------------------------------------------
// Automations (ADR 0102 → ADR 0119): versioned block-graph definitions whose
// runs execute on the interpreter workflow.
// ---------------------------------------------------------------------------

// The canonical trigger union lives with the engine's definition schema; the
// import is type-only, so no runtime cycle exists.
import type {
  AutomationSettings,
  AgentSpec,
  EntrypointRole,
  AutomationEntrypoint,
  BlockDef,
  InputFieldSpec,
  TriggerSpec,
} from "../automations/engine/definition.ts";

export type AutomationTrigger = TriggerSpec;
export type { AutomationSettings, BlockDef, InputFieldSpec };

export interface CreateTaskAutomationAction {
  kind: "create_task";
  profileId: string;
  promptTemplate: string;
  titleTemplate?: string;
  includeEventContext: boolean;
  /** ADR 0107: session mode for the initial prompt (e.g. "plan"). */
  harnessMode?: string;
  /** ADR 0063 B2: override the profile's default harness / model / effort for
   *  every session this automation launches. Absent = inherit the profile. */
  harness?: string;
  modelRouter?: string;
  model?: string;
  effort?: string;
}

export type AutomationAction = CreateTaskAutomationAction;

export const routerModel = pgTable(
  "router_model",
  {
    routerId: text("router_id").notNull(),
    modelId: text("model_id").notNull(),
    canonicalSlug: text("canonical_slug").notNull(),
    name: text("name").notNull(),
    author: text("author"),
    description: text("description"),
    contextLength: integer("context_length").notNull().default(0),
    promptPrice: text("prompt_price"),
    completionPrice: text("completion_price"),
    inputModalities: jsonb("input_modalities").$type<string[]>().notNull().default([]),
    outputModalities: jsonb("output_modalities").$type<string[]>().notNull().default([]),
    supportedParameters: jsonb("supported_parameters").$type<string[]>().notNull().default([]),
    huggingFaceId: text("hugging_face_id"),
    upstream: jsonb("upstream").$type<Record<string, unknown>>().notNull().default({}),
    available: boolean("available").notNull().default(true),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.routerId, t.modelId] }),
    index("router_model_available_idx").on(t.routerId, t.available),
  ],
);

export const routerModelPolicy = pgTable(
  "router_model_policy",
  {
    routerId: text("router_id").notNull(),
    modelId: text("model_id").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    userEnabled: boolean("user_enabled").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.routerId, t.modelId] }),
    foreignKey({
      columns: [t.routerId, t.modelId],
      foreignColumns: [routerModel.routerId, routerModel.modelId],
    }).onDelete("cascade"),
    check("router_model_policy_user_implies_enabled", sql`NOT ${t.userEnabled} OR ${t.enabled}`),
  ],
);

export const routerSyncState = pgTable("router_sync_state", {
  routerId: text("router_id").primaryKey(),
  lastSuccessfulSyncAt: timestamp("last_successful_sync_at", { withTimezone: true }),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  lastError: text("last_error"),
});

/** Custom webhook registrations verify with the generic scheme only. The
 * provider schemes (github_hmac_sha256, slack_v0) retired with ADR 0119 D5:
 * provider events arrive on the integration ingress routes, verified by the
 * connection's own secret. */
export type WebhookVerificationScheme = "generic_hmac_sha256";

export interface WebhookVerification {
  scheme: WebhookVerificationScheme;
  secretRef: string;
}

/** Redacted trigger input persisted with a run. The provider-specific payload
 * stays data, never executable template source. */
export interface AutomationRunTrigger {
  source: "cron" | "webhook" | "integration" | "manual";
  eventKey?: string;
  deliveryId?: string;
  payload?: Record<string, unknown>;
  /** ISO timestamp at which the orchestrator accepted the trigger. */
  receivedAt?: string;
  /** Integration triggers: the provider-noun value the delivery carried
   * (repository full name, channel id, team key). */
  scopeValue?: string;
}

export const webhookRegistration = pgTable(
  "webhook_registration",
  {
    id: text("id").primaryKey(), // validated slug; also the public hook URL segment
    name: text("name").notNull(),
    verification: jsonb("verification").$type<WebhookVerification>().notNull(),
    providerHint: text("provider_hint"), // optional connector registry key
    /** Non-null once the registration can no longer receive deliveries; the
     * hook URL answers 410 Gone (ADR 0119 D5 scheme retirement). */
    disabledReason: text("disabled_reason"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("webhook_registration_provider_idx").on(t.providerHint)],
);

export const automation = pgTable(
  "automation",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    enabled: boolean("enabled").notNull().default(true),
    /** ADR 0119 D7: "user" or "builtin". A builtin's graph is read-only. */
    kind: text("kind").notNull().default("user"),
    builtinKey: text("builtin_key"),
    /** The version new runs pin (automation_version.version). */
    currentVersion: integer("current_version").notNull().default(1),
    /** Per-automation input values; the schema lives in the version. */
    inputs: jsonb("inputs").$type<Record<string, unknown>>().notNull().default({}),
    /** Per-automation block config overrides `{[blockId]: {[field]: value}}`,
     * layered over the pinned version at snapshot time (ADR 0119: built-ins
     * are structure-locked, properties editable). Only fields a block lists
     * as `tunable` may appear. */
    blockOverrides: jsonb("block_overrides")
      .$type<Record<string, Record<string, unknown>>>()
      .notNull()
      .default({}),
    /** ADR 0119 D8: default false — sessions a run creates are kept. */
    endSessionsOnFinish: boolean("end_sessions_on_finish").notNull().default(false),
    createdByUserId: text("created_by_user_id"),
    // Kept outside the definition JSON so the scanner can use an indexed due
    // query and advance a claimed cron occurrence without rewriting config.
    nextFireAt: timestamp("next_fire_at", { withTimezone: true }),
    lastFiredAt: timestamp("last_fired_at", { withTimezone: true }),
    /** The AI drafting session bound to this automation (Builder v2). A
     * logical session reference, no FK; null = no draft in progress. The
     * binding is the draft tools' authz: a tool call may only write to the
     * automation whose draft_session_id equals its own session. */
    draftSessionId: text("draft_session_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
    index("automation_due_idx").on(t.enabled, t.nextFireAt),
    index("automation_draft_session_idx").on(t.draftSessionId),
    uniqueIndex("automation_builtin_key_unique")
      .on(t.builtinKey)
      .where(sql`builtin_key is not null`),
  ],
);

/** Immutable definition snapshots (ADR 0119 D1). Every save writes version
 * N+1; a run pins the version it started with. */
export const automationVersion = pgTable(
  "automation_version",
  {
    automationId: text("automation_id")
      .notNull()
      .references(() => automation.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    trigger: jsonb("trigger").$type<AutomationTrigger>().notNull(),
    blocks: jsonb("blocks").$type<BlockDef[]>().notNull(),
    /** ADR 0119 D9: additional named entrypoints ({id, trigger, blocks});
     * `[]` = the classic single-entrypoint automation. */
    entrypoints: jsonb("entrypoints").$type<AutomationEntrypoint[]>().notNull().default([]),
    /** The agent the ways in deliver to; null = a block automation. */
    agent: jsonb("agent").$type<AgentSpec>(),
    /** The main way in's role toward the agent; null = `start`. */
    role: text("role").$type<EntrypointRole>(),
    /** The main way in's message to the agent; null = the agent's prompt. */
    promptTemplate: text("prompt_template"),
    inputsSchema: jsonb("inputs_schema").$type<InputFieldSpec[]>().notNull().default([]),
    settings: jsonb("settings").$type<AutomationSettings>().notNull(),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.automationId, t.version] })],
);

export const automationRun = pgTable(
  "automation_run",
  {
    /** ADR 0119 D3: the run id IS the DBOS workflow id
     * (autorun:<automationId>:<deliveryKey>). */
    id: text("id").primaryKey(),
    automationId: text("automation_id")
      .notNull()
      .references(() => automation.id, { onDelete: "cascade" }),
    version: integer("version").notNull().default(1),
    trigger: jsonb("trigger").$type<AutomationRunTrigger>().notNull(),
    /** cron:<epoch> | webhook:<deliveryId> | <provider>:<deliveryId> | manual:<uuid>. */
    deliveryKey: text("delivery_key"),
    concurrencyKey: text("concurrency_key"),
    context: jsonb("context").$type<Record<string, unknown>>(),
    renderedPrompt: text("rendered_prompt"),
    renderedTitle: text("rendered_title"),
    taskId: text("task_id").references(() => task.id, { onDelete: "set null" }),
    sessionId: text("session_id"), // logical ref to the control-plane session
    status: text("status").notNull().default("pending"),
    /** ADR 0119 D9: which entrypoint this run entered through. Part of both
     * dedupe identities below — the same delivery (or cron occurrence) may
     * legitimately open one run per matching entrypoint. */
    entrypointId: text("entrypoint_id").notNull().default("main"),
    /** ADR 0120 instances: the workstream this run is bound to; '' = unbound
     * (the entrypoint_id precedent — empty string, never NULL, because PG
     * uniques treat NULLs as distinct rows). */
    instanceId: text("instance_id").notNull().default(""),
    error: text("error"),
    // A cron claim is the run row. The partial unique key gives one durable row
    // per occurrence; an expired lease can be reacquired and the same DBOS id
    // restarted without ever losing or duplicating the occurrence.
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** A DryRun from the editor: integration actions are stubbed and record
     * what they would have done instead of calling the provider. */
    dryRun: boolean("dry_run").notNull().default(false),
    /** Set by the retention collector once the run's step rows are deleted
     * (ADR 0104 amendment): the run page can say so, and the prune's frontier
     * (ended before the cutoff, not yet pruned) shrinks as it drains. */
    detailsPrunedAt: timestamp("details_pruned_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The retention frontier: ended runs whose details are still kept.
    index("automation_run_retention_idx")
      .on(t.endedAt)
      .where(sql`ended_at is not null and details_pruned_at is null`),
    // ADR 0120 instances — the dedupe split: a cron occurrence fans out one
    // run per open instance (instance_id joins the occurrence identity); an
    // external delivery lands in at most ONE instance (the delivery identity
    // stays instance-blind, scoped to non-cron rows so fan-out rows never
    // collide on their shared delivery key).
    uniqueIndex("automation_run_occurrence_unique")
      .on(t.automationId, t.entrypointId, t.instanceId, t.scheduledFor)
      .where(sql`scheduled_for is not null`),
    uniqueIndex("automation_run_delivery_unique")
      .on(t.automationId, t.entrypointId, t.deliveryKey)
      .where(sql`delivery_key is not null and scheduled_for is null`),
    index("automation_run_automation_created_idx").on(t.automationId, t.createdAt),
    index("automation_run_lease_idx").on(t.leaseExpiresAt),
    index("automation_run_concurrency_idx").on(t.automationId, t.concurrencyKey, t.status),
  ],
);

/** Step ledger (ADR 0119 D2): one row per block frame path per attempt. */
export const automationStepRun = pgTable(
  "automation_step_run",
  {
    runId: text("run_id")
      .notNull()
      .references(() => automationRun.id, { onDelete: "cascade" }),
    /** The frame path (blockId, loop iterations suffixed as blockId[i]). */
    blockId: text("block_id").notNull(),
    attempt: integer("attempt").notNull(),
    status: text("status").notNull().default("pending"),
    inputs: jsonb("inputs").$type<Record<string, unknown>>(),
    outputs: jsonb("outputs").$type<Record<string, unknown>>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.runId, t.blockId, t.attempt] })],
);

/** Session → run mailbox binding (ADR 0119 D3). Recorded BEFORE the session
 * listener registration, so no event arrives without a mailbox. */
export const automationSession = pgTable(
  "automation_session",
  {
    sessionId: text("session_id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => automationRun.id, { onDelete: "cascade" }),
    blockId: text("block_id").notNull(),
    /** "primary" = a session the run's own blocks started; "child" = a
     * session an automation's agent spawned. Only a primary is the
     * workstream's kept session. */
    role: text("role").notNull().default("primary"),
    /** ADR 0119 D8: finalize ends only keep=false sessions. */
    keep: boolean("keep").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("automation_session_run_idx").on(t.runId)],
);

/** A session mirrored into a place (a Slack thread), bound to the SESSION,
 * not to a run (ADR 0119 contract 5). The row is the relay: present = the
 * automation consumer renders every curated event of the session into
 * `target` and keeps the render state here; absent = nothing is relayed.
 * A run installs or re-points it (`relay_session`, `run_agent`) and ends
 * long before the conversation does; the session's end removes it. */
export const automationSessionRelay = pgTable("automation_session_relay", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => automationSession.sessionId, { onDelete: "cascade" }),
  automationId: text("automation_id")
    .notNull()
    .references(() => automation.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  /** The place: for Slack the `SourceMention` (team, channel, thread root,
   * the mention the current turn reacts on). */
  target: jsonb("target").$type<Record<string, unknown>>().notNull(),
  /** The render state (open bubble, posted questions, assets, last text). */
  state: jsonb("state").$type<Record<string, unknown>>().notNull(),
  /** Optimistic-concurrency version: every write CASes on it. */
  version: bigint("version", { mode: "number" }).notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Concurrency claim (ADR 0119 D4): a PG leasing row, INSERT ON CONFLICT +
 * CAS + DELETE — never an advisory lock. */
export const automationConcurrencyClaim = pgTable(
  "automation_concurrency_claim",
  {
    automationId: text("automation_id")
      .notNull()
      .references(() => automation.id, { onDelete: "cascade" }),
    concurrencyKey: text("concurrency_key").notNull(),
    runId: text("run_id").notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.automationId, t.concurrencyKey] })],
);

/** Automation state (ADR 0119 D10): a per-automation KV, one JSON document
 * per entity. `version` backs the optional CAS on writes; `writer`
 * (`<runId>:<framePath>`) makes a CAS retry after a crash-before-checkpoint
 * report success instead of a false conflict. */
export const automationState = pgTable(
  "automation_state",
  {
    automationId: text("automation_id")
      .notNull()
      .references(() => automation.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    writer: text("writer").notNull().default(""),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.automationId, t.key] })],
);

/** ADR 0120 instances ("workstreams" in the UI): the durable product-level
 * entity many short runs contribute to. One OPEN instance per rendered
 * identity key; closed instances accumulate as history under the same key.
 * `inputs` is the kickoff-time snapshot instance-bound runs resolve
 * `inputs.*` from (the automation row's inputs demote to defaults). */
export const automationInstance = pgTable(
  "automation_instance",
  {
    /** ai_<base32> — contains no ':' or '/', so run ids and state prefixes
     * that embed it stay injective. */
    id: text("id").primaryKey(),
    automationId: text("automation_id")
      .notNull()
      .references(() => automation.id, { onDelete: "cascade" }),
    /** The rendered identity key (human-readable, e.g. project-ENG-42). */
    key: text("key").notNull(),
    /** The human title rendered at open (settings.instance.labelTemplate);
     * null = the UI shows the key. */
    label: text("label"),
    status: text("status").notNull().default("open"),
    inputs: jsonb("inputs").$type<Record<string, unknown>>().notNull().default({}),
    /** user:<id> | run:<runId> | the admitting event's descriptor. */
    openedBy: text("opened_by").notNull().default(""),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closeReason: text("close_reason"),
  },
  (t) => [
    uniqueIndex("automation_instance_open_key_unique")
      .on(t.automationId, t.key)
      .where(sql`status = 'open'`),
    index("automation_instance_automation_idx").on(t.automationId, t.status, t.openedAt),
  ],
);

/** The handle ledger: one external identifier (slack:<ch>:<ts>,
 * github:<repo>#<n>) routes to exactly one instance per automation, forever
 * — a second claim refuses loudly (never a silent rebind), and reopening a
 * key never re-routes old threads. Handles outlive their instance for
 * audit. */
export const automationInstanceHandle = pgTable(
  "automation_instance_handle",
  {
    automationId: text("automation_id")
      .notNull()
      .references(() => automation.id, { onDelete: "cascade" }),
    handle: text("handle").notNull(),
    instanceId: text("instance_id")
      .notNull()
      .references(() => automationInstance.id, { onDelete: "cascade" }),
    /** <runId>:<framePath> | consumer:<name> — the side effect that wrote it. */
    writtenBy: text("written_by").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.automationId, t.handle] }),
    index("automation_instance_handle_instance_idx").on(t.instanceId),
  ],
);

/** The instance drops ring (ADR 0120 addendum, research fold-in): every
 * event admission drops WITHOUT a run row (closed instance, no handle
 * match, no open instance for a require entrypoint) leaves one row here —
 * silent drops are the #1 support pain in every keyed routing system. The
 * write path caps the ring per automation (newest ~50 kept). */
export const automationDrop = pgTable(
  "automation_drop",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    automationId: text("automation_id")
      .notNull()
      .references(() => automation.id, { onDelete: "cascade" }),
    entrypointId: text("entrypoint_id").notNull().default("main"),
    eventKey: text("event_key").notNull().default(""),
    /** closed_instance | no_handle_match | no_open_instance. */
    reason: text("reason").notNull(),
    /** The candidate handle or rendered key that failed to route. */
    detail: text("detail").notNull().default(""),
    droppedAt: timestamp("dropped_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("automation_drop_automation_idx").on(t.automationId, t.id)],
);

export const webhookSample = pgTable(
  "webhook_sample",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    registrationId: text("registration_id")
      .notNull()
      .references(() => webhookRegistration.id, { onDelete: "cascade" }),
    eventKey: text("event_key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("webhook_sample_registration_event_idx").on(t.registrationId, t.eventKey, t.receivedAt),
  ],
);

// ---------------------------------------------------------------------------
// Connector catalog (ADR 0057 C1)
// ---------------------------------------------------------------------------

// A custom (admin-authored) connector. The built-ins (`github`/`datadog`) stay
// as read-only file seeds (`src/connectors/*.json`); this table holds ONLY the
// connectors an admin adds via the integrations UI (C3/C4). `config` is the raw
// connector JSON, re-validated by `parseConnector` at load (the admin-trust
// boundary) — never trusted verbatim. `provider` is the registry key; built-ins
// take precedence, so a custom row can't shadow one. Hard delete (no history):
// a removed connector should stop granting capabilities immediately.
export const connector = pgTable("connector", {
  provider: text("provider").primaryKey(),
  config: jsonb("config").notNull(), // the raw Connector JSON (validated at load)
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

/** ADR 0109: one configured provider identity. Existing singleton providers
 * receive an ordinary default connection; IDs never encode provider or
 * migration state. Google Cloud config is non-secret. */
export const integrationConnection = pgTable(
  "integration_connection",
  {
    id: text("id").primaryKey(),
    alias: text("alias").notNull().unique(),
    mcpCredential: jsonb("mcp_credential")
      .$type<import("../mcp/credential-store.ts").CredentialMetadata>()
      .notNull()
      .default({}),
    configRevision: integer("config_revision").notNull().default(1),
    authGeneration: integer("auth_generation").notNull().default(1),
    credentialIdentity: text("credential_identity").notNull().default(""),
    catalogRevision: integer("catalog_revision").notNull().default(0),
    revoked: boolean("revoked").notNull().default(false),
    provider: text("provider").notNull(),
    displayName: text("display_name").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    /** ADR 0127: false only on a row an earlier build created. See
     * `connectionIssuer`. */
    genericOidcIssuer: boolean("generic_oidc_issuer").notNull().default(false),
    enabled: boolean("enabled").notNull().default(false),
    testedAt: timestamp("tested_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("integration_connection_provider_idx").on(t.provider),
    uniqueIndex("integration_connection_provider_default_unique")
      .on(t.provider)
      .where(sql`is_default`),
  ],
);

/** Inbound provider deliveries, verified and redacted (ADR 0119 D5).
 * One row per delivery; the unique index makes provider retries no-ops.
 * Retention: 20 newest per (connection, event key) at write time plus a
 * 7-day sweep — the ledger feeds trigger dispatch and editor samples, it is
 * not an archive. */
export const integrationEvent = pgTable(
  "integration_event",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => integrationConnection.id, { onDelete: "cascade" }),
    eventKey: text("event_key").notNull(),
    deliveryId: text("delivery_id").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    scopeValue: text("scope_value"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("integration_event_delivery_unique").on(t.provider, t.connectionId, t.deliveryId),
    index("integration_event_conn_key_idx").on(t.connectionId, t.eventKey, t.receivedAt),
  ],
);

export type IntegrationEventRow = typeof integrationEvent.$inferSelect;

/** KEK-sealed private keys for the deployment OIDC issuer (ADR 0109). */
export const integrationOidcKey = pgTable(
  "integration_oidc_key",
  {
    kid: text("kid").primaryKey(),
    publicJwk: jsonb("public_jwk").$type<Record<string, unknown>>().notNull(),
    wrappedDek: bytea("wrapped_dek").notNull(),
    nonce: bytea("nonce").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    keyId: text("key_id").notNull(),
    state: text("state").$type<"active" | "retiring">().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    publishUntil: timestamp("publish_until", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("integration_oidc_key_active_unique")
      .on(t.state)
      .where(sql`state = 'active'`),
  ],
);

// ---------------------------------------------------------------------------
// Connector logo (redesign): optional uploaded brand mark, keyed by provider.
//
// Orchestrator-owned (the coordinator never sees connectors) — a presentation
// overlay on the connector catalog, deliberately NOT part of the connector
// config. One row per provider (built-in or custom) that has an uploaded logo;
// absence ⇒ the renderer falls back to the deterministic monogram. Bytes are
// small (≤512 KB, SVG or square PNG, enforced at the upload RPC) so a `bytea`
// column is the right home — no blob bucket, transactional with the catalog.
// Served via GET /api/v1/integrations/:provider/logo.
export const connectorLogo = pgTable("connector_logo", {
  provider: text("provider").primaryKey(),
  mediaType: text("media_type").notNull(), // "image/svg+xml" | "image/png"
  data: bytea("data").notNull(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// ---------------------------------------------------------------------------
// Session apps (ADR 0118, superseding ADR 0064's port_exposure): live-host one
// of a session's services at a stable vanity subdomain.
//
// Orchestrator-owned for routing and authorization (the coordinator learns the
// `(host_label, port)` pairs only so the host's egress proxy can short-circuit
// a same-session app→app call — ADR 0118 P3). `session_id` is a LOGICAL ref to
// the control-plane session (different tier, like profiles' image_id — no DB
// FK); session teardown deletes these rows explicitly.
//
// `host_label` is the routing key — `<app name>-<session slug>`, one DNS label
// under the preview base domain, minted BEFORE the session is created so the
// address can be injected into the guest's env. It deliberately does not encode
// the port (ADR 0064's property, kept), so it cannot be used to scan a
// session's other ports. It is an address, not a secret: authorization is the
// wall, which is why ADR 0064's unauthenticated `share_token` is retired.
//
// `visibility`: "org" (any authenticated principal — the default, so a teammate
// can open your preview) or "private" (owner + admin only).
//
// Hard delete: revoking an app must stop serving it immediately (no history).
// ---------------------------------------------------------------------------

export const sessionApp = pgTable(
  "session_app",
  {
    hostLabel: text("host_label").primaryKey(), // e.g. "api-tidy-swift-otters"
    sessionId: text("session_id").notNull(), // control-plane session id (logical ref, §3-style)
    name: text("name").notNull(), // app half of host_label, e.g. "api"
    port: integer("port").notNull(), // guest TCP port (1..=65535)
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }), // creator (= session owner)
    visibility: text("visibility").notNull().default("org"), // "org" | "private"
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // One app per name, and one per port — re-declaring either returns the
    // existing row, which is what makes the create-time mint idempotent.
    uniqueIndex("session_app_session_name_idx").on(t.sessionId, t.name),
    uniqueIndex("session_app_session_port_idx").on(t.sessionId, t.port),
    // List-by-session + teardown delete.
    index("session_app_session_idx").on(t.sessionId),
    index("session_app_owner_idx").on(t.ownerUserId),
  ],
);

// ---------------------------------------------------------------------------
// Artifacts — the cross-session registry behind /artifacts and the
// Artifact tool. An artifact is a hosted, versioned HTML/Markdown
// document published from a session; the coordinator holds only the
// bytes (its `artifacts` rows, keyed by `coordArtifactId`), this tier
// holds ownership, visibility, and version history. Rows are written
// synchronously by the Artifact tool handler with the session owner's
// user id in hand. `visibility` = "private" (owner + admin) | "org"
// (any authenticated user). `sessionId` is a LOGICAL ref to the
// control-plane session (different tier, no DB FK) — artifacts outlive
// their source session (coordinator migration 0110 dropped that FK).
// ---------------------------------------------------------------------------

export const artifact = pgTable(
  "artifact",
  {
    id: text("id").primaryKey(), // orchestrator-minted uuid
    ownerUserId: text("owner_user_id").references(() => user.id, {
      onDelete: "set null", // null = unattributed → admin-only
    }),
    title: text("title").notNull(),
    fileName: text("file_name").notNull(),
    visibility: text("visibility").notNull().default("private"), // "private" | "org"
    currentVersion: integer("current_version").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("artifact_owner_idx").on(t.ownerUserId),
    index("artifact_visibility_idx").on(t.visibility),
  ],
);

export const artifactVersion = pgTable(
  "artifact_version",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifact.id, { onDelete: "cascade" }),
    version: integer("version").notNull(), // 1-based, append-only
    sessionId: text("session_id").notNull(), // provenance + coordinator byte lookup
    taskId: text("task_id"),
    coordArtifactId: text("coord_artifact_id").notNull(), // coordinator artifacts.id
    mediaType: text("media_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.version] }),
    index("artifact_version_session_idx").on(t.sessionId),
  ],
);

// ---------------------------------------------------------------------------
// better-auth core tables + admin plugin fields (Task 16)
//
// Generated by: bunx --bun @better-auth/cli@latest generate
// Schema path:  src/auth/better-auth.ts
// ---------------------------------------------------------------------------

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").notNull(),
  updatedAt: timestamp("updated_at")
    .$onUpdate(() => new Date())
    .notNull(),
  // admin plugin fields:
  role: text("role"), // 'admin' | 'user' (we read 'user' as "member")
  banned: boolean("banned").default(false),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires"),
});

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // admin plugin field:
    impersonatedBy: text("impersonated_by"),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

// ---------------------------------------------------------------------------
// Global API keys — @better-auth/api-key plugin table (ADR 0086)
//
// Field set mirrors the plugin's `apikey` model exactly (the drizzle adapter
// maps by TS property name). `key` is the SHA-256 hash — plaintext is returned
// once at creation and never stored. `referenceId` points at the key's
// dedicated service-account user (`apikey+<uuid>@service.local`), whose `role`
// is the key's authorization level; deleting that user cascades the key row
// (revocation). Admin-only management via ApiKeyService (src/rpc/api-key.ts);
// the plugin's own HTTP endpoints are 404'd in better-auth.ts.
// ---------------------------------------------------------------------------

export const apikey = pgTable(
  "apikey",
  {
    id: text("id").primaryKey(),
    configId: text("config_id").notNull().default("default"),
    name: text("name"),
    start: text("start"), // masked preview (first chars of the plaintext key)
    prefix: text("prefix"),
    key: text("key").notNull(), // SHA-256 hash of the full key
    referenceId: text("reference_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    refillInterval: integer("refill_interval"),
    refillAmount: integer("refill_amount"),
    lastRefillAt: timestamp("last_refill_at"),
    enabled: boolean("enabled").default(true),
    rateLimitEnabled: boolean("rate_limit_enabled").default(false),
    rateLimitTimeWindow: integer("rate_limit_time_window"),
    rateLimitMax: integer("rate_limit_max"),
    requestCount: integer("request_count").default(0),
    remaining: integer("remaining"),
    lastRequest: timestamp("last_request"),
    expiresAt: timestamp("expires_at"), // null = no expiry; expired rows are auto-deleted at verify
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
    permissions: text("permissions"),
    metadata: text("metadata"),
  },
  (t) => [
    index("apikey_reference_id_idx").on(t.referenceId),
    index("apikey_key_idx").on(t.key), // verify path looks up by hash
  ],
);

// ---------------------------------------------------------------------------
// Device-authorization grants — better-auth device-authorization plugin table
// (the `engrams auth login` rail). Field set mirrors the plugin's `deviceCode`
// model exactly (the drizzle adapter maps by TS property name; the exported
// const name MUST be `deviceCode` — that's the model-name lookup key). Rows
// are short-lived (10-minute expiry) and terminal-state rows are deleted by
// the plugin on the token poll that consumes them.
// ---------------------------------------------------------------------------

export const deviceCode = pgTable(
  "device_code",
  {
    id: text("id").primaryKey(),
    deviceCode: text("device_code").notNull(),
    userCode: text("user_code").notNull(),
    // Set at approve time (the approving better-auth user).
    userId: text("user_id"),
    expiresAt: timestamp("expires_at").notNull(),
    // pending | approved | denied.
    status: text("status").notNull(),
    lastPolledAt: timestamp("last_polled_at"),
    pollingInterval: integer("polling_interval"),
    clientId: text("client_id"),
    scope: text("scope"),
  },
  (t) => [
    index("device_code_device_code_idx").on(t.deviceCode), // token-poll lookup
    index("device_code_user_code_idx").on(t.userCode), // approve/verify lookup
  ],
);

// ---------------------------------------------------------------------------
// User session secrets — KEK-envelope sealed at rest (ADR 0051 Drip A)
//
// A generic, env-var-name-keyed per-user secret store. The orchestrator OWNS
// the user's harness identity secrets (today just the Claude
// CLAUDE_CODE_OAUTH_TOKEN) here in its own Postgres, next to the users they
// belong to, replacing the coordinator's per-user sealed SecretService vault.
// At session-create the orchestrator opens all of a user's secrets and passes
// them to the control plane via CreateSession.harness_env; the coordinator
// injects + persists them so they replay on resume.
//
// At-rest posture: every value is KEK-envelope SEALED with the SAME key + SAME
// envelope format as the Rust coordinator (engram-crypto / ENGRAM_KEK_MASTER_KEY)
// — see src/crypto/seal.ts. The row holds ciphertext only; the master key lives
// outside the DB (env var, sourced from GCP Secret Manager in prod). A read of
// the row alone does not yield plaintext. wrapped_dek / nonce / ciphertext are
// stored as base64 `text` (simplest in drizzle/Bun). Plaintext is NEVER logged.
// ---------------------------------------------------------------------------

export const userSessionSecrets = pgTable(
  "user_session_secrets",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // e.g. "CLAUDE_CODE_OAUTH_TOKEN" — the harness env var this secret feeds.
    envVarName: text("env_var_name").notNull(),
    // KEK-envelope sealed columns (base64 text). Mirrors engram-crypto SealedCred.
    wrappedDek: text("wrapped_dek").notNull(),
    nonce: text("nonce").notNull(),
    ciphertext: text("ciphertext").notNull(),
    keyId: text("key_id").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.userId, t.envVarName] })],
);

// ---------------------------------------------------------------------------
// Relations (informational — drizzle does not require these for queries)
// ---------------------------------------------------------------------------

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

/** Immutable discovery and review records. Published revisions never change. */
export const mcpCatalog = pgTable(
  "mcp_catalog",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => integrationConnection.id),
    kind: text("kind").$type<"draft" | "published">().notNull(),
    revision: integer("revision").notNull(),
    configRevision: integer("config_revision").notNull(),
    authGeneration: integer("auth_generation").notNull(),
    credentialIdentity: text("credential_identity").notNull(),
    tools: jsonb("tools")
      .$type<
        import("../mcp/types.ts").McpDiscoveredTool[] | import("../mcp/types.ts").McpReviewedTool[]
      >()
      .notNull(),
    fingerprint: text("fingerprint").notNull(),
    actorId: text("actor_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("mcp_catalog_connection_idx").on(t.connectionId, t.createdAt),
    uniqueIndex("mcp_catalog_published_revision_idx")
      .on(t.connectionId, t.revision)
      .where(sql`kind = 'published'`),
    check(
      "mcp_catalog_kind_check",
      sql`${t.kind} IN ('draft','published') AND ((${t.kind} = 'draft' AND ${t.revision} = 0) OR (${t.kind} = 'published' AND ${t.revision} > 0))`,
    ),
  ],
);

/** Authoritative upstream outcome. Guest completion is a separate projection. */
export const mcpExecution = pgTable(
  "mcp_execution",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    sessionId: text("session_id").notNull(),
    runId: text("run_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => integrationConnection.id),
    catalogId: text("catalog_id")
      .notNull()
      .references(() => mcpCatalog.id),
    principalId: text("principal_id").notNull(),
    bindingHash: text("binding_hash").notNull(),
    requestDigest: text("request_digest").notNull(),
    argumentHash: text("argument_hash").notNull(),
    originalArguments: text("original_arguments"),
    requestContext:
      jsonb("request_context").$type<import("../mcp/journal-review.ts").FrozenRequestContext>(),
    upstreamName: text("upstream_name").notNull(),
    configRevision: integer("config_revision").notNull(),
    authGeneration: integer("auth_generation").notNull(),
    classification: text("classification").$type<"read" | "write">().notNull(),
    authorizationKind: text("authorization_kind")
      .$type<"read" | "approval" | "automation">()
      .notNull(),
    automationGrantHash: text("automation_grant_hash"),
    state: text("state").$type<import("../mcp/types.ts").McpExecutionState>().notNull(),
    version: integer("version").notNull().default(1),
    bootId: text("boot_id"),
    intentId: text("intent_id"),
    intentExpiresAt: timestamp("intent_expires_at", { withTimezone: true }),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    resultUnavailable: boolean("result_unavailable").notNull().default(false),
    // Delivery settlement: enqueue ACK or authoritative target-gone rejection, never guest/effect proof.
    completionEnqueuedVersion: integer("completion_enqueued_version").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.taskId, t.sessionId],
      foreignColumns: [taskSession.taskId, taskSession.sessionId],
    }).onDelete("cascade"),
    index("mcp_execution_task_session_idx").on(t.taskId, t.sessionId),
    uniqueIndex("mcp_execution_call_idx").on(t.sessionId, t.toolCallId),
    index("mcp_execution_connection_state_idx").on(t.connectionId, t.sessionId, t.state),
    index("mcp_execution_catalog_idx").on(t.catalogId),
    index("mcp_execution_pending_idx").on(t.state, t.deadline),
    index("mcp_execution_lifecycle_active_idx")
      .on(t.id)
      .where(sql`${t.state} IN ('waiting_approval','authorized','dispatching')`),
    index("mcp_execution_recovery_idx")
      .on(t.id)
      .where(sql`${t.completionEnqueuedVersion} < ${t.version}`),
    check(
      "mcp_execution_completion_version_check",
      sql`${t.completionEnqueuedVersion} >= 0 AND ${t.completionEnqueuedVersion} <= ${t.version}`,
    ),
    uniqueIndex("mcp_execution_intent_idx").on(t.intentId),
    check(
      "mcp_execution_state_check",
      sql`${t.state} IN ('waiting_approval','authorized','dispatching','succeeded','failed','canceled','outcome_unknown')`,
    ),
    check("mcp_execution_classification_check", sql`${t.classification} IN ('read','write')`),
    check(
      "mcp_execution_authorization_check",
      sql`(${t.authorizationKind} = 'read' AND ${t.classification} = 'read' AND ${t.automationGrantHash} IS NULL) OR (${t.authorizationKind} = 'approval' AND ${t.automationGrantHash} IS NULL) OR (${t.authorizationKind} = 'automation' AND ${t.classification} = 'write' AND ${t.automationGrantHash} IS NOT NULL)`,
    ),
    check(
      "mcp_execution_dispatch_check",
      sql`${t.state} NOT IN ('dispatching','outcome_unknown','succeeded') OR (${t.bootId} IS NOT NULL AND ${t.intentId} IS NOT NULL AND ${t.intentExpiresAt} IS NOT NULL)`,
    ),
  ],
);

export const mcpApproval = pgTable(
  "mcp_approval",
  {
    executionId: text("execution_id")
      .primaryKey()
      .references(() => mcpExecution.id, { onDelete: "cascade" }),
    deploymentId: text("deployment_id").notNull(),
    sessionId: text("session_id").notNull(),
    requestDigest: text("request_digest").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decision: text("decision").$type<"pending" | "approved" | "denied" | "expired">().notNull(),
    actorId: text("actor_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    index("mcp_approval_pending_idx").on(t.deploymentId, t.decision, t.expiresAt),
    index("mcp_approval_session_idx").on(t.sessionId, t.decision),
    check(
      "mcp_approval_decision_check",
      sql`${t.decision} IN ('pending','approved','denied','expired')`,
    ),
    check(
      "mcp_approval_consumed_check",
      sql`${t.consumedAt} IS NULL OR (${t.decision} = 'approved' AND ${t.actorId} IS NOT NULL)`,
    ),
  ],
);

/** A cancellation is a durable decision, not proof that an upstream effect was undone. */
export const mcpCancellation = pgTable(
  "mcp_cancellation",
  {
    executionId: text("execution_id")
      .primaryKey()
      .references(() => mcpExecution.id, { onDelete: "cascade" }),
    actorId: text("actor_id"),
    cause: text("cause").notNull(),
    expectedJournalRevision: integer("expected_journal_revision").notNull(),
    journalRevision: integer("journal_revision").notNull(),
    state: text("state").$type<"canceled" | "outcome_unknown">().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "mcp_cancellation_revision_check",
      sql`${t.expectedJournalRevision} > 0 AND ${t.journalRevision} = ${t.expectedJournalRevision} + 1`,
    ),
    check("mcp_cancellation_state_check", sql`${t.state} IN ('canceled','outcome_unknown')`),
  ],
);

export const mcpResolution = pgTable(
  "mcp_resolution",
  {
    executionId: text("execution_id")
      .primaryKey()
      .references(() => mcpExecution.id, { onDelete: "cascade" }),
    expectedContext:
      jsonb("expected_context").$type<import("../mcp/journal.ts").McpUnknownContext>(),
    actorId: text("actor_id").notNull(),
    outcome: text("outcome").$type<"succeeded" | "failed" | "acknowledged">().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "mcp_resolution_outcome_check",
      sql`${t.outcome} IN ('succeeded','failed','acknowledged')`,
    ),
  ],
);

/** Durable row locks serialize short admission decisions across replicas. */
export const mcpAdmissionScope = pgTable("mcp_admission_scope", { id: text("id").primaryKey() });
export const mcpAdmission = pgTable(
  "mcp_admission",
  {
    executionId: text("execution_id")
      .primaryKey()
      .references(() => mcpExecution.id, { onDelete: "cascade" }),
    reservationId: text("reservation_id")
      .notNull()
      .default(sql`gen_random_uuid()::text`),
    deploymentId: text("deployment_id")
      .notNull()
      .references(() => mcpAdmissionScope.id),
    connectionId: text("connection_id")
      .notNull()
      .references(() => integrationConnection.id),
    sessionId: text("session_id").notNull(),
    phase: text("phase").$type<"schema" | "execute">().notNull().default("execute"),
    schemaQueueExpiresAt: timestamp("schema_queue_expires_at", { withTimezone: true }),
    executeQueueExpiresAt: timestamp("execute_queue_expires_at", { withTimezone: true }),
    executeExpiresAt: timestamp("execute_expires_at", { withTimezone: true }),
    schemaDigest: text("schema_digest"),
    state: text("state").$type<"queued" | "admitted" | "released">().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("mcp_admission_reservation_idx").on(t.reservationId),
    index("mcp_admission_deployment_idx").on(t.deploymentId, t.state, t.expiresAt),
    index("mcp_admission_connection_idx").on(t.connectionId, t.state),
    index("mcp_admission_session_idx").on(t.sessionId, t.state),
    check("mcp_admission_phase_check", sql`${t.phase} IN ('schema','execute')`),
    check("mcp_admission_state_check", sql`${t.state} IN ('queued','admitted','released')`),
  ],
);

/** Single-use administrative discovery. Contains authority metadata only. */
export const mcpDiscoveryAdmission = pgTable(
  "mcp_discovery_admission",
  {
    requestId: text("request_id").primaryKey(),
    intentId: text("intent_id").notNull(),
    deploymentId: text("deployment_id")
      .notNull()
      .references(() => mcpAdmissionScope.id),
    connectionId: text("connection_id")
      .notNull()
      .references(() => integrationConnection.id),
    actorId: text("actor_id").notNull(),
    configRevision: integer("config_revision").notNull(),
    authGeneration: integer("auth_generation").notNull(),
    credentialIdentity: text("credential_identity").notNull(),
    identity: jsonb("identity")
      .$type<import("../../../mcp-worker/src/contracts.ts").WorkerIdentity>()
      .notNull(),
    destination: text("destination").notNull(),
    operation: jsonb("operation")
      .$type<import("../mcp/discovery-admission.ts").McpAdministrativeOperation>()
      .notNull()
      .default({ kind: "discover" }),
    requestDigest: text("request_digest").notNull(),
    statusDigest: text("status_digest").notNull(),
    state: text("state").$type<"reserved" | "dispatched" | "finished">().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("mcp_discovery_admission_intent_idx").on(t.intentId),
    index("mcp_discovery_admission_deployment_idx").on(t.deploymentId, t.state, t.expiresAt),
    index("mcp_discovery_admission_connection_idx").on(t.connectionId, t.state, t.expiresAt),
    check(
      "mcp_administrative_operation_check",
      sql`coalesce(
      ${t.operation} = '{"kind":"discover"}'::jsonb OR (
        ${t.operation}->>'kind' = 'validateSchemas' AND
        ${t.operation}->>'documentsDigest' ~ '^sha256:[0-9a-f]{64}$' AND
        ${t.operation} - 'kind' - 'documentsDigest' = '{}'::jsonb AND ${t.destination} = ''
      ), false)`,
    ),
    check(
      "mcp_discovery_admission_state_check",
      sql`${t.state} IN ('reserved','dispatched','finished')`,
    ),
    check(
      "mcp_discovery_admission_expiry_check",
      sql`${t.expiresAt} = ${t.createdAt} + interval '30 seconds'`,
    ),
  ],
);
