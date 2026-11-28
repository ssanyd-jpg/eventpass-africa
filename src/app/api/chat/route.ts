import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, clientIp } from "@/lib/rate-limit";
import { answerChatMessage, type EventChatContext } from "@/lib/ai/chat-assistant";

const bodySchema = z.object({
  message: z.string().trim().min(1).max(1000),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(1000) }))
    .max(20)
    .default([]),
  eventSlug: z.string().optional(),
});

/**
 * Public, unauthenticated FAQ chat endpoint for the site-wide ChatWidget.
 * No account/order lookups happen here — the model itself is instructed
 * (see chat-assistant.ts) to deflect anything account-specific to real
 * support. Rate-limited by IP only, same DB-backed limiter the USSD route
 * uses to bound an unauthenticated inbound endpoint.
 */
export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  const { allowed } = await checkRateLimit(`chat-ip:${clientIp(request)}`, {
    limit: 20,
    windowMs: 10 * 60 * 1000,
  });
  if (!allowed) {
    return NextResponse.json({ reply: "You're sending messages too fast. Please wait a moment and try again." });
  }

  const { message, history, eventSlug } = parsed.data;

  let eventContext: EventChatContext | null = null;
  if (eventSlug) {
    // An unresolvable slug just means "no event context" — never an error,
    // since the widget passes this automatically from the current URL.
    eventContext = await prisma.event.findUnique({
      where: { slug: eventSlug },
      select: { title: true, description: true, venue: true, city: true, startsAt: true, currency: true, waiverText: true },
    });
  }

  const result = await answerChatMessage(history, message, eventContext);
  if (!result.ok) {
    console.error("[chat] answerChatMessage failed", result.reason, result.message);
    // Still a 200 — a chat widget showing a raw HTTP error state is worse
    // than a friendly in-conversation message. `ok: false` is the signal
    // the widget actually keys its "show Contact support" hint off of.
    return NextResponse.json({
      reply: "Something went wrong on our end — please try again or use Contact support.",
      ok: false,
    });
  }

  return NextResponse.json({ reply: result.reply });
}
