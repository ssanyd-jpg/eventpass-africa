import { describe, expect, it, vi, beforeEach } from "vitest";

const { mockAnswerChatMessage } = vi.hoisted(() => ({ mockAnswerChatMessage: vi.fn() }));
vi.mock("@/lib/ai/chat-assistant", () => ({ answerChatMessage: mockAnswerChatMessage }));

import { POST } from "@/app/api/chat/route";
import { createTestOrganization, createTestEvent } from "@/lib/test-fixtures";

let ipCounter = 0;
function uniqueIp(): string {
  ipCounter += 1;
  return `10.88.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}

function postRequest(body: unknown, ip = uniqueIp()) {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
}

describe("POST /api/chat", () => {
  beforeEach(() => {
    mockAnswerChatMessage.mockReset();
    mockAnswerChatMessage.mockResolvedValue({ ok: true, reply: "Here's the answer." });
  });

  it("rejects a malformed body", async () => {
    const response = await POST(postRequest({ history: [] }));
    expect(response.status).toBe(400);
  });

  it("rejects a message that's too long", async () => {
    const response = await POST(postRequest({ message: "a".repeat(1001), history: [] }));
    expect(response.status).toBe(400);
  });

  it("answers with no event context when eventSlug is omitted", async () => {
    const response = await POST(postRequest({ message: "What is Chaap?", history: [] }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reply: "Here's the answer." });
    expect(mockAnswerChatMessage).toHaveBeenCalledWith([], "What is Chaap?", null);
  });

  it("answers with no event context when eventSlug doesn't resolve to a real event", async () => {
    await POST(postRequest({ message: "hi", history: [], eventSlug: "does-not-exist" }));
    expect(mockAnswerChatMessage).toHaveBeenCalledWith([], "hi", null);
  });

  it("resolves a real eventSlug into event context and forwards it", async () => {
    const org = await createTestOrganization();
    const event = await createTestEvent(org.id, [{ priceCents: 500000, quantityTotal: 10 }], "TZS", {}, "No refunds after kickoff.");

    await POST(postRequest({ message: "where is it", history: [], eventSlug: event.slug }));

    expect(mockAnswerChatMessage).toHaveBeenCalledTimes(1);
    const [history, message, eventContext] = mockAnswerChatMessage.mock.calls[0];
    expect(history).toEqual([]);
    expect(message).toBe("where is it");
    expect(eventContext).toMatchObject({
      title: event.title,
      venue: event.venue,
      city: event.city,
      currency: "TZS",
      waiverText: "No refunds after kickoff.",
    });
  });

  it("forwards prior history turns unchanged", async () => {
    const history = [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello!" }];
    await POST(postRequest({ message: "follow up", history }));
    expect(mockAnswerChatMessage).toHaveBeenCalledWith(history, "follow up", null);
  });

  it("returns a fallback reply with ok:false (not an HTTP error status) when answerChatMessage fails", async () => {
    mockAnswerChatMessage.mockResolvedValue({ ok: false, reason: "REQUEST_FAILED", message: "boom" });
    const response = await POST(postRequest({ message: "hi", history: [] }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.reply).toMatch(/something went wrong/i);
    expect(body.ok).toBe(false);
  });

  it("rate-limits after 20 requests from the same IP within the window", async () => {
    const ip = uniqueIp();
    for (let i = 0; i < 20; i++) {
      const response = await POST(postRequest({ message: `msg ${i}`, history: [] }, ip));
      expect(response.status).toBe(200);
    }

    mockAnswerChatMessage.mockClear();
    const response = await POST(postRequest({ message: "one too many", history: [] }, ip));
    expect(response.status).toBe(200);
    const { reply } = await response.json();
    expect(reply).toMatch(/too fast/i);
    expect(mockAnswerChatMessage).not.toHaveBeenCalled();
  });
});
