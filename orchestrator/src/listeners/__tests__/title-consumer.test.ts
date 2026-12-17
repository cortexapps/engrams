import { describe, expect, test } from "bun:test";

import type { CuratedEvent } from "../../control-plane/session-events.ts";
import {
  makeTitleConsumer,
  parseUserPrompt,
  type TitleableTask,
  type TitleConsumerDeps,
} from "../title-consumer.ts";

function agentMessage(role: string, text: string): CuratedEvent {
  return { idx: 3n, kind: "agent_message", payloadJson: JSON.stringify({ role, text }) };
}

function harness(task: TitleableTask | null, generate?: TitleConsumerDeps["generateTitle"]) {
  const generated: { sessionId: string; idx: bigint; prompt: string }[] = [];
  const saved: Array<{ taskId: string; title: string }> = [];
  const consumer = makeTitleConsumer({
    findTitleableTask: async () => task,
    generateTitle: async (sessionId, idx, prompt) => {
      generated.push({ sessionId, idx, prompt });
      return generate ? generate(sessionId, idx, prompt) : "Fix login button on mobile";
    },
    saveSuggestedTitle: async (taskId, title) => {
      saved.push({ taskId, title });
    },
  });
  return { consumer, generated, saved };
}

const untitled: TitleableTask = { taskId: "t1", suggestedTitle: null, customTitle: null };
const ctx = { sessionId: "s1" };

describe("parseUserPrompt", () => {
  test("extracts the user prompt echo", () => {
    expect(parseUserPrompt(agentMessage("user", "fix the login button"))).toBe(
      "fix the login button",
    );
  });

  test("ignores assistant/system roles, blank prompts, and malformed payloads", () => {
    expect(parseUserPrompt(agentMessage("assistant", "on it"))).toBeUndefined();
    expect(parseUserPrompt(agentMessage("system", "note"))).toBeUndefined();
    expect(parseUserPrompt(agentMessage("user", "   "))).toBeUndefined();
    expect(
      parseUserPrompt({ idx: 1n, kind: "agent_message", payloadJson: "not json" }),
    ).toBeUndefined();
    expect(parseUserPrompt({ idx: 1n, kind: "run_started", payloadJson: "{}" })).toBeUndefined();
  });
});

describe("title consumer", () => {
  test("titles an untitled human task from the first user prompt", async () => {
    const h = harness(untitled);
    await h.consumer.handle(agentMessage("user", "fix the login button on mobile"), ctx);
    expect(h.generated).toEqual([{ ...ctx, idx: 3n, prompt: "fix the login button on mobile" }]);
    expect(h.saved).toEqual([{ taskId: "t1", title: "Fix login button on mobile" }]);
  });

  test("does not apply to sessions without a titleable task", async () => {
    const h = harness(null);
    expect(await h.consumer.appliesTo("s1")).toBe(false);
    expect(await harness(untitled).consumer.appliesTo("s1")).toBe(true);
  });

  test("skips (no model call) once a suggested title exists — replay safety", async () => {
    const h = harness({ ...untitled, suggestedTitle: "Already titled" });
    await h.consumer.handle(agentMessage("user", "another prompt"), ctx);
    expect(h.generated).toEqual([]);
    expect(h.saved).toEqual([]);
  });

  test("skips (no model call) once the user set a custom title", async () => {
    const h = harness({ ...untitled, customTitle: "My name" });
    await h.consumer.handle(agentMessage("user", "another prompt"), ctx);
    expect(h.generated).toEqual([]);
    expect(h.saved).toEqual([]);
  });

  test("ignores assistant messages without touching the DB or the model", async () => {
    let lookups = 0;
    const consumer = makeTitleConsumer({
      findTitleableTask: async () => {
        lookups += 1;
        return untitled;
      },
      generateTitle: async () => "nope",
      saveSuggestedTitle: async () => {},
    });
    await consumer.handle(agentMessage("assistant", "working on it"), ctx);
    expect(lookups).toBe(0);
  });

  test("a refusal consumes the event without a save", async () => {
    const h = harness(untitled, async () => null);
    await h.consumer.handle(agentMessage("user", "a prompt"), ctx);
    expect(h.generated).toHaveLength(1);
    expect(h.saved).toEqual([]);
  });

  test("validates and trims the final title before saving", async () => {
    for (const invalid of ["  ", "x".repeat(121), "a\u0000b", "a\ud800b", "a\udfffb"]) {
      const h = harness(untitled, async () => invalid);
      await h.consumer.handle(agentMessage("user", "a prompt"), ctx);
      expect(h.saved).toEqual([]);
    }
    const title = "x".repeat(120);
    const h = harness(untitled, async () => "  " + title + " ");
    await h.consumer.handle(agentMessage("user", "a prompt"), ctx);
    expect(h.saved).toEqual([{ taskId: "t1", title }]);
  });

  test("a failed cursor write cannot exceed eight attempts after a refusal", async () => {
    const h = harness(untitled, async () => null);
    const event = agentMessage("user", "a prompt");
    for (let delivery = 0; delivery < 9; delivery++) await h.consumer.handle(event, ctx);
    expect(h.generated).toHaveLength(8);
  });

  test("a transient failure has eight attempts per session and event", async () => {
    const h = harness(untitled, async () => {
      throw new Error("private provider details");
    });
    const event = agentMessage("user", "private prompt");
    const safe = /^Could not generate a task title\.$/;
    for (let call = 1; call < 8; call += 1) {
      await expect(h.consumer.handle(event, ctx)).rejects.toThrow(safe);
    }
    await h.consumer.handle(event, ctx);
    expect(h.generated).toHaveLength(8);
    expect(h.saved).toEqual([]);
    await expect(h.consumer.handle(event, { sessionId: "s2" })).rejects.toThrow(safe);
    await expect(h.consumer.handle({ ...event, idx: 4n }, { sessionId: "s2" })).rejects.toThrow(
      safe,
    );
  });
});
