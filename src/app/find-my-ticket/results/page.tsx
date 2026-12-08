import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { fullOrderInclude } from "@/lib/sync-handlers";
import { resolveRecoverySession, RECOVERY_COOKIE_NAME } from "@/lib/ticket-recovery";
import { formatCents, formatDate } from "@/lib/format";
import ResendButton from "./ResendButton";
import ExitButton from "./ExitButton";

// Server Component, not a Dexie-reading client page like /orders/[id] or
// /account/tickets — the whole point of this page is working on a device
// that has never synced anything locally (see this feature's plan). Reads
// the recovery cookie directly, never calls auth().
export default async function FindMyTicketResultsPage() {
  const token = (await cookies()).get(RECOVERY_COOKIE_NAME)?.value;
  const session = token ? await resolveRecoverySession(token) : null;
  if (!session) redirect("/find-my-ticket");

  const orders = await prisma.order.findMany({
    where: { userId: session.userId },
    include: fullOrderInclude,
    orderBy: { createdAt: "desc" },
  });

  return (
    <div className="mx-auto max-w-2xl px-4 pb-20 pt-10 sm:px-6">
      <h1 className="text-2xl font-bold">Your tickets</h1>
      <p className="mt-1 text-muted">Found {orders.length} order{orders.length === 1 ? "" : "s"}.</p>

      {orders.length === 0 && <p className="card mt-6 p-5 text-center text-sm text-muted">No orders found.</p>}

      <div className="mt-6 space-y-4">
        {orders.map((order) => {
          const generalTickets = order.tickets.filter((t) => t.ticketType.kind !== "EXHIBITOR_STAFF_PASS");
          return (
            <div key={order.id} className="card overflow-hidden">
              <div className="flex items-center justify-between border-b border-dashed border-border p-4">
                <div>
                  <p className="font-semibold">{order.event.title}</p>
                  <p className="text-sm text-muted">{formatDate(order.event.startsAt)}</p>
                </div>
                <span className="pill">{order.status}</span>
              </div>
              {(order.status === "PAID" || order.status === "NEEDS_REVIEW") && (
                <div className="space-y-3 p-4">
                  {generalTickets.map((t) => (
                    <div key={t.id} className="flex items-center gap-3">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={`/api/tickets/${encodeURIComponent(t.code)}/qr.png`}
                        width={100}
                        height={100}
                        alt={`QR code for ticket ${t.code}`}
                        className="rounded-lg"
                      />
                      <div>
                        <p className="text-xs uppercase tracking-wide text-muted">{t.ticketType.name}</p>
                        <p className="font-mono text-lg font-bold tracking-widest text-accent-hover">{t.code}</p>
                        {t.checkedIn && <span className="pill border-ok/40 bg-ok/10 text-ok">Checked in</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex items-center justify-between gap-3 border-t border-border p-4">
                <span className="text-sm text-muted">Total: {formatCents(order.totalCents, order.currency)}</span>
                <ResendButton orderId={order.id} />
              </div>
            </div>
          );
        })}
      </div>

      <div className="mt-8">
        <ExitButton />
      </div>
      <Link href="/" className="mt-3 block text-center text-sm font-medium text-accent-hover">
        Browse more events
      </Link>
    </div>
  );
}
