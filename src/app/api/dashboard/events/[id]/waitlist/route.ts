import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { getWaitlistCounts, getWaitlistAnalytics, isWithinWaitlistCutoff } from "@/lib/waitlist";

// Page data for /dashboard/events/[id]/waitlist. Same access rule as the
// forecast/reconciliation data routes: any org member except GATE_CREW,
// then the event must belong to the caller's organisation.
export async function GET(_request: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ ok: false, reason: "UNAUTHENTICATED" }, { status: 401 });
  }
  if (session.user.organizationRole === "GATE_CREW") {
    return NextResponse.json({ ok: false, reason: "FORBIDDEN" }, { status: 403 });
  }

  const event = await prisma.event.findUnique({
    where: { id: params.id },
    select: { id: true, title: true, organizationId: true, waitlistEnabled: true, waitlistCutoffHours: true, startsAt: true },
  });
  if (!event || event.organizationId !== session.user.organizationId) {
    return NextResponse.json({ ok: false, reason: "NOT_FOUND" }, { status: 404 });
  }

  const [counts, analytics] = await Promise.all([
    getWaitlistCounts(event.id),
    getWaitlistAnalytics(event.id),
  ]);

  return NextResponse.json({
    ok: true,
    eventTitle: event.title,
    waitlistEnabled: event.waitlistEnabled,
    waitlistCutoffHours: event.waitlistCutoffHours,
    cutoffActive: isWithinWaitlistCutoff(event),
    counts,
    analytics,
  });
}
