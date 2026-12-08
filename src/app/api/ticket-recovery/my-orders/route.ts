import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { fullOrderInclude, shapeOrder } from "@/lib/sync-handlers";
import { resolveRecoverySession, readRecoveryCookie } from "@/lib/ticket-recovery";

// Deliberately never calls auth() — see TicketRecoverySession's schema
// comment for why this credential must stay entirely outside NextAuth.
export async function GET(request: Request) {
  const token = readRecoveryCookie(request);
  if (!token) return NextResponse.json({ ok: false, reason: "NO_SESSION" }, { status: 401 });

  const session = await resolveRecoverySession(token);
  if (!session) return NextResponse.json({ ok: false, reason: "NO_SESSION" }, { status: 401 });

  const orders = await prisma.order.findMany({
    where: { userId: session.userId },
    include: fullOrderInclude,
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json({ ok: true, orders: orders.map(shapeOrder) });
}
