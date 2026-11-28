import { createHash, randomBytes, randomInt } from "crypto";
import { prisma } from "@/lib/prisma";
import { sendNotification } from "@/lib/notifications";
import { normalizeTanzaniaPhone } from "@/lib/sms";
import { buildOrderConfirmationHtml, buildExhibitorBookingConfirmationHtml, buildTicketRecoveryCodeEmailHtml } from "@/lib/email";
import { fullOrderInclude } from "@/lib/sync-handlers";
import { formatCents } from "@/lib/format";

// Same TTL/attempts/cooldown shape as phone-otp.ts's OTP_* constants — kept
// as its own copy rather than importing those, since the two features are
// allowed to tune independently even though they start out identical.
export const RECOVERY_CODE_TTL_MS = 5 * 60 * 1000;
export const RECOVERY_CODE_MAX_ATTEMPTS = 5;
export const RECOVERY_CODE_RESEND_COOLDOWN_MS = 60 * 1000;
export const RECOVERY_SESSION_TTL_MS = 45 * 60 * 1000;

function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export type ResolvedIdentifier = { channel: "SMS"; value: string } | { channel: "EMAIL"; value: string };

// Phone-shaped input (has digits) normalizes via normalizeTanzaniaPhone, same
// as every other phone entry point in this app; anything else is treated as
// an email candidate and just lowercased/trimmed — actual email-shape
// validation happens at the route boundary via zod, not here.
export function resolveIdentifier(raw: string): ResolvedIdentifier | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const looksLikePhone = /^[\d+][\d\s-]*$/.test(trimmed);
  if (looksLikePhone) {
    return { channel: "SMS", value: normalizeTanzaniaPhone(trimmed) };
  }
  return { channel: "EMAIL", value: trimmed.toLowerCase() };
}

export type RequestRecoveryCodeResult = { ok: true } | { ok: false; reason: "COOLDOWN" };

// Always succeeds from the caller's point of view unless they're mid-cooldown
// — whether a User/Order actually exists for this identifier is never
// revealed (anti-enumeration, same discipline as the vendor/sponsor
// magic-link request routes): a non-match or a User with zero orders simply
// sends nothing, silently, while still returning { ok: true }.
export async function requestTicketRecoveryCode(rawIdentifier: string): Promise<RequestRecoveryCodeResult> {
  const identifier = resolveIdentifier(rawIdentifier);
  if (!identifier) return { ok: true };

  const latest = await prisma.ticketRecoveryCode.findFirst({
    where: { identifier: identifier.value },
    orderBy: { createdAt: "desc" },
  });
  if (latest && !latest.consumedAt && Date.now() - latest.createdAt.getTime() < RECOVERY_CODE_RESEND_COOLDOWN_MS) {
    return { ok: false, reason: "COOLDOWN" };
  }

  const user = await prisma.user.findUnique({
    where: identifier.channel === "SMS" ? { phone: identifier.value } : { email: identifier.value },
  });
  const hasOrders = user ? (await prisma.order.count({ where: { userId: user.id } })) > 0 : false;

  if (user && hasOrders) {
    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
    await prisma.ticketRecoveryCode.create({
      data: {
        identifier: identifier.value,
        channel: identifier.channel,
        codeHash: hashCode(code),
        expiresAt: new Date(Date.now() + RECOVERY_CODE_TTL_MS),
      },
    });

    if (identifier.channel === "SMS") {
      await sendNotification({
        type: "TICKET_RECOVERY_CODE",
        channel: "SMS",
        recipient: identifier.value,
        subject: "Your Chaap ticket recovery code",
        body: `Your Chaap ticket recovery code is ${code}. It expires in 5 minutes.`,
      });
    } else {
      await sendNotification({
        type: "TICKET_RECOVERY_CODE",
        channel: "EMAIL",
        recipient: identifier.value,
        subject: "Your Chaap ticket recovery code",
        body: `Your Chaap ticket recovery code is ${code}. It expires in 5 minutes.`,
        html: buildTicketRecoveryCodeEmailHtml({ code }),
      });
    }
  }

  // Opportunistic cleanup — same self-trim pattern as generateAndSendPhoneCode/checkRateLimit.
  if (Math.random() < 0.01) {
    prisma.ticketRecoveryCode
      .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } } })
      .catch(() => {});
  }

  return { ok: true };
}

export type VerifyRecoveryCodeResult =
  | { ok: true; user: { id: string } }
  | { ok: false; reason: "INVALID" | "EXPIRED" | "TOO_MANY_ATTEMPTS" | "ALREADY_USED" };

// Same transactional validate-and-consume shape as verifyAndConsumePhoneCode
// — a code is single-use, so the check and the consuming must be atomic or
// two concurrent verify attempts could both succeed.
export async function verifyAndConsumeRecoveryCode(rawIdentifier: string, code: string): Promise<VerifyRecoveryCodeResult> {
  const identifier = resolveIdentifier(rawIdentifier);
  if (!identifier) return { ok: false, reason: "INVALID" };
  const codeHash = hashCode(code);

  const result = await prisma.$transaction(async (tx) => {
    const row = await tx.ticketRecoveryCode.findFirst({
      where: { identifier: identifier.value },
      orderBy: { createdAt: "desc" },
    });

    if (!row) return { ok: false as const, reason: "INVALID" as const };
    if (row.consumedAt) return { ok: false as const, reason: "ALREADY_USED" as const };
    if (row.attempts >= RECOVERY_CODE_MAX_ATTEMPTS) return { ok: false as const, reason: "TOO_MANY_ATTEMPTS" as const };
    if (row.expiresAt < new Date()) return { ok: false as const, reason: "EXPIRED" as const };

    if (row.codeHash !== codeHash) {
      await tx.ticketRecoveryCode.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
      return { ok: false as const, reason: "INVALID" as const };
    }

    await tx.ticketRecoveryCode.update({ where: { id: row.id }, data: { consumedAt: new Date() } });
    return { ok: true as const };
  });
  if (!result.ok) return result;

  // Guaranteed to exist — requestTicketRecoveryCode only ever sends a code
  // when a matching User (with at least one order) was already found.
  const user = await prisma.user.findUnique({
    where: identifier.channel === "SMS" ? { phone: identifier.value } : { email: identifier.value },
    select: { id: true },
  });
  if (!user) return { ok: false, reason: "INVALID" };

  return { ok: true, user };
}

// Raw token only ever leaves the server once, in the Set-Cookie header on
// the verify route's response; only its sha256 hash is persisted — same
// split as generateVendorMagicLink.
export async function issueRecoverySession(userId: string): Promise<string> {
  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");

  await prisma.ticketRecoverySession.create({
    data: { tokenHash, userId, expiresAt: new Date(Date.now() + RECOVERY_SESSION_TTL_MS) },
  });

  return rawToken;
}

// Read-only — unlike a one-time magic link, this cookie is checked on every
// request for the session's lifetime, so resolving it must never
// consume/delete the row, only check expiry.
export async function resolveRecoverySession(rawToken: string): Promise<{ userId: string } | null> {
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  const row = await prisma.ticketRecoverySession.findUnique({ where: { tokenHash } });
  if (!row || row.expiresAt < new Date()) return null;
  return { userId: row.userId };
}

export async function endRecoverySession(rawToken: string): Promise<void> {
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  await prisma.ticketRecoverySession.deleteMany({ where: { tokenHash } });
}

export const RECOVERY_COOKIE_NAME = "chaap_ticket_recovery";

// Parses the raw `Cookie` request header directly, rather than next/headers'
// cookies() — that helper only works inside Next's own request-dispatch
// context, which a Route Handler invoked directly (as every route test in
// this codebase does, calling GET()/POST() as plain functions) never
// establishes; reading the header off the Request object itself works
// identically whether Next's server or a test calls the handler.
export function readRecoveryCookie(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  const match = header.match(new RegExp(`(?:^|; )${RECOVERY_COOKIE_NAME}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

// Self-contained resend, not threaded through handleSellTickets's three
// existing (already mutually-duplicated) confirmation-sending blocks — this
// is read-only replay of an already-settled order, triggered by the buyer
// themselves rather than a payment-state transition, so it doesn't belong in
// any of those.
export async function resendOrderConfirmation(orderId: string): Promise<void> {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: fullOrderInclude });
  const buyer = await prisma.user.findUnique({ where: { id: order.userId }, select: { name: true, email: true, phone: true } });
  if (!buyer) return;

  const totalFormatted = formatCents(order.totalCents, order.currency);
  const hasExhibitorSpaceItem = order.items.some((i) => i.ticketType.kind === "EXHIBITOR_SPACE");

  if (hasExhibitorSpaceItem) {
    const spaces = order.items
      .filter((i) => i.ticketType.kind === "EXHIBITOR_SPACE")
      .map((i) => ({ zone: i.ticketType.exhibitorZone ?? null, label: i.ticketType.name, quantity: i.quantity }));
    const staffPassCodes = order.tickets.filter((t) => t.ticketType.kind === "EXHIBITOR_STAFF_PASS").map((t) => t.code);
    await sendNotification({
      type: "EXHIBITOR_BOOKING_CONFIRMATION",
      channel: "EMAIL",
      recipient: buyer.email,
      subject: `Your exhibitor booking for ${order.event.title}`,
      body: `Hi ${buyer.name}, here's your exhibitor space booking for ${order.event.title} again. Total: ${totalFormatted}.`,
      html: await buildExhibitorBookingConfirmationHtml({
        buyerName: buyer.name,
        eventTitle: order.event.title,
        totalFormatted,
        spaces,
        staffPassCodes,
      }),
      organizationId: order.event.organizationId,
    });
  } else {
    const ticketCodes = order.tickets.map((t) => t.code);
    await sendNotification({
      type: "ORDER_CONFIRMATION",
      channel: "EMAIL",
      recipient: buyer.email,
      subject: `Your tickets for ${order.event.title}`,
      body: `Hi ${buyer.name}, here are your tickets for ${order.event.title} again. Total: ${totalFormatted}. Ticket code(s): ${ticketCodes.join(", ")}.`,
      html: await buildOrderConfirmationHtml({
        buyerName: buyer.name,
        eventTitle: order.event.title,
        totalFormatted,
        ticketCodes,
      }),
      organizationId: order.event.organizationId,
    });
  }

  if (buyer.phone) {
    const ticketCodes = order.tickets.map((t) => t.code);
    const codePart = ticketCodes.length === 1 ? `Code: ${ticketCodes[0]}` : `${ticketCodes.length} tickets confirmed`;
    const orderLink = `${process.env.NEXTAUTH_URL ?? ""}/orders/${order.id}`;
    await sendNotification({
      type: "ORDER_CONFIRMATION",
      channel: "WHATSAPP",
      recipient: buyer.phone,
      subject: "Your Chaap order",
      body: `🎟 Here's your Chaap ticket again. Event: ${order.event.title}, ${codePart}. Show this at the gate: ${orderLink}`,
    });
  }
}
