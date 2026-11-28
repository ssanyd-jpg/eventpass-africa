import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { resolveRecoverySession, readRecoveryCookie, resendOrderConfirmation } from "@/lib/ticket-recovery";

export async function POST(request: Request, props: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await props.params;

  const token = readRecoveryCookie(request);
  if (!token) return NextResponse.json({ ok: false, reason: "NO_SESSION" }, { status: 401 });

  const session = await resolveRecoverySession(token);
  if (!session) return NextResponse.json({ ok: false, reason: "NO_SESSION" }, { status: 401 });

  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, userId: true } });
  if (!order || order.userId !== session.userId) {
    return NextResponse.json({ ok: false, reason: "NOT_FOUND" }, { status: 403 });
  }

  const { allowed } = await checkRateLimit(`ticket-recovery-resend:${orderId}`, { limit: 3, windowMs: 60 * 60 * 1000 });
  if (!allowed) return NextResponse.json({ ok: false, reason: "RATE_LIMITED" }, { status: 429 });

  await resendOrderConfirmation(orderId);
  return NextResponse.json({ ok: true });
}
