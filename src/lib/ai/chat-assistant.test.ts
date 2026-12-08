import { describe, expect, it, vi, beforeEach } from "vitest";

const { mockCallClaude } = vi.hoisted(() => ({ mockCallClaude: vi.fn() }));
vi.mock("./claude", () => ({ callClaude: mockCallClaude }));

import { answerChatMessage, type EventChatContext } from "./chat-assistant";

const EVENT_CONTEXT: EventChatContext = {
  title: "Summit Cup 2026",
  description: "A football tournament.",
  venue: "National Stadium",
  city: "Dar es Salaam",
  startsAt: new Date("2026-03-01T10:00:00Z"),
  currency: "TZS",
  waiverText: "No refunds after kickoff.",
};

describe("answerChatMessage", () => {
  beforeEach(() => {
    mockCallClaude.mockReset();
    mockCallClaude.mockResolvedValue({ ok: true, text: "  Here's the answer.  " });
  });

  it("forwards history and the new message, trimming the reply", async () => {
    const history = [{ role: "user" as const, content: "Hi" }, { role: "assistant" as const, content: "Hello!" }];
    const result = await answerChatMessage(history, "What's included?", null);

    expect(result).toEqual({ ok: true, reply: "Here's the answer." });
    expect(mockCallClaude).toHaveBeenCalledTimes(1);
    const call = mockCallClaude.mock.calls[0][0];
    expect(call.history).toBe(history);
    expect(call.prompt).toBe("What's included?");
    expect(call.maxTokens).toBe(300);
  });

  it("omits event details from the system prompt when no event context is given", async () => {
    await answerChatMessage([], "hello", null);
    const system = mockCallClaude.mock.calls[0][0].system as string;
    expect(system).not.toContain("Title:");
    expect(system).toContain("cannot look up");
  });

  it("includes the event's real details in the system prompt when given", async () => {
    await answerChatMessage([], "what time does it start", EVENT_CONTEXT);
    const system = mockCallClaude.mock.calls[0][0].system as string;
    expect(system).toContain("Summit Cup 2026");
    expect(system).toContain("National Stadium, Dar es Salaam");
    expect(system).toContain("No refunds after kickoff.");
  });

  it("states the no-account-lookup and stay-on-topic boundaries", async () => {
    await answerChatMessage([], "hi", null);
    const system = mockCallClaude.mock.calls[0][0].system as string;
    expect(system).toMatch(/cannot look up, modify, or refund/i);
    expect(system).toMatch(/never invent/i);
  });

  it("passes through a failure from callClaude unchanged", async () => {
    mockCallClaude.mockResolvedValue({ ok: false, reason: "NOT_CONFIGURED", message: "no key" });
    const result = await answerChatMessage([], "hi", null);
    expect(result).toEqual({ ok: false, reason: "NOT_CONFIGURED", message: "no key" });
  });
});
