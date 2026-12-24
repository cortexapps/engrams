/** Suggest a title from a human prompt in the primary session of a root task. */
import { and, eq, isNotNull, isNull, ne } from "drizzle-orm";
import { z } from "zod";

import type { CuratedEvent } from "../control-plane/session-events.ts";
import { readTitleChoice } from "../db/background-routes.ts";
import { getDb } from "../db/client.ts";
import { task as taskTable, taskSession as taskSessionTable } from "../db/schema.ts";
import { log as rootLog } from "../log.ts";
import { InvalidBackgroundChoiceError } from "../model-routers/background.ts";
import { generateTitleForChoice } from "../model-routers/title.ts";
import type { SessionConsumer } from "./consumer.ts";

const log = rootLog.child({ component: "title-consumer" });

const PROMPT_SLICE_CHARS = 2000;

const TITLE_SYSTEM_PROMPT = `Generate a concise, sentence-case title (3-7 words) that captures the main topic or goal of this coding session. The title should be clear enough that the user recognizes the session in a list. Use sentence case: capitalize only the first word and proper nouns.

Return JSON with a single "title" field.

Good examples:
{"title": "Fix login button on mobile"}
{"title": "Add OAuth authentication"}
{"title": "Debug failing CI tests"}
{"title": "Refactor API client error handling"}

Bad (too vague): {"title": "Code changes"}
Bad (too long): {"title": "Investigate and fix the issue where the login button does not respond on mobile devices"}
Bad (wrong case): {"title": "Fix Login Button On Mobile"}`;

const titleSchema = z.object({ title: z.string().trim().min(1).max(120) });

/** Only a nonblank user prompt can supply a title. */
export function parseUserPrompt(event: CuratedEvent): string | undefined {
  if (event.kind !== "agent_message") return undefined;
  try {
    const p = JSON.parse(event.payloadJson) as { role?: unknown; text?: unknown };
    return p?.role === "user" && typeof p.text === "string" && p.text.trim() !== ""
      ? p.text
      : undefined;
  } catch {
    return undefined;
  }
}

export interface TitleableTask {
  taskId: string;
  suggestedTitle: string | null;
  customTitle: string | null;
}

export interface TitleConsumerDeps {
  findTitleableTask(sessionId: string): Promise<TitleableTask | null>;
  /** A skip or permanent refusal returns null. */
  generateTitle(sessionId: string, idx: bigint, prompt: string): Promise<string | null>;
  saveSuggestedTitle(taskId: string, title: string): Promise<void>;
}

const MAX_ATTEMPTS = 8;
const RETRY_MESSAGE = "Could not generate a task title.";

export function makeTitleConsumer(deps: TitleConsumerDeps): SessionConsumer {
  // The pump delivers events in order. A new listener gets a fresh retry budget.
  let retry: { sessionId: string; idx: bigint; attempts: number } | undefined;
  return {
    name: "title",
    interestedIn: (kind) => kind === "agent_message",
    async appliesTo(sessionId) {
      try {
        return (await deps.findTitleableTask(sessionId)) !== null;
      } catch {
        throw new Error(RETRY_MESSAGE);
      }
    },
    async handle(event, { sessionId }) {
      const prompt = parseUserPrompt(event);
      if (prompt === undefined) return;
      if (retry?.sessionId !== sessionId || retry.idx !== event.idx) {
        retry = { sessionId, idx: event.idx, attempts: 0 };
      }
      // The pump also redelivers a completed event if it cannot save its cursor.
      if (retry.attempts >= MAX_ATTEMPTS) return;
      retry.attempts++;
      try {
        // A previous delivery or a user rename can set a title after appliesTo.
        const task = await deps.findTitleableTask(sessionId);
        if (!task || task.suggestedTitle !== null || task.customTitle !== null) return;
        const title = await deps.generateTitle(sessionId, event.idx, prompt);
        if (title === null) return;
        const result = titleSchema.safeParse({ title });
        // PostgreSQL text cannot preserve NUL or an unpaired surrogate.
        if (!result.success || /[\0\p{Surrogate}]/u.test(result.data.title)) return;
        await deps.saveSuggestedTitle(task.taskId, result.data.title);
      } catch (error) {
        if (error instanceof InvalidBackgroundChoiceError) return;
        // The pump logs the exception. Database errors can include the title or choice.
        if (retry.attempts < MAX_ATTEMPTS) throw new Error(RETRY_MESSAGE);
        log.warn({ sessionId, attempts: retry.attempts }, "Could not suggest a task title.");
      }
    },
  };
}

export function makeProductionTitleConsumer(db = getDb()): SessionConsumer {
  return makeTitleConsumer({
    async findTitleableTask(sessionId) {
      const [row] = await db
        .select({
          taskId: taskTable.id,
          suggestedTitle: taskTable.suggestedTitle,
          customTitle: taskTable.customTitle,
        })
        .from(taskSessionTable)
        .innerJoin(taskTable, eq(taskSessionTable.taskId, taskTable.id))
        .where(
          and(
            eq(taskSessionTable.sessionId, sessionId),
            eq(taskSessionTable.role, "primary"),
            ne(taskTable.type, "subsession"),
            isNotNull(taskTable.createdByUserId),
          ),
        )
        .limit(1);
      return row ?? null;
    },
    async generateTitle(sessionId, idx, prompt) {
      const choice = await readTitleChoice(sessionId, idx, db);
      return generateTitleForChoice(
        choice,
        {
          schema: titleSchema,
          system: TITLE_SYSTEM_PROMPT,
          prompt: prompt.slice(0, PROMPT_SLICE_CHARS),
        },
        db,
      );
    },
    async saveSuggestedTitle(taskId, title) {
      await db
        .update(taskTable)
        .set({ suggestedTitle: title })
        .where(
          and(
            eq(taskTable.id, taskId),
            isNull(taskTable.suggestedTitle),
            isNull(taskTable.customTitle),
          ),
        );
    },
  });
}
