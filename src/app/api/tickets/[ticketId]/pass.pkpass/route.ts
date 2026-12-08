import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { getApplePassCertificates, isApplePassConfigured, signApplePass } from "@/lib/apple-pass";

// Unlike /api/tickets/[ticketId]/qr.png, [ticketId] here is the real Ticket
// id (not ticket.code) — this route is authenticated and ownership-checked,
// so there's no need for the code-as-public-identifier trick that route's
// own comment explains. It lives under the same /api/tickets/[ticketId]/
// parent only because it's the same resource; Next doesn't require sibling
// dynamic segments to agree on what they hold.
export async function GET(_request: Request, props: { params: Promise<{ ticketId: string }> }) {
  const params = await props.params;
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ ok: false, reason: "UNAUTHENTICATED" }, { status: 401 });
  }

  if (!isApplePassConfigured()) {
    return NextResponse.json({ ok: false, reason: "NOT_CONFIGURED" }, { status: 503 });
  }

  const ticket = await prisma.ticket.findUnique({
    where: { id: params.ticketId },
    include: {
      order: { select: { userId: true, user: { select: { name: true } } } },
      event: {
        select: { title: true, venue: true, city: true, startsAt: true, organization: { select: { name: true, displayName: true } } },
      },
      ticketType: { select: { name: true } },
    },
  });
  if (!ticket) {
    return NextResponse.json({ ok: false, reason: "NOT_FOUND" }, { status: 404 });
  }

  // Same holder resolution as getTicketResaleState in resale.ts: an accepted
  // transfer's recipient, or (unset) the original buyer. Anyone else gets a
  // 404, not a 403 — same "don't confirm another person's ticket id exists"
  // posture as that page.
  const holderUserId = ticket.currentHolderUserId ?? ticket.order.userId;
  if (holderUserId !== session.user.id) {
    return NextResponse.json({ ok: false, reason: "NOT_FOUND" }, { status: 404 });
  }

  const certificates = getApplePassCertificates();
  if (!certificates) {
    // Can't happen — isApplePassConfigured() above already checked this —
    // but keeps signApplePass's non-null contract honest for TypeScript.
    return NextResponse.json({ ok: false, reason: "NOT_CONFIGURED" }, { status: 503 });
  }

  const buffer = await signApplePass(
    {
      ticketId: ticket.id,
      ticketCode: ticket.code,
      eventTitle: ticket.event.title,
      eventVenue: ticket.event.venue,
      eventCity: ticket.event.city,
      eventStartsAt: ticket.event.startsAt,
      ticketTypeName: ticket.ticketType.name,
      // Group-member ticket: the lead buyer (the only one who can reach this
      // route for it — see holderUserId above) sees the member's own name,
      // not their own, same as the provisioning UI's AttendeeCandidate.
      holderName: ticket.groupMemberName ?? ticket.order.user.name,
      organizationName: ticket.event.organization.displayName ?? ticket.event.organization.name,
      passTypeIdentifier: process.env.APPLE_PASS_TYPE_IDENTIFIER!,
      teamIdentifier: process.env.APPLE_TEAM_IDENTIFIER!,
    },
    certificates
  );

  return new NextResponse(new Uint8Array(buffer), {
    headers: {
      "Content-Type": "application/vnd.apple.pkpass",
      "Content-Disposition": `attachment; filename="ticket-${ticket.code}.pkpass"`,
    },
  });
}
