/**
 * Native TaskService implementation (ADR 0051 §3, Task 19).
 *
 * This service is orchestrator-native — it is registered on the same
 * ConnectRouter as the generic passthrough, but is NEVER proxied to the
 * control plane. The web client sees one uniform generated API.
 *
 * Session status mapping (control-plane → task status):
 *   pending | created | active | idle | evacuating | evicting
 *     → "working"   (session is alive / in progress)
 *   completed
 *     → "done"      (session ran to completion)
 *   failed | dead | host_lost
 *     → "failed"    (session is unrecoverable)
 *   (unrecognised / blank)
 *     → keep task's own persisted status ("open" at create, unchanged)
 *
 * List semantics (ADR 0087):
 *   Scope, owner, and persisted-task free-text search filters run in SQL; live
 *   display-state filtering, recent-activity ordering, and pagination run after
 *   the control-plane join. Synthetic unattributed rows are the sole search
 *   exception because they have no DB representation. Filters narrow inside
 *   the caller's ability; they never widen it.
 *
 * Unattributed sessions (anti-attribution / synthetic admin rows):
 *   Control-plane sessions with NO task_session row in the orchestrator DB are
 *   surfaced as synthetic admin-only Task rows in ListTasks. Their id follows
 *   the pattern "unattributed-<sessionId>" and they carry type="chat",
 *   createdByUserId=null, title=null, status derived from session state.
 *   Members never see these rows (ability.can('read', subject('Task', {createdByUserId: null}))
 *   is false for non-admin). This design lets an admin see orphan sessions
 *   that pre-date the task model or were created outside the orchestrator.
 *
 * Anti-enumeration (GetTask / DeleteTask):
 *   A task that exists but is owned by another user returns NotFound (not
 *   PermissionDenied) so callers cannot infer whether a given task id exists.
 *   This matches the passthrough gate's convention (ADR §6).
 *
 * Compensation (createTask):
 *   If upstream CreateSession succeeds but the orchestrator DB insert fails,
 *   we delete the upstream session before rethrowing so no orphan sessions
 *   accumulate. This is a best-effort synchronous rollback (chat tasks have no
 *   DBOS; compensating delete failure is logged but not fatal).
 *
 * Injectable deps:
 *   sessions, secrets, db are injectable for tests. The real singletons are
 *   used by default. getSession (better-auth) is also injectable.
 */

import type { GetSession } from "../auth/types.ts";
import { ConnectError, Code } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import type { ConnectRouter } from "@connectrpc/connect";
import { subject } from "@casl/ability";
import { and, eq, exists, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";

import { TaskSchema, TaskService } from "../gen/engram/app/v1/task_pb.ts";
import type { Task, TaskSessionRef } from "../gen/engram/app/v1/task_pb.ts";
import type { Session } from "../gen/engram/app/v1/session_pb.ts";

import { log as rootLog } from "../log.ts";
import { abilityFor } from "../authz/ability.ts";
import { getSessionFromHeaders } from "../auth/session.ts";
import { requireUser } from "./require.ts";
import { getDb } from "../db/client.ts";
import { task as taskTable, taskSession as taskSessionTable } from "../db/schema.ts";
import {
  sessions as defaultSessions,
  images as defaultImages,
  harnessCatalog as defaultHarnessCatalog,
} from "../control-plane/client.ts";

const log = rootLog.child({ component: "task" });
import { makeUserSecretStore, type UserSecretStore } from "../db/user-secrets.ts";
import { makeProfileStore, type ProfileStore } from "../db/profiles.ts";
import { makeSessionAppStore, type SessionAppStore } from "../db/session-apps.ts";
import { makeUserIdentityStore, type UserIdentity, type UserIdentityStore } from "../db/users.ts";
import type { ImagesClient } from "./profiles.ts";
import type { CustomConnectorSource } from "../connectors/registry.ts";
import {
  makePendingToolCallStore,
  type PendingToolCallStore,
} from "../tools/pending-tool-calls.ts";
import { createTaskWithSession, type Db, type HarnessCatalogClient, type OrgSecretNameClient } from "./task-create.ts";
import { makeConnectorStore } from "../db/connectors.ts";
import type { IntegrationConnectionStore } from "../db/integration-connections.ts";
import type { ModelRouterStore } from "../db/model-routers.ts";

// Re-export ImagesClient so downstream modules (image-guard, tests) can import
// it from tasks.ts. The canonical declaration lives in rpc/profiles.ts.
export type { ImagesClient } from "./profiles.ts";
// Re-export the Drizzle DB handle so existing importers (tests) keep their
// `import type { Db } from "../rpc/tasks.ts"`. Canonical home is task-create.ts.
export type { Db } from "./task-create.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Subset of SessionService client used by TaskService. */
export interface SessionsClient {
  createSession(req: {
    requestedSessionId?: string;
    imageUri: string;
    mode: string;
    prompt?: string;
    // ADR 0051 Drip A: orchestrator-resolved harness identity env (e.g.
    // CLAUDE_CODE_OAUTH_TOKEN). The coordinator injects + persists it.
    harnessEnv?: Record<string, string>;
    // ADR 0055: profile-selected skill bundle names; the coordinator resolves
    // them to reserved-slot mounts at boot.
    selectedSkills?: string[];
    // ADR 0118: the session's apps, already resolved to public hostnames. The
    // coordinator persists them on the runtime spec (so a resume replays the
    // same addresses) and hands them to the host's egress proxy.
    apps?: Array<{ hostname: string; port: number }>;
    // ADR 0056: profile-granted "provider:action[@resource]" capabilities; the
    // coordinator binds them to the session (+ later clamps).
    capabilities?: string[];
    // ADR 0056 (B′): the per-session IntegrationPolicy the orchestrator compiled
    // from the profile's capabilities + connector config (a JSON string). The
    // coordinator persists it + resolves its secret_refs host-side.
    integrationPolicyJson?: string;
    // ADR 0062/0063: the selected harness (catalog name) the coordinator mounts
    // on dyn_0 + execs (proto CreateSessionRequest.harness). Resolved from
    // session override ?? profile ?? deployment default.
    harness?: string;
    // ADR 0107: session mode for the initial prompt (e.g. "plan"); the
    // coordinator validates it against the harness descriptor's modes.
    harnessMode?: string;
  }): Promise<{ sessionId: string; status: string; imageVersion: string; kind: string }>;
  listSessions(
    req: Record<string, never>,
  ): Promise<{ sessions: Array<{ session?: Session | undefined }> }>;
  getSession(req: { sessionId: string }): Promise<{ session?: Session | undefined }>;
  deleteSession(req: { sessionId: string }): Promise<unknown>;
}

export type { GetSession } from "../auth/types.ts";

/** Dependency bag for registerTasks — all optional, real singletons used by default. */
export interface TaskDeps {
  getSession?: GetSession;
  sessions?: SessionsClient;
  harnessCatalog?: HarnessCatalogClient;
  /** Per-user KEK-sealed session secret store (ADR 0051 Drip A). */
  secrets?: UserSecretStore;
  /** Admin-curated session profiles (ADR 0053). */
  profiles?: ProfileStore;
  /** Enabled-image catalog client (ADR 0053) — resolves image_id → image_uri. */
  images?: ImagesClient;
  /** Connector catalog (ADR 0057) — custom connectors merged with built-in seeds. */
  connectors?: CustomConnectorSource;
  /** Session-app store (ADR 0118) — reserves profile.apps hostnames at create. */
  sessionApps?: SessionAppStore;
  /** Owner identity lookup for git attribution and task read enrichment. */
  users?: UserIdentityStore;
  connections?: IntegrationConnectionStore;
  modelRouters?: ModelRouterStore;
  orgSecret?: OrgSecretNameClient;
  /** Register a session for stream-listener scanner discovery. */
  db?: Db;
  /** ADR 0107: the pending-tool-call ledger, for the awaiting_review derivation. */
  pendingCalls?: PendingToolCallStore;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Escape a literal substring for use as a PostgreSQL LIKE/ILIKE pattern. */
export function searchPattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, "\\$&")}%`;
}

/**
 * Map a control-plane session status string to a task status string.
 *
 * Session status ∈ { pending, queued, created, active, unreachable, parked,
 *                    idle, evacuating, evicting, completed, failed, dead,
 *                    host_lost }
 *
 * Mapping (documented in module JSDoc above):
 *   pending | queued | created | active | unreachable | parked | idle |
 *     evacuating | evicting → working
 *   completed → done
 *   failed | dead | host_lost → failed
 *   (anything else) → null (caller keeps persisted task status)
 */
function sessionStatusToTaskStatus(sessionStatus: string): string | null {
  switch (sessionStatus) {
    case "pending":
    // Queued = waiting FIFO for capacity (ADR 0048) — in progress, not open.
    case "queued":
    case "created":
    case "active":
    // Unreachable = mid-recovery (ADR 0091) — the next prompt/resume
    // restores from checkpoint; the task is still being worked.
    case "unreachable":
    case "parked":
    case "idle":
    case "evacuating":
    case "evicting":
      return "working";
    case "completed":
      return "done";
    case "failed":
    case "dead":
    case "host_lost":
      return "failed";
    default:
      return null;
  }
}

/** Max length (code points) of a user-set sticky custom title. */
const CUSTOM_TITLE_MAX_CHARS = 200;

/** The task-title columns the effective-title derivation reads. */
export interface TitleRow {
  title: string | null;
  suggestedTitle: string | null;
  customTitle: string | null;
}

/**
 * The effective display title, in precedence order:
 *   1. `custom_title` — the user's sticky rename (harness suggestions never
 *      override it);
 *   2. the freshest harness suggestion — the LIVE session value if the session
 *      is still up, else the persisted `suggested_title` snapshot (so an old
 *      chat keeps its nice title after its session is GC'd);
 *   3. `title` — the truncated-prompt default.
 * `null` when nothing is set (a brand-new task with no prompt).
 */
export function effectiveTitle(
  row: TitleRow,
  liveSuggested: string | null | undefined,
): string | null {
  return row.customTitle ?? liveSuggested ?? row.suggestedTitle ?? row.title ?? null;
}

/**
 * Build a proto Task from a DB row + a map of sessionId → live Session.
 * The sessionMap may be empty (no upstream session found → session field unset).
 * The identityMap is a best-effort directory join keyed by createdByUserId.
 *
 * `snapshots` (optional): the opportunistic-snapshot sink. When the primary
 * session's LIVE `suggested_title` differs from the persisted snapshot, we push
 * `{taskId, suggestedTitle}` so the caller can fire-and-forget the write —
 * keeping the snapshot fresh (and durable past session GC) off the read path
 * the orchestrator already performs. Only pushed on an actual change, so steady
 * state produces no writes.
 */
/** One `task_session` row, as the read paths carry it. `createdAt` is the
 *  tiebreak that makes the primary choice stable across requests. */
interface SessionRef {
  sessionId: string;
  role: string | null;
  profileId: string | null;
  createdAt?: Date;
}

/**
 * Put the ref that REPRESENTS the task first.
 *
 * `task.sessions[0]` is the primary session everywhere downstream — the state
 * filter, the band, the activity clock, and the row the web draws. The refs
 * query has no ORDER BY, so without this the representative is whatever
 * Postgres happened to return first.
 *
 * That is not hypothetical on a multi-session task. A PR review keeps its
 * `finder` ref after the finder session is torn down, then adds a live
 * `verifier` ref to the SAME task. Lead with the finder and the task reports
 * `dead` while it is actively reviewing — and lands in a Finished band that is
 * collapsed by default, so a running review vanishes from the rail.
 *
 * The order of preference: the ref explicitly marked `primary`, then any ref
 * whose session is still live, then the newest ref. The last step is what makes
 * the result stable rather than merely usually-right — every task ends up with
 * the same representative on every request.
 */
function orderByPrimary(
  refs: readonly SessionRef[],
  sessionMap: Map<string, Session>,
): SessionRef[] {
  const rank = (ref: SessionRef): number => {
    if (ref.role === "primary") return 0;
    if (sessionMap.has(ref.sessionId)) return 1;
    return 2;
  };
  return [...refs].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0) ||
      a.sessionId.localeCompare(b.sessionId),
  );
}

function buildTask(
  row: {
    id: string;
    type: string;
    title: string | null;
    suggestedTitle: string | null;
    customTitle: string | null;
    status: string;
    createdByUserId: string | null;
    source: unknown;
    createdAt: Date;
    harness: string | null;
    modelRouter: string | null;
    model: string | null;
    effort: string | null;
    parentTaskId: string | null;
    rootTaskId: string | null;
    localTaskName: string | null;
    canonicalTaskName: string | null;
    spawningSessionId: string | null;
    launchPolicy?: import("../db/schema.ts").TaskLaunchPolicy | null;
  },
  sessionRefs: readonly SessionRef[],
  sessionMap: Map<string, Session>,
  profileMap: Map<
    string,
    {
      id: string;
      name: string;
      icon: string;
      archived: boolean;
      imageUri: string;
      skills: string[];
    }
  >,
  identityMap: Map<string, UserIdentity>,
  snapshots?: Array<{ taskId: string; suggestedTitle: string }>,
  awaitingSessionIds?: ReadonlySet<string>,
): Task {
  // Derive status + the live harness title from the primary session (if available).
  let status = row.status;
  const ordered = orderByPrimary(sessionRefs, sessionMap);
  const primaryRef = ordered[0];
  const primarySession = primaryRef ? sessionMap.get(primaryRef.sessionId) : undefined;
  if (primarySession) {
    const mapped = sessionStatusToTaskStatus(primarySession.status);
    // A child task projects the latest RUN result onto its row. Its session
    // remains active or idle after one run so it can accept another message;
    // those lifecycle states must not erase done/open. Terminal session states
    // still win. Root tasks keep their existing lifecycle-derived display.
    if (mapped !== null && (row.type !== "subsession" || mapped !== "working")) {
      status = mapped;
    }
    // ADR 0107: a live session parked on an unsubmitted session-handled tool
    // call (a plan awaiting review, an unanswered question) is WAITING ON THE
    // USER — the contracted `awaiting_review` status, derived at read time
    // like the rest (the row status stays untouched).
    if (mapped === "working" && awaitingSessionIds?.has(primaryRef!.sessionId)) {
      status = "awaiting_review";
    }
  }
  const liveSuggested = primarySession?.suggestedTitle;

  // Opportunistic snapshot: the coordinator holds the freshest harness title on
  // the live session; mirror it onto the task row (only when it actually
  // changed) so it survives the session's eventual GC.
  if (
    row.type !== "subsession" &&
    snapshots != null &&
    liveSuggested != null &&
    liveSuggested !== "" &&
    liveSuggested !== row.suggestedTitle
  ) {
    snapshots.push({ taskId: row.id, suggestedTitle: liveSuggested });
  }

  // A child's local task name is its identity inside the tree. Do not replace
  // it with a harness or model suggestion from the first prompt.
  const title =
    row.type === "subsession"
      ? (row.localTaskName ?? row.title)
      : effectiveTitle(row, liveSuggested);
  const creator = row.createdByUserId != null ? identityMap.get(row.createdByUserId) : undefined;

  // ORDERED, so `sessions[0]` is the primary for every consumer — the state
  // filter, the band, the activity clock, and the web row.
  const sessions: TaskSessionRef[] = ordered.map((ref) => {
    const liveSession = sessionMap.get(ref.sessionId);
    const snap = ref.profileId != null ? profileMap.get(ref.profileId) : undefined;
    return {
      sessionId: ref.sessionId,
      ...(ref.role != null ? { role: ref.role } : {}),
      ...(liveSession != null ? { session: liveSession } : {}),
      ...(snap != null ? { profile: snap } : {}),
    } as TaskSessionRef;
  });

  const policy = row.launchPolicy;
  const mcpIntegrations = [];
  if (policy?.mcpServersJson) {
    const servers: {name:string}[] = JSON.parse(policy.mcpServersJson);
    for (const {name} of servers) {
      for (const connection of policy.integrationConnections) {
        if (connection.provider !== name) continue;
        const powers = connection.mcpPowers ?? policy.integrationGrants
          .filter(g => g.connectionId === connection.id && g.surface !== "cli")
          .map(g => g.operation);
        if (!powers.length) continue;
        mcpIntegrations.push({
          name, powers, connectionName: connection.displayName,
          credentialScope: connection.mcpBinding?.ownerKind ?? "",
          method: connection.mcpBinding?.method ?? "",
        });
      }
    }
  }
  return create(TaskSchema, {
    mcpIntegrations,
    id: row.id,
    type: row.type,
    ...(title != null ? { title } : {}),
    titleIsCustom: row.customTitle != null,
    status,
    ...(row.createdByUserId != null ? { createdByUserId: row.createdByUserId } : {}),
    ...(row.createdByUserId != null && creator != null
      ? {
          createdBy: {
            id: row.createdByUserId,
            name: creator.name,
            email: creator.email,
          },
        }
      : {}),
    sourceJson: JSON.stringify(row.source ?? {}),
    sessions,
    createdAt: row.createdAt.toISOString(),
    // ADR 0063 B2 echo: the effective selection persisted at create time.
    // Null on rows that pre-date the columns → unset on the wire.
    ...(row.harness != null ? { harness: row.harness } : {}),
    ...(row.modelRouter != null ? { modelRouter: row.modelRouter } : {}),
    ...(row.model != null ? { model: row.model } : {}),
    ...(row.effort != null ? { effort: row.effort } : {}),
    ...(row.parentTaskId != null ? { parentTaskId: row.parentTaskId } : {}),
    ...(row.rootTaskId != null ? { rootTaskId: row.rootTaskId } : {}),
    ...(row.localTaskName != null ? { localTaskName: row.localTaskName } : {}),
    ...(row.canonicalTaskName != null ? { canonicalTaskName: row.canonicalTaskName } : {}),
    ...(row.spawningSessionId != null ? { spawningSessionId: row.spawningSessionId } : {}),
    descendants: [],
  });
}

/**
 * Fire-and-forget the opportunistic `suggested_title` snapshot writes buildTask
 * collected. Best-effort: a failure only means the display title lags the live
 * session; never blocks or fails the read.
 */
function persistTitleSnapshots(
  db: Db,
  updates: Array<{ taskId: string; suggestedTitle: string }>,
): void {
  if (updates.length === 0) return;
  void Promise.all(
    updates.map((u) =>
      db
        .update(taskTable)
        .set({ suggestedTitle: u.suggestedTitle })
        .where(eq(taskTable.id, u.taskId)),
    ),
  ).catch((err) => {
    log.warn({ err }, "task-title snapshot write failed (continuing)");
  });
}

/**
 * Build a synthetic admin-only Task row for an unattributed control-plane
 * session (a session with no matching task_session row).
 *
 * id: "unattributed-<sessionId>"
 * type: "chat"
 * createdByUserId: null (unset)
 * title: null (unset)
 * status: derived from session state
 * sessions: single TaskSessionRef with role "primary"
 * createdAt: session.createdAt
 */
/** ADR 0107: best-effort fetch of the sessions waiting on the user — the
 *  attention affordance must never break the task list. */
async function fetchAwaitingSessionIds(
  pendingCalls: PendingToolCallStore,
): Promise<ReadonlySet<string>> {
  try {
    return new Set(await pendingCalls.listSessionIdsWithPendingSessionCalls());
  } catch {
    return new Set();
  }
}

function buildUnattributedTask(sess: Session): Task {
  const status = sessionStatusToTaskStatus(sess.status) ?? "open";
  return {
    id: `unattributed-${sess.id}`,
    type: "chat",
    status,
    sourceJson: "{}",
    sessions: [{ sessionId: sess.id, role: "primary", session: sess } as TaskSessionRef],
    createdAt: sess.createdAt,
  } as Task;
}

/**
 * The task list's ordering key: when this task was last DOING something,
 * newest first.
 *
 * Reads `session.lastEventAt` — the coordinator's activity clock, bumped on
 * every session-event append — NOT `lastActiveAt`, which only moves on a
 * state transition. `lastActiveAt` is the wrong key here twice over: it
 * freezes at the instant a session went Active, so a session working for
 * hours sinks down the list, and it is re-stamped by the Active → Evicting
 * flip, so an idle-evicted session jumps to the top. The eviction scanner
 * depends on that staleness for its idempotency key, so the fix is to read a
 * different clock, not to bump `lastActiveAt` more often.
 *
 * Falls back to `lastActiveAt`, then to the task's own `createdAt`:
 * `lastEventAt` is unset for rows predating migration 0068 and for a session
 * that has not emitted an event yet, and a task with no session at all has
 * neither.
 */
/**
 * The band a task sorts into, ahead of its activity clock.
 *
 * The list is paged, so ordering by activity alone makes "what is running" a
 * property of which page you fetched: an org whose tasks are 90% finished (the
 * steady state — work ends, history accumulates) buries its two live tasks
 * somewhere in page four. Banding first means page one holds everything that
 * needs a person, then everything working, then everything asleep, and history
 * fills whatever room is left and pages on from there.
 *
 * The web rail draws these same bands as headers (`useRailSessions.RailBand`).
 * The two lists must agree — keep them in lockstep.
 */
const BAND_RANK: Record<string, number> = {
  // Asleep: a snapshot (`idle`) or a paused VM (`parked`).
  parked: 2,
  idle: 2,
  // Over.
  host_lost: 3,
  completed: 3,
  failed: 3,
  dead: 3,
};

function taskBandRank(task: Task, available: boolean): number {
  // Waiting on the user, whatever its sandbox is doing (ADR 0107). This one
  // survives an outage: it is our own task row, not the control plane's.
  if (task.status === "awaiting_review") return 0;
  // Everything else is live work — including the states where the platform is
  // moving the sandbox around (evacuating, evicting, unreachable).
  return BAND_RANK[displayState(task, available)] ?? 1;
}

/** No live state for this task, and no honest guess available. Never a real
 *  `SessionState` — nothing bands, filters, or renders it as a lifecycle. */
export const UNKNOWN_STATE = "unknown";

/**
 * The session state the UI shows for a task.
 *
 * Absence of a session means two different things, and conflating them is a
 * bug we have already shipped once in each direction:
 *
 *   - `available` — the control plane answered, and this session was not in the
 *     reply. `ListSessions` is backed by `list_active_sessions`, which returns
 *     the reserving states plus `idle` and deliberately drops `host_lost` and
 *     every terminal row. So the sandbox is gone: `dead`. NOT `pending`, which
 *     would claim a task reaped months ago is about to start.
 *   - `!available` — the control plane did not answer at all, so EVERY session
 *     is absent. Calling them dead would bury a whole account's live work in
 *     the collapsed Finished band on one failed request. We know nothing:
 *     `UNKNOWN_STATE`.
 *
 * A task with no session reference at all is genuinely `pending` either way —
 * nothing has been created for it yet, which is a fact about our own rows.
 */
export function displayState(task: Task, available = true): string {
  const ref = task.sessions[0];
  if (!ref) return "pending";
  if (ref.session) return ref.session.status;
  return available ? "dead" : UNKNOWN_STATE;
}

export function taskActivityAt(task: Task): number {
  const session = task.sessions[0]?.session;
  const at = session?.lastEventAt ?? session?.lastActiveAt ?? task.createdAt;
  const parsed = Date.parse(at);
  // A malformed timestamp must not poison the comparator into returning NaN
  // (which makes Array.sort's ordering arbitrary for EVERY pair it touches,
  // not just this row). Sink the bad row instead.
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Resolve { profileId } → snapshot for the given refs (one images call + one profile query). */
export async function buildProfileMap(
  refs: Array<{ profileId: string | null }>,
  profiles: ProfileStore,
  imagesClient: ImagesClient,
): Promise<
  Map<
    string,
    {
      id: string;
      name: string;
      icon: string;
      archived: boolean;
      imageUri: string;
      skills: string[];
    }
  >
> {
  const ids = [...new Set(refs.map((r) => r.profileId).filter((x): x is string => x != null))];
  const out = new Map<
    string,
    {
      id: string;
      name: string;
      icon: string;
      archived: boolean;
      imageUri: string;
      skills: string[];
    }
  >();
  if (ids.length === 0) return out;
  // The image catalog lives on the control plane and may be transiently
  // unavailable. Reads must stay best-effort: a catalog failure must not take
  // down ListTasks/GetTask — the profile snapshot is still returned and only
  // imageUri degrades to "". The profile store is the orchestrator's own DB, so
  // its failure remains a hard error.
  const catalogPromise = imagesClient
    .listEnabledImages({})
    .then((catalog) => new Map(catalog.images.map((i) => [i.id, i.imageUri])))
    .catch(() => new Map<string, string>());
  const [rows, uriById] = await Promise.all([profiles.getByIds(ids), catalogPromise]);
  for (const p of rows) {
    out.set(p.id, {
      id: p.id,
      name: p.name,
      icon: p.icon,
      archived: p.deletedAt != null,
      imageUri: uriById.get(p.imageId) ?? "",
      // ADR 0064: carry the profile's skills so the web can gate optional
      // session capabilities (the BROWSER tab) off the snapshot it already
      // fetches — no separate capability call.
      skills: p.skills,
    });
  }
  return out;
}

/**
 * Fetch live session state for a set of task_session refs, concurrently.
 * Best-effort per session: an upstream session that is gone is omitted
 * from the map (the persisted task state stays visible). Replaces the
 * serial per-ref loop — one control-plane round trip of wall time
 * instead of N.
 */
async function fetchSessionMap(
  refs: Array<{ sessionId: string }>,
  sessionsClient: SessionsClient,
): Promise<Map<string, Session>> {
  const sessionMap = new Map<string, Session>();
  await Promise.all(
    refs.map(async (ref) => {
      try {
        const resp = await sessionsClient.getSession({ sessionId: ref.sessionId });
        if (resp.session) {
          sessionMap.set(ref.sessionId, resp.session);
        }
      } catch {
        // Best-effort: upstream session may be gone; omit from map.
      }
    }),
  );
  return sessionMap;
}

// ---------------------------------------------------------------------------
// Core loader
// ---------------------------------------------------------------------------

/**
 * Load a single task by id, joining with live session state.
 * Returns the Task proto or throws NotFound.
 */
async function loadTask(
  taskId: string,
  db: Db,
  sessionsClient: SessionsClient,
  profiles: ProfileStore,
  imagesClient: ImagesClient,
  users: UserIdentityStore,
  // REQUIRED on purpose: a defaulted store here silently bypassed the injected
  // one (#942's default-param trap).
  pendingCalls: PendingToolCallStore,
): Promise<Task> {
  const db_ = db;

  // Fetch task row.
  const taskRows = await db_.select().from(taskTable).where(eq(taskTable.id, taskId)).limit(1);

  if (taskRows.length === 0) {
    throw new ConnectError("not found", Code.NotFound);
  }
  const taskRow = taskRows[0]!;

  // Fetch task_session rows.
  const sessionRefRows = await db_
    .select()
    .from(taskSessionTable)
    .where(eq(taskSessionTable.taskId, taskId));

  const [sessionMap, profileMap, identityMap, awaitingSessionIds] = await Promise.all([
    fetchSessionMap(sessionRefRows, sessionsClient),
    buildProfileMap(sessionRefRows, profiles, imagesClient),
    users.getIdentities(taskRow.createdByUserId != null ? [taskRow.createdByUserId] : []),
    fetchAwaitingSessionIds(pendingCalls),
  ]);
  const snapshots: Array<{ taskId: string; suggestedTitle: string }> = [];
  const task = buildTask(
    taskRow,
    sessionRefRows,
    sessionMap,
    profileMap,
    identityMap,
    snapshots,
    awaitingSessionIds,
  );
  const rootTaskId = taskRow.rootTaskId ?? taskRow.id;
  const treeRows = await db_.select().from(taskTable).where(eq(taskTable.rootTaskId, rootTaskId));
  const childIds = new Set<string>();
  let frontier = new Set([taskId]);
  while (frontier.size > 0) {
    const next = new Set<string>();
    for (const row of treeRows) {
      if (row.parentTaskId != null && frontier.has(row.parentTaskId) && !childIds.has(row.id)) {
        childIds.add(row.id);
        next.add(row.id);
      }
    }
    frontier = next;
  }
  if (childIds.size > 0) {
    const descendantRows = treeRows.filter((row) => childIds.has(row.id));
    const descendantRefs = await db_
      .select()
      .from(taskSessionTable)
      .where(inArray(taskSessionTable.taskId, [...childIds]));
    const [descendantSessionMap, descendantProfileMap, descendantIdentityMap] = await Promise.all([
      fetchSessionMap(descendantRefs, sessionsClient),
      buildProfileMap(descendantRefs, profiles, imagesClient),
      users.getIdentities([...new Set(descendantRows.flatMap((row) => row.createdByUserId ?? []))]),
    ]);
    task.descendants = descendantRows
      .map((row) =>
        buildTask(
          row,
          descendantRefs.filter((ref) => ref.taskId === row.id),
          descendantSessionMap,
          descendantProfileMap,
          descendantIdentityMap,
          snapshots,
          awaitingSessionIds,
        ),
      )
      .sort((left, right) =>
        (left.canonicalTaskName ?? "").localeCompare(right.canonicalTaskName ?? ""),
      );
  }
  persistTitleSnapshots(db_, snapshots);
  return task;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Register the native TaskService on the ConnectRouter.
 *
 * All deps are injectable for tests; real singletons are used when omitted.
 */
export function registerTasks(router: ConnectRouter, deps?: TaskDeps): void {
  const getSession: GetSession = deps?.getSession ?? getSessionFromHeaders;

  const sessionsClient: SessionsClient =
    deps?.sessions ?? defaultSessions;
  const getDbFn = (): Db => deps?.db ?? getDb();
  // The secret store defaults to a Drizzle store over the same DB. Resolved
  // lazily so importing this module does not require a DB at import time.
  const resolveSecrets = (): UserSecretStore => deps?.secrets ?? makeUserSecretStore(getDbFn());
  const profiles: ProfileStore = deps?.profiles ?? makeProfileStore(getDbFn());
  // Lazy (like resolveSecrets): touch getDb() only when createTask actually runs,
  // so registering without a DB (the auth/validation tests) doesn't throw.
  const resolveSessionApps = (): SessionAppStore =>
    deps?.sessionApps ?? makeSessionAppStore(getDbFn());
  // Lazy like the other DB-backed stores: registration itself must not require
  // a configured database.
  const resolveUsers = (): UserIdentityStore => deps?.users ?? makeUserIdentityStore(getDbFn());
  const imagesClient: ImagesClient = deps?.images ?? defaultImages;
  // Lazy like the other DB-backed stores (ADR 0107 attention derivation).
  let pendingCallsStoreMemo: PendingToolCallStore | undefined;
  const pendingCallsStore = {
    listSessionIdsWithPendingSessionCalls: () => {
      pendingCallsStoreMemo ??= deps?.pendingCalls ?? makePendingToolCallStore();
      return pendingCallsStoreMemo.listSessionIdsWithPendingSessionCalls();
    },
  } as PendingToolCallStore;
  const harnessCatalogClient: HarnessCatalogClient =
    deps?.harnessCatalog ?? defaultHarnessCatalog;
  // Lazy default (see profiles.ts): touch getDb() only when a handler reads
  // connectors, so registering without a DB doesn't throw.
  const connectors: CustomConnectorSource = deps?.connectors ?? {
    list: () => makeConnectorStore(getDbFn()).list(),
  };

  router.service(TaskService, {
    // -------------------------------------------------------------------------
    // CreateTask
    // -------------------------------------------------------------------------
    async createTask(req, ctx) {
      const user = await requireUser(ctx, getSession);
      const ability = abilityFor(user);

      if (req.type !== "chat") {
        throw new ConnectError("only chat tasks exist yet", Code.InvalidArgument);
      }
      if (!ability.can("create", "Task")) {
        throw new ConnectError("forbidden", Code.PermissionDenied);
      }
      if (!req.profileId) {
        throw new ConnectError("profile_id is required", Code.InvalidArgument);
      }

      // Create the task + its primary session via the shared primitive — the
      // SAME path the external-trigger ThreadControlPlane uses (ADR 0060), so a
      // UI chat task and a triggered session share one privilege/compensation
      // path. Throws NotFound (profile missing/archived) or FailedPrecondition
      // (image disabled); compensates the orphan session on a DB failure.
      const { taskId } = await createTaskWithSession(
        {
          profiles,
          images: imagesClient,
          connectors,
          harnessCatalog: harnessCatalogClient,
          sessions: sessionsClient,
          secrets: resolveSecrets(),
          sessionApps: resolveSessionApps(),
          users: resolveUsers(),
          ...(deps?.connections ? { connections: deps.connections } : {}),
          ...(deps?.modelRouters ? { modelRouters: deps.modelRouters } : {}),
          ...(deps?.orgSecret ? { orgSecret: deps.orgSecret } : {}),
          db: getDbFn(),
        },
        {
          type: "chat",
          ownerUserId: user.id,
          // A service-account creator (API key, e.g. CI) has no per-user
          // harness token — compile the org-credential path (ADR 0063 B4)
          // even though the task type is "chat".
          ownerIsServiceAccount: user.serviceAccount,
          ownerIsAdmin: user.role === "admin",
          profileId: req.profileId,
          title: req.title ?? null,
          ...(req.prompt != null ? { prompt: req.prompt } : {}),
          ...(req.deferInitialPrompt ? { deferInitialPrompt: true } : {}),
          ...(req.harness != null ? { harness: req.harness } : {}),
          ...(req.model != null ? { model: req.model } : {}),
          ...(req.modelRouter != null ? { modelRouter: req.modelRouter } : {}),
          ...(req.effort != null ? { effort: req.effort } : {}),
          ...(req.harnessMode != null ? { harnessMode: req.harnessMode } : {}),
        },
      );

      const loaded = await loadTask(
        taskId,
        getDbFn(),
        sessionsClient,
        profiles,
        imagesClient,
        resolveUsers(),
        pendingCallsStore,
      );
      return { task: loaded };
    },

    // -------------------------------------------------------------------------
    // ListTasks
    // -------------------------------------------------------------------------
    async listTasks(req, ctx) {
      const user = await requireUser(ctx, getSession);
      const ability = abilityFor(user);
      const isAdmin = user.role === "admin";
      const db = getDbFn();

      if (req.scope !== "" && req.scope !== "mine" && req.scope !== "all") {
        throw new ConnectError("invalid scope", Code.InvalidArgument);
      }
      if (req.scope === "all" && !isAdmin) {
        throw new ConnectError("forbidden", Code.PermissionDenied);
      }

      const mineOnly = req.scope === "mine" || (req.scope === "" && !isAdmin);
      const q = req.search.trim();
      const taskConditions: SQL[] = [];
      if (mineOnly) {
        taskConditions.push(eq(taskTable.createdByUserId, user.id));
      }
      const owners = req.createdByUserIds;
      if (owners.length > 0) {
        const ownerConds: SQL[] = [];
        const ownerIds = owners.filter((owner) => owner !== "system");
        if (ownerIds.length > 0) {
          ownerConds.push(inArray(taskTable.createdByUserId, ownerIds));
        }
        if (owners.includes("system")) {
          ownerConds.push(isNull(taskTable.createdByUserId));
        }
        const ownerCondition = or(...ownerConds);
        if (ownerCondition) {
          taskConditions.push(ownerCondition);
        }
      }
      if (q !== "") {
        const pattern = searchPattern(q);
        // Title matching covers every PERSISTED tier of the display title —
        // custom rename, persisted harness suggestion, and the truncated-prompt
        // default. Only a LIVE suggestion not yet echoed to suggested_title
        // (effectiveTitle joins it from the session) is invisible to this SQL;
        // searching that would mean re-running search post-join. Deferred —
        // the echo closes the gap at the next persist.
        const searchCondition = or(
          ilike(taskTable.customTitle, pattern),
          ilike(taskTable.suggestedTitle, pattern),
          ilike(taskTable.title, pattern),
          ilike(taskTable.id, pattern),
          exists(
            db
              .select({ taskId: taskSessionTable.taskId })
              .from(taskSessionTable)
              .where(
                and(
                  eq(taskSessionTable.taskId, taskTable.id),
                  ilike(taskSessionTable.sessionId, pattern),
                ),
              ),
          ),
        );
        if (searchCondition) {
          taskConditions.push(searchCondition);
        }
      }

      const taskQuery = db.select().from(taskTable);
      const queriedTaskRows =
        taskConditions.length > 0 ? await taskQuery.where(and(...taskConditions)) : await taskQuery;
      // Child tasks are rendered under their root task and do not occupy the
      // top-level task list (ADR 0113). Keep this final guard even when a
      // caller supplies no SQL filters.
      const taskRows = queriedTaskRows.filter((row) => row.parentTaskId == null);
      const creatorIds = [
        ...new Set(
          taskRows.map((row) => row.createdByUserId).filter((id): id is string => id != null),
        ),
      ];
      const identityMap = await resolveUsers().getIdentities(creatorIds);

      const taskIds = taskRows.map((row) => row.id);
      const sessionRefRows = mineOnly
        ? taskIds.length > 0
          ? await db
              .select()
              .from(taskSessionTable)
              .where(inArray(taskSessionTable.taskId, taskIds))
          : []
        : await db.select().from(taskSessionTable);

      // Group session refs by taskId.
      const refsByTaskId = new Map<string, SessionRef[]>();
      for (const ref of sessionRefRows) {
        const existing = refsByTaskId.get(ref.taskId) ?? [];
        existing.push({
          sessionId: ref.sessionId,
          role: ref.role,
          profileId: ref.profileId,
          createdAt: ref.createdAt,
        });
        refsByTaskId.set(ref.taskId, existing);
      }

      // Resolve profile snapshots once for all refs (one images call + one profile query).
      const profileMap = await buildProfileMap(sessionRefRows, profiles, imagesClient);

      // Collect all known sessionIds from task_session table.
      const knownSessionIds = new Set(sessionRefRows.map((r) => r.sessionId));

      // Fetch all live sessions from control plane once.
      // `sessionStateUnavailable` is the whole point of the try/catch: serving
      // a task list with no live state is a graceful degrade, but only if the
      // client is TOLD the state is missing. Silently treating an empty reply
      // as "every session was collected" turns one failed request into a whole
      // account of dead tasks.
      let allSessions: Session[] = [];
      let sessionStateUnavailable = false;
      try {
        const resp = await sessionsClient.listSessions({});
        allSessions = resp.sessions
          .map((item) => item.session)
          .filter((s): s is Session => s != null);
      } catch {
        allSessions = [];
        sessionStateUnavailable = true;
      }

      // Build a map of sessionId → Session for join lookups.
      const sessionMap = new Map<string, Session>();
      for (const sess of allSessions) {
        sessionMap.set(sess.id, sess);
      }

      // ADR 0107: sessions parked on an unsubmitted session-handled call.
      const awaitingSessionIds = await fetchAwaitingSessionIds(pendingCallsStore);

      // Filter task rows by ability (belt-and-braces under SQL scoping).
      const visibleTasks: Task[] = [];
      const snapshots: Array<{ taskId: string; suggestedTitle: string }> = [];
      for (const row of taskRows) {
        if (!ability.can("read", subject("Task", { createdByUserId: row.createdByUserId }))) {
          continue;
        }
        const refs = refsByTaskId.get(row.id) ?? [];
        visibleTasks.push(
          buildTask(row, refs, sessionMap, profileMap, identityMap, snapshots, awaitingSessionIds),
        );
      }
      // Fire-and-forget the freshest harness titles onto the task rows (only
      // the ones that changed) so the list keeps them past session GC.
      persistTitleSnapshots(db, snapshots);

      // Fleet-wide views surface unattributed sessions unless the owner filter
      // excludes system-owned rows. These synthetic rows have no DB
      // representation, so they are the sole exception to SQL-backed search.
      if (!mineOnly && (owners.length === 0 || owners.includes("system"))) {
        const syntheticSearch = q.toLowerCase();
        for (const sess of allSessions) {
          if (knownSessionIds.has(sess.id)) continue;
          if (
            syntheticSearch !== "" &&
            !`unattributed-${sess.id}`.toLowerCase().includes(syntheticSearch) &&
            !sess.id.toLowerCase().includes(syntheticSearch)
          )
            continue;
          visibleTasks.push(buildUnattributedTask(sess));
        }
      }

      let filteredTasks = visibleTasks;

      if (req.states.length > 0) {
        const states = new Set(req.states);
        filteredTasks = filteredTasks.filter((task) =>
          states.has(displayState(task, !sessionStateUnavailable)),
        );
      }

      // Recency alone made "is anything running?" a question about which page
      // you had fetched, so the default bands first. Two callers opt out: one
      // that asked for `recency` (the start screen wants the newest few
      // whatever their state), and an outage — with no live state every task
      // would rank the same, so the bands are a fiction and recency is all we
      // honestly have.
      const banded = req.order !== "recency" && !sessionStateUnavailable;
      filteredTasks.sort((a, b) =>
        banded
          ? taskBandRank(a, true) - taskBandRank(b, true) || taskActivityAt(b) - taskActivityAt(a)
          : taskActivityAt(b) - taskActivityAt(a),
      );

      const totalCount = filteredTasks.length;
      if (req.pageSize <= 0) {
        return { tasks: filteredTasks, totalCount, sessionStateUnavailable };
      }

      const pageSize = Math.min(req.pageSize, 1000);
      const page = Math.max(1, req.page || 1);
      const offset = (page - 1) * pageSize;
      return {
        tasks: filteredTasks.slice(offset, offset + pageSize),
        totalCount,
        sessionStateUnavailable,
      };
    },

    // -------------------------------------------------------------------------
    // GetTask
    // -------------------------------------------------------------------------
    async getTask(req, ctx) {
      const user = await requireUser(ctx, getSession);
      const ability = abilityFor(user);
      const db = getDbFn();

      if ((req.taskId ? 1 : 0) + (req.sessionId ? 1 : 0) !== 1) {
        throw new ConnectError("supply exactly one of task_id or session_id", Code.InvalidArgument);
      }

      let taskId = req.taskId;
      if (req.sessionId) {
        // Resolve by ANY binding, preferring "primary" for determinism: the
        // role is a descriptive label, not part of the session→task identity
        // (an automation's create_session block may bind role "pm" — the
        // Tenant Inspector PM — and its session page must still find its
        // task tree; the primary-only filter silently dropped the whole
        // task context for every non-primary role).
        const refs = await db
          .select({ taskId: taskSessionTable.taskId, role: taskSessionTable.role })
          .from(taskSessionTable)
          .where(eq(taskSessionTable.sessionId, req.sessionId))
          .orderBy(sql`case when ${taskSessionTable.role} = 'primary' then 0 else 1 end`)
          .limit(1);
        taskId = refs[0]?.taskId ?? "";
      }

      // Fetch task row.
      const taskRows = await db
        .select()
        .from(taskTable)
        .where(eq(taskTable.id, taskId))
        .limit(1);

      if (taskRows.length === 0) {
        // Not found — return NotFound (no enumeration leak).
        throw new ConnectError("not found", Code.NotFound);
      }
      const taskRow = taskRows[0]!;

      // Anti-enumeration: task exists but is owned by someone else → NotFound.
      if (!ability.can("read", subject("Task", { createdByUserId: taskRow.createdByUserId }))) {
        throw new ConnectError("not found", Code.NotFound);
      }

      const loaded = await loadTask(
        taskId,
        db,
        sessionsClient,
        profiles,
        imagesClient,
        resolveUsers(),
        pendingCallsStore,
      );
      return { task: loaded };
    },

    // -------------------------------------------------------------------------
    // DeleteTask
    // -------------------------------------------------------------------------
    async deleteTask(req, ctx) {
      const user = await requireUser(ctx, getSession);
      const ability = abilityFor(user);
      const db = getDbFn();

      // Fetch task row.
      const taskRows = await db
        .select()
        .from(taskTable)
        .where(eq(taskTable.id, req.taskId))
        .limit(1);

      if (taskRows.length === 0) {
        // Not found — return NotFound (no enumeration leak).
        throw new ConnectError("not found", Code.NotFound);
      }
      const taskRow = taskRows[0]!;

      // Anti-enumeration: task exists but is owned by someone else → NotFound.
      if (!ability.can("delete", subject("Task", { createdByUserId: taskRow.createdByUserId }))) {
        throw new ConnectError("not found", Code.NotFound);
      }

      const taskIdsToDelete =
        taskRow.parentTaskId == null
          ? (
              await db
                .select({ id: taskTable.id })
                .from(taskTable)
                .where(eq(taskTable.rootTaskId, taskRow.rootTaskId ?? taskRow.id))
            ).map((row) => row.id)
          : [taskRow.id];

      // Root deletion tears down the full tree. Deleting one child touches
      // only that child (ADR 0113).
      const sessionRefRows = await db
        .select()
        .from(taskSessionTable)
        .where(inArray(taskSessionTable.taskId, taskIdsToDelete));

      // Delete each upstream session. Best-effort: log failures but don't abort.
      for (const ref of sessionRefRows) {
        try {
          await sessionsClient.deleteSession({ sessionId: ref.sessionId });
        } catch (err) {
          console.error(
            `[TaskService] deleteTask: failed to delete upstream session ${ref.sessionId}`,
            err,
          );
        }
        // ADR 0118: `session_app.session_id` is a logical cross-tier reference
        // with no foreign key, so nothing cascades — the rows have to go
        // explicitly or they outlive their session and hold their hostnames
        // forever. (ADR 0064's `port_exposure` had this leak and no sweep.)
        try {
          await resolveSessionApps().deleteBySession(ref.sessionId);
        } catch (err) {
          console.error(
            `[TaskService] deleteTask: failed to delete session apps for ${ref.sessionId}`,
            err,
          );
        }
      }

      // Delete children before their root. The task IDs are logical links so
      // control-plane teardown remains explicit and observable.
      if (taskIdsToDelete.length > 1) {
        const descendantIds = taskIdsToDelete.filter((id) => id !== req.taskId);
        await db.delete(taskTable).where(inArray(taskTable.id, descendantIds));
      }
      await db.delete(taskTable).where(eq(taskTable.id, req.taskId));

      return {};
    },

    // -------------------------------------------------------------------------
    // UpdateTask — rename (present title) or reset-to-auto (absent title).
    // -------------------------------------------------------------------------
    async updateTask(req, ctx) {
      const user = await requireUser(ctx, getSession);
      const ability = abilityFor(user);
      const db = getDbFn();

      // Fetch task row.
      const taskRows = await db
        .select()
        .from(taskTable)
        .where(eq(taskTable.id, req.taskId))
        .limit(1);

      if (taskRows.length === 0) {
        // Not found — return NotFound (no enumeration leak).
        throw new ConnectError("not found", Code.NotFound);
      }
      const taskRow = taskRows[0]!;

      // Owner or admin only. Anti-enumeration: a task owned by someone else
      // returns NotFound, not PermissionDenied. Renaming is a `manage` verb —
      // granted on owned Tasks and, via `manage:all`, to admins (the `Actions`
      // union has no distinct "update"; `manage` is the capability owners hold).
      if (!ability.can("manage", subject("Task", { createdByUserId: taskRow.createdByUserId }))) {
        throw new ConnectError("not found", Code.NotFound);
      }

      // Present `title` ⇒ set the STICKY custom title (harness suggestions no
      // longer override it). Absent ⇒ clear it (reset), so the effective title
      // falls back to the freshest harness suggestion, then the truncated
      // prompt. A blank/whitespace title is rejected — clearing is done by
      // omitting the field, never by sending "".
      let customTitle: string | null;
      if (req.title !== undefined) {
        const trimmed = req.title.trim();
        if (trimmed === "") {
          throw new ConnectError(
            "title must not be blank — omit it to reset to the auto title",
            Code.InvalidArgument,
          );
        }
        if ([...trimmed].length > CUSTOM_TITLE_MAX_CHARS) {
          throw new ConnectError(
            `title must be at most ${CUSTOM_TITLE_MAX_CHARS} characters`,
            Code.InvalidArgument,
          );
        }
        customTitle = trimmed;
      } else {
        customTitle = null;
      }

      // `task.updatedAt` has no `$onUpdate`, so bump it explicitly.
      await db
        .update(taskTable)
        .set({ customTitle, updatedAt: new Date() })
        .where(eq(taskTable.id, req.taskId));

      const loaded = await loadTask(
        req.taskId,
        db,
        sessionsClient,
        profiles,
        imagesClient,
        resolveUsers(),
        pendingCallsStore,
      );
      return { task: loaded };
    },
  });
}
