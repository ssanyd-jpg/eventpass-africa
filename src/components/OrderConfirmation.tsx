"use client";

import { useEffect, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import Link from "next/link";
import { db, newLocalId, type LocalOrder, type LocalEvent } from "@/lib/db";
import { queueOp } from "@/lib/sync-engine";
import { formatCents } from "@/lib/format";
import { useAppSession } from "@/lib/use-app-session";
import TicketQr from "@/components/TicketQr";
import { setOrderTicketGroupOptIn } from "@/app/orders/[id]/actions";

interface WhatsappGroupInfo {
  eventTitle: string;
  groupEnabled: boolean;
  groupLink: string | null;
  tickets: Array<{ id: string; code: string; optedIn: boolean; inviteSentAt: string | null }>;
}

// One toggle for the whole order ("Yes, add me to the group") rather than
// per-ticket — the copy is about the buyer joining, not each named ticket
// holder individually. Fetches its own data: whatsappGroupEnabled/Link and
// per-ticket opt-in aren't synced onto LocalEvent/LocalTicket (see
// shapeEvent/shapeTicket's own explicit field lists).
function WhatsappGroupCard({ order }: { order: LocalOrder }) {
  const [info, setInfo] = useState<WhatsappGroupInfo | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch(`/api/orders/${order.id}/whatsapp-group`, { cache: "no-store" })
      .then((res) => res.json())
      .then((body) => {
        if (body.ok && body.groupEnabled && body.groupLink) setInfo(body);
      })
      .catch(() => {});
  }, [order.id]);

  if (!info) return null;

  const optedIn = info.tickets.every((t) => t.optedIn);

  async function onToggle(checked: boolean) {
    setSaving(true);
    try {
      await Promise.all(info!.tickets.map((t) => setOrderTicketGroupOptIn(t.id, checked)));
      setInfo((prev) => (prev ? { ...prev, tickets: prev.tickets.map((t) => ({ ...t, optedIn: checked })) } : prev));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card mt-6 flex items-center justify-between gap-4 p-4">
      <div>
        <p className="font-medium">Join the {info.eventTitle} WhatsApp group 💬</p>
        <p className="text-sm text-muted">Connect with other attendees and get updates from the organiser.</p>
      </div>
      <input
        type="checkbox"
        checked={optedIn}
        disabled={saving}
        onChange={(e) => onToggle(e.target.checked)}
        aria-label="Yes, add me to the group"
      />
    </div>
  );
}

interface PendingTransfer {
  id: string;
  ticketId: string;
  toEmail: string;
  expiresAt: string;
}

// Per-ticket "Transfer" form/state — isolated so opening one ticket's form
// doesn't re-render every other ticket card in the order.
function TransferControl({
  ticketId,
  pending,
  onSent,
  onCancelled,
}: {
  ticketId: string;
  pending: PendingTransfer | undefined;
  onSent: (t: PendingTransfer) => void;
  onCancelled: (ticketId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (pending) {
    return (
      <div className="mt-2 flex items-center justify-between rounded-lg border border-border bg-surface2 px-3 py-2 text-xs">
        <span className="text-muted">Transfer pending — sent to {pending.toEmail}</span>
        <button
          type="button"
          className="font-medium text-danger hover:underline"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const res = await fetch(`/api/tickets/transfer/${pending.id}/cancel`, { method: "POST" });
            const data = await res.json();
            setBusy(false);
            if (data.ok) onCancelled(ticketId);
          }}
        >
          {busy ? "Cancelling…" : "Cancel"}
        </button>
      </div>
    );
  }

  if (!open) {
    return (
      <button type="button" className="mt-2 text-xs font-medium text-accent-hover" onClick={() => setOpen(true)}>
        Transfer this ticket →
      </button>
    );
  }

  return (
    <form
      className="mt-2 flex flex-col gap-2 rounded-lg border border-border bg-surface2 p-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        const res = await fetch("/api/tickets/transfer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ticketId, toEmail: email }),
        });
        const data = await res.json();
        setBusy(false);
        if (!data.ok) {
          setError(data.error ?? "Couldn't send this transfer.");
          return;
        }
        setOpen(false);
        onSent({ id: data.id, ticketId, toEmail: data.toEmail, expiresAt: data.expiresAt });
      }}
    >
      <label className="text-xs text-muted" htmlFor={`transfer-${ticketId}`}>Recipient&apos;s email</label>
      <input
        id={`transfer-${ticketId}`}
        type="email"
        required
        className="input"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
      />
      {error && <p className="text-xs text-danger">{error}</p>}
      <div className="flex gap-2">
        <button type="button" className="btn-secondary flex-1 !py-1.5 text-xs" onClick={() => setOpen(false)}>
          Cancel
        </button>
        <button type="submit" disabled={busy} className="btn-primary flex-1 !py-1.5 text-xs">
          {busy ? "Sending…" : "Send"}
        </button>
      </div>
    </form>
  );
}

function checkPaymentStatus(order: LocalOrder) {
  queueOp("CHECK_ORDER_PAYMENT_STATUS", {
    clientId: newLocalId(),
    orderId: order.id,
    orderClientId: order.clientId,
  });
}

// Buyer "never mind" for a still-PENDING charge — optimistic local
// CANCELLED + inventory release, matching the dashboard's refundOrder
// pattern exactly, then queues the real cancellation.
async function cancelPendingOrder(order: LocalOrder, event: LocalEvent | null | undefined) {
  await db.orders.put({ ...order, status: "CANCELLED", syncStatus: "pending" });
  if (event) {
    await db.events.put({
      ...event,
      ticketTypes: event.ticketTypes.map((tt) => {
        const item = order.items.find((i) => i.ticketTypeId === tt.id);
        return item ? { ...tt, quantitySold: Math.max(0, tt.quantitySold - item.quantity) } : tt;
      }),
    });
  }
  await queueOp("CANCEL_PENDING_ORDER", {
    clientId: newLocalId(),
    orderId: order.id,
    orderClientId: order.clientId,
  });
}

const POLL_INTERVAL_MS = 5000;
const POLL_TIMEOUT_MS = 3 * 60 * 1000;
// Purely cosmetic countdown shown alongside the spinner — the M-Pesa prompt
// usually confirms in well under this, but the real timeout that can
// actually cancel/retry the order is POLL_TIMEOUT_MS above, tracked
// separately via pollTimedOut. Once this hits zero the copy just admits
// it's taking a bit longer; polling keeps going regardless.
const PENDING_COUNTDOWN_SECONDS = 30;

// Native share sheet when available (most mobile browsers); clipboard copy
// otherwise (desktop Safari/Firefox, or if the user dismisses the share
// sheet's permission prompt) — never throws either way.
// Session 39 — brandName is the Case A branding override (an event's
// organizationDisplayName, already synced onto LocalEvent — see db.ts).
// Undefined/null (no branding configured) falls back to "Chaap", exactly
// today's behavior.
async function shareEvent(title: string, url: string, brandName?: string | null) {
  const brand = brandName || "Chaap";
  const shareData = { title: `${title} — ${brand}`, text: `Check out ${title} on ${brand}!`, url };
  if (typeof navigator !== "undefined" && navigator.share) {
    try {
      await navigator.share(shareData);
      return "shared" as const;
    } catch {
      return "cancelled" as const;
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard) {
    await navigator.clipboard.writeText(url);
    return "copied" as const;
  }
  return "unsupported" as const;
}

export default function OrderConfirmation({ order }: { order: LocalOrder }) {
  const { user } = useAppSession();
  const [pendingByTicket, setPendingByTicket] = useState<Record<string, PendingTransfer>>({});
  const [pollTimedOut, setPollTimedOut] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [countdown, setCountdown] = useState(PENDING_COUNTDOWN_SECONDS);
  const [shareStatus, setShareStatus] = useState<"idle" | "copied">("idle");

  const realTicketIds = order.tickets.filter((t) => !t.id.startsWith("local:")).map((t) => t.id);

  // Ticks down once a second while the payment is PENDING; resets whenever a
  // *new* PENDING wait starts (a fresh order, or the same order bouncing
  // back to PENDING after a transient status flicker — see stoppedRef above
  // for why that bounce can happen).
  useEffect(() => {
    if (order.status !== "PENDING") return;
    setCountdown(PENDING_COUNTDOWN_SECONDS);
    const interval = setInterval(() => {
      setCountdown((s) => Math.max(0, s - 1));
    }, 1000);
    return () => clearInterval(interval);
  }, [order.id, order.status]);

  const event = useLiveQuery(async () => {
    const byId = await db.events.get(order.eventId);
    if (byId) return byId;
    return order.eventClientId ? (await db.events.where("clientId").equals(order.eventClientId).first()) ?? null : null;
  }, [order.eventId, order.eventClientId]);

  // Automatic polling while PENDING — every 5s, capped at 3 minutes of
  // waiting. This is a client-side loop hitting the existing outbox
  // (CHECK_ORDER_PAYMENT_STATUS via /api/sync/push), never a server-side
  // wait: a Vercel function can't sit for 3 minutes, but a browser tab can.
  // Giving up after the cap only changes what THIS screen shows — it never
  // writes PAYMENT_FAILED itself, since the real Airpay charge might still
  // resolve later (or an organizer can confirm it manually, see the
  // dashboard's "Mark as paid"). If it does resolve, this same effect's
  // dependency on order.status picks up the real transition and clears out.
  const orderRef = useRef(order);
  orderRef.current = order;
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Sticky across a transient status bounce, unlike pollIntervalRef alone:
  // a CHECK_ORDER_PAYMENT_STATUS call queued just before Cancel is tapped
  // can still land afterward and briefly re-write the local order back to
  // "PENDING" (accurate for the moment it was queued, stale by the time it
  // applies) — the effect below re-runs on that bounce and would otherwise
  // spin up a brand-new interval right after stopPolling killed the old
  // one. This flag is reset only when order.id itself changes (a genuinely
  // different order), not on every status fluctuation of the same one.
  const stoppedRef = useRef(false);
  useEffect(() => {
    stoppedRef.current = false;
  }, [order.id]);
  useEffect(() => {
    if (stoppedRef.current || order.status !== "PENDING") {
      setPollTimedOut(false);
      return;
    }
    checkPaymentStatus(order);
    const startedAt = Date.now();
    const interval = setInterval(() => {
      if (stoppedRef.current) {
        clearInterval(interval);
        return;
      }
      if (Date.now() - startedAt >= POLL_TIMEOUT_MS) {
        setPollTimedOut(true);
        clearInterval(interval);
        return;
      }
      checkPaymentStatus(orderRef.current);
    }, POLL_INTERVAL_MS);
    pollIntervalRef.current = interval;
    return () => {
      clearInterval(interval);
      pollIntervalRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.id, order.status]);

  function stopPolling() {
    stoppedRef.current = true;
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  }

  useEffect(() => {
    if (realTicketIds.length === 0) return;
    fetch(`/api/tickets/transfer?ticketIds=${realTicketIds.join(",")}`)
      .then((res) => res.json())
      .then((data) => {
        if (!data.ok) return;
        const map: Record<string, PendingTransfer> = {};
        for (const t of data.transfers) map[t.ticketId] = t;
        setPendingByTicket(map);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.id]);

  const isConfirmed = order.status === "PAID" || order.status === "NEEDS_REVIEW" || !order.status;
  const eventUrl = event
    ? `${typeof window !== "undefined" ? window.location.origin : ""}/events/${event.slug}`
    : "";

  return (
    <div className="mx-auto max-w-2xl px-4 pb-20 pt-10 sm:px-6">
      <div className="text-center">
        {isConfirmed ? (
          <div className="animate-pop-in mx-auto mb-4 flex h-20 w-20 items-center justify-center rounded-full bg-ok/20 text-4xl text-ok">
            ✓
          </div>
        ) : order.status === "PENDING" ? (
          <div className="mx-auto mb-4 flex h-20 w-20 items-center justify-center rounded-full bg-warn/20 text-4xl">
            ⏳
          </div>
        ) : (
          <div className="mx-auto mb-4 flex h-20 w-20 items-center justify-center rounded-full bg-danger/20 text-4xl">
            ✕
          </div>
        )}
        <h1 className="text-2xl font-bold">{isConfirmed ? "You're going! 🎉" : order.status === "PENDING" ? "Almost there…" : "Payment not confirmed"}</h1>
        <p className="mt-1 text-muted">{order.eventTitle}</p>

        {isConfirmed && event && (
          <button
            type="button"
            className="btn-secondary mt-4 !px-4 !py-2 text-xs"
            onClick={async () => {
              const result = await shareEvent(order.eventTitle, eventUrl, event.organizationDisplayName);
              if (result === "copied") {
                setShareStatus("copied");
                setTimeout(() => setShareStatus("idle"), 2000);
              }
            }}
          >
            {shareStatus === "copied" ? "Link copied!" : "📣 Tell a friend about this event"}
          </button>
        )}

        {order.status === "PENDING" && !pollTimedOut && (
          <div className="mt-3 inline-flex flex-col items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
            <span className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-warn border-t-transparent"
              />
              {countdown > 0
                ? `You will receive an M-Pesa prompt on your phone — confirming in about ${countdown}s`
                : "Still confirming — this is taking a little longer than usual, hang tight"}
            </span>
            <div className="flex gap-3">
              <button
                type="button"
                className="font-medium text-accent-hover underline"
                onClick={() => checkPaymentStatus(order)}
              >
                Check payment status
              </button>
              <button
                type="button"
                className="font-medium text-danger underline disabled:opacity-50"
                disabled={cancelling}
                onClick={async () => {
                  stopPolling();
                  setCancelling(true);
                  await cancelPendingOrder(order, event);
                  setCancelling(false);
                }}
              >
                {cancelling ? "Cancelling…" : "Cancel payment"}
              </button>
            </div>
          </div>
        )}
        {(order.status === "PAYMENT_FAILED" || order.status === "CANCELLED" || (order.status === "PENDING" && pollTimedOut)) && (
          <div className="mt-3 inline-flex flex-col items-center gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
            <span>
              {order.status === "CANCELLED"
                ? "Payment cancelled — no tickets were issued."
                : order.status === "PENDING"
                  ? "Still no confirmation — this is taking longer than usual. Keep waiting, or try again."
                  : "Payment wasn't confirmed — no tickets were issued. Please try again."}
            </span>
            <div className="flex items-center gap-3">
              {event && (
                <Link href={`/events/${event.slug}`} className="font-medium text-accent-hover underline">
                  Try again
                </Link>
              )}
              {order.status === "PENDING" && (
                <button
                  type="button"
                  className="font-medium underline disabled:opacity-50"
                  disabled={cancelling}
                  onClick={async () => {
                    stopPolling();
                    setCancelling(true);
                    await cancelPendingOrder(order, event);
                    setCancelling(false);
                  }}
                >
                  {cancelling ? "Cancelling…" : "Cancel payment"}
                </button>
              )}
            </div>
          </div>
        )}
        {order.syncStatus === "pending" && (
          <p className="mt-3 inline-flex items-center gap-2 rounded-full border border-warn/40 bg-warn/10 px-3 py-1 text-xs text-warn">
            Purchased offline — will sync automatically
          </p>
        )}
        {order.syncStatus === "conflict" && (
          <p className="mt-3 inline-flex items-center gap-2 rounded-full border border-danger/40 bg-danger/10 px-3 py-1 text-xs text-danger">
            {order.syncError ?? "Needs review by the organizer"}
          </p>
        )}
        {order.discountRejectReason && (
          <p className="mt-3 inline-flex items-center gap-2 rounded-full border border-warn/40 bg-warn/10 px-3 py-1 text-xs text-warn">
            Your discount code couldn&apos;t be applied — charged in full.
          </p>
        )}
      </div>

      {(order.status === "PAID" || order.status === "NEEDS_REVIEW" || !order.status) && (
      <div className="mt-8 space-y-3">
        {order.tickets.map((t, i) => {
          const holderId = t.currentHolderUserId ?? order.userId;
          const canTransfer = !!user && user.id === holderId && !t.checkedIn && !t.id.startsWith("local:");
          return (
            <div key={t.id} className="card overflow-hidden">
              <div className="flex items-center justify-between border-b border-dashed border-border p-4">
                <div>
                  <p className="text-xs uppercase tracking-wide text-muted">{t.ticketTypeName}</p>
                  <p className="text-sm text-muted">
                    {t.groupMemberName ? t.groupMemberName : `Ticket ${i + 1} of ${order.tickets.length}`}
                  </p>
                </div>
                {t.checkedIn ? (
                  <span className="pill border-ok/40 bg-ok/10 text-ok">Checked in</span>
                ) : t.currentHolderUserId ? (
                  <span className="pill">Transferred</span>
                ) : (
                  <span className="pill">Valid</span>
                )}
              </div>
              <div className="flex flex-col items-center gap-3 p-4 sm:flex-row sm:items-center">
                <TicketQr
                  code={t.code}
                  size={220}
                  rotatingSecret={event?.rotatingQrEnabled ? t.ticketSecret ?? null : null}
                />
                <div className="text-center sm:text-left">
                  <p className="font-mono text-2xl font-bold tracking-widest text-accent-hover">{t.code}</p>
                  <p className="mt-1 text-xs text-muted">Show this QR code or code at the gate for entry.</p>
                  <button
                    type="button"
                    disabled
                    title="Coming soon"
                    className="btn-secondary mt-3 w-full !py-1.5 text-xs opacity-60 sm:w-auto"
                  >
                    📱 Add to Apple/Google Wallet — Coming soon
                  </button>
                  {canTransfer && (
                    <Link href={`/account/tickets/${t.id}`} className="mt-1 inline-block text-xs font-medium text-accent-hover">
                      Resell this ticket →
                    </Link>
                  )}
                  {canTransfer && (
                    <TransferControl
                      ticketId={t.id}
                      pending={pendingByTicket[t.id]}
                      onSent={(pt) => setPendingByTicket((m) => ({ ...m, [t.id]: pt }))}
                      onCancelled={(ticketId) =>
                        setPendingByTicket((m) => {
                          const next = { ...m };
                          delete next[ticketId];
                          return next;
                        })
                      }
                    />
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      )}

      {isConfirmed && <WhatsappGroupCard order={order} />}

      <div className="card mt-6 p-4">
        {(order.discountCents ?? 0) > 0 && (
          <div className="flex justify-between text-sm text-ok">
            <span>Discount ({order.discountCode}{order.discountTicketTypeName ? ` · ${order.discountTicketTypeName}` : ""})</span>
            <span>−{formatCents(order.discountCents ?? 0, order.currency)}</span>
          </div>
        )}
        <div className="flex justify-between text-sm">
          <span className="text-muted">Order total</span>
          <span className="font-semibold">{formatCents(order.totalCents, order.currency)}</span>
        </div>
        {order.waiverAcceptedAt && (
          <p className="mt-2 text-xs text-muted">Waiver accepted at checkout.</p>
        )}
      </div>

      {order.tickets.some((t) => t.ticketGroupId) && (
        <Link href="/account/groups" className="mt-4 inline-flex text-sm font-medium text-accent-hover">
          Manage your group ({order.tickets.find((t) => t.ticketGroupName)?.ticketGroupName}) →
        </Link>
      )}

      <div className="mt-6 flex gap-3">
        <Link href="/account/tickets" className="btn-secondary flex-1 text-center">My Tickets</Link>
        <Link href="/" className="btn-primary flex-1 text-center">Browse more events</Link>
      </div>
    </div>
  );
}
