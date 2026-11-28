import { callClaude } from "./claude";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface EventChatContext {
  title: string;
  description: string;
  venue: string;
  city: string;
  startsAt: Date;
  currency: string;
  waiverText: string | null;
}

export type ChatAnswerResult =
  | { ok: true; reply: string }
  | { ok: false; reason: "NOT_CONFIGURED" | "REQUEST_FAILED"; message: string };

// The actual security boundary for this endpoint — it's anonymous and
// unauthenticated, so the model itself must refuse anything account/order
// specific rather than relying on the caller to have checked auth.
const BASE_SYSTEM_PROMPT = `You are Chaap's help assistant, embedded as a chat widget on Chaap — an event ticketing platform for the Tanzania market (mobile money, WhatsApp delivery, gate check-in, vendor wallets).

Rules you must always follow:
- You cannot look up, modify, or refund any specific buyer's order, ticket, or wallet — you have no access to that data. If asked about a specific order/refund/account, say so plainly and tell them to use the "Contact support" option instead of guessing or inventing an answer.
- Never invent details about an event that weren't given to you below. If you don't have the information, say you don't know and suggest contacting support or the organizer.
- Stay focused on Chaap and the event you're told about. Briefly decline anything off-topic and steer back.
- Keep answers short and conversational — a few sentences, not an essay. No markdown.`;

function buildSystemPrompt(eventContext: EventChatContext | null): string {
  if (!eventContext) return BASE_SYSTEM_PROMPT;

  const eventBlock = [
    `Title: ${eventContext.title}`,
    `Description: ${eventContext.description}`,
    `Venue: ${eventContext.venue}, ${eventContext.city}`,
    `Starts: ${eventContext.startsAt.toISOString()}`,
    `Currency: ${eventContext.currency}`,
    eventContext.waiverText ? `Terms/waiver shown to buyers: ${eventContext.waiverText}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  return `${BASE_SYSTEM_PROMPT}\n\nThe visitor is currently viewing this event — use these real details to answer, and nothing beyond them:\n${eventBlock}`;
}

export async function answerChatMessage(
  history: ChatTurn[],
  message: string,
  eventContext: EventChatContext | null
): Promise<ChatAnswerResult> {
  const result = await callClaude({
    system: buildSystemPrompt(eventContext),
    prompt: message,
    history,
    maxTokens: 300,
  });
  if (!result.ok) return result;
  return { ok: true, reply: result.text.trim() };
}
