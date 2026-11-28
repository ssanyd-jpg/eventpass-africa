"use client";

import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { db, newLocalId, type LocalVendor } from "@/lib/db";
import { queueOp } from "@/lib/sync-engine";
import { useAppSession } from "@/lib/use-app-session";
import { generateTicketCode, formatCents } from "@/lib/format";
import { replaceVendorBadgeCode, sendVendorPortalLink, markVendorSettlementProcessing, markVendorSettlementProcessed } from "./actions";
import { detectVendorAnomalies } from "@/lib/anomaly";
import { scoreVendorRisk, type RiskBand } from "@/lib/risk";
import { SkeletonPage } from "@/components/Skeleton";

// Deterministic, not Claude-backed — see anomaly.ts/risk.ts. Same
// LOW-renders-nothing convention as the order risk badge.
const RISK_STYLE: Record<RiskBand, string> = {
  LOW: "",
  MEDIUM: "pill border-warn/40 bg-warn/10 text-warn",
  HIGH: "pill border-danger/40 bg-danger/10 text-danger",
};

const VENDOR_CATEGORIES = ["Food", "Merchandise", "Services", "Other"];

const SETTLEMENT_LABEL: Record<LocalVendor["settlementStatus"], string> = {
  PENDING: "Pending",
  PROCESSING: "Processing",
  SETTLED: "Settled",
};
const SETTLEMENT_STYLE: Record<LocalVendor["settlementStatus"], string> = {
  PENDING: "text-muted",
  PROCESSING: "text-warn",
  SETTLED: "text-ok",
};

export default function ManageVendorsPage() {
  const { id: rawId } = useParams<{ id: string }>();
  const id = decodeURIComponent(rawId);
  const router = useRouter();
  const { user } = useAppSession();

  // Middleware already redirects GATE_CREW away from this route server-side
  // — this is defense-in-depth for a device offline with an already-cached
  // page shell (see src/middleware.ts).
  useEffect(() => {
    if (user?.organizationRole === "GATE_CREW") router.replace("/dashboard");
  }, [user, router]);

  const event = useLiveQuery(async () => {
    const byId = await db.events.get(id);
    return byId ?? (await db.events.where("clientId").equals(id).first()) ?? null;
  }, [id]);

  const vendors = useLiveQuery(async () => {
    if (!event) return [];
    const all = await db.vendors.where("eventId").equals(event.id).toArray();
    return all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }, [event?.id]);

  // Cross-event, org-wide — every vendor row synced to this device already
  // belongs to the caller's own organization (or is the buyer's own
  // application), so this is the right scope for the contact-duplication/
  // application-velocity anomaly and risk signals (see anomaly.ts/risk.ts's
  // header comments on why event-scoped-only would miss cross-event abuse).
  const allOrgVendors = useLiveQuery(() => db.vendors.toArray(), [], []);

  // Session 41 — self-service exhibitor space bookings (see
  // TicketType.kind's schema comment), read-only here: a wholly separate
  // flow from the approval-gated Vendor application sections below, and
  // this component never writes to either an Order or a booking's
  // TicketType. Sourced from db.orders, already synced locally for every
  // order on an event this organizer runs (see myOrders in
  // src/app/api/sync/pull/route.ts) — no new endpoint needed.
  const exhibitorBookings = useLiveQuery(async () => {
    if (!event) return [];
    const orders = await db.orders.where("eventId").equals(event.id).toArray();
    return orders
      .filter((o) => o.items.some((i) => i.ticketTypeKind === "EXHIBITOR_SPACE") && o.status !== "PAYMENT_FAILED" && o.status !== "CANCELLED")
      .map((o) => ({
        order: o,
        spaces: o.items.filter((i) => i.ticketTypeKind === "EXHIBITOR_SPACE"),
        staffPassCount: o.items.filter((i) => i.ticketTypeKind === "EXHIBITOR_STAFF_PASS").reduce((sum, i) => sum + i.quantity, 0),
      }))
      .sort((a, b) => (a.order.createdAt < b.order.createdAt ? 1 : -1));
  }, [event?.id]);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [addName, setAddName] = useState("");
  const [addCategory, setAddCategory] = useState(VENDOR_CATEGORIES[0]);
  const [addBooth, setAddBooth] = useState("");
  const [adding, setAdding] = useState(false);

  if (user?.organizationRole === "GATE_CREW") return null;

  if (event === undefined) {
    return <SkeletonPage maxWidth="max-w-3xl" />;
  }

  if (!event) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-16 text-center">
        <p className="font-semibold">Event not found on this device.</p>
        <Link href="/dashboard" className="btn-secondary mt-6 inline-flex">Back to dashboard</Link>
      </div>
    );
  }

  async function approveVendor(vendor: LocalVendor) {
    const boothNumber = window.prompt("Booth number (optional):", vendor.boothNumber ?? "") ?? vendor.boothNumber;
    const badgeCode = vendor.badgeCode ?? generateTicketCode();
    setBusyId(vendor.id);
    try {
      await db.vendors.put({
        ...vendor,
        status: "APPROVED",
        boothNumber: boothNumber || null,
        badgeCode,
        syncStatus: "pending",
      });
      await queueOp("APPROVE_VENDOR", {
        vendorId: vendor.id,
        vendorClientId: vendor.clientId,
        boothNumber: boothNumber || undefined,
        badgeCode,
      });
    } finally {
      setBusyId(null);
    }
  }

  // Only meaningful for a vendor whose id is already the real server id
  // (syncStatus "synced") — a still-pending offline-created vendor has no
  // server row yet to regenerate a badge for.
  async function regenerateBadge(vendor: LocalVendor) {
    if (!confirm(`Mark ${vendor.name}'s badge as lost and issue a new code?`)) return;
    setBusyId(vendor.id);
    try {
      const updated = await replaceVendorBadgeCode(vendor.id);
      await db.vendors.put({ ...vendor, badgeCode: updated.badgeCode, updatedAt: updated.updatedAt.toISOString(), syncStatus: "synced" });
    } catch {
      alert("Couldn't replace the badge code. Try again.");
    } finally {
      setBusyId(null);
    }
  }

  async function sendPortalLink(vendor: LocalVendor) {
    if (!vendor.contactEmail) {
      alert("This vendor has no contact email on file.");
      return;
    }
    if (!confirm(`Send ${vendor.name} their vendor portal sign-in link?`)) return;
    setBusyId(vendor.id);
    try {
      await sendVendorPortalLink(vendor.id);
      alert(`Portal link sent to ${vendor.contactEmail}.`);
    } catch {
      alert("Couldn't send the portal link. Try again.");
    } finally {
      setBusyId(null);
    }
  }

  async function startSettlementProcessing(vendor: LocalVendor) {
    setBusyId(vendor.id);
    try {
      await markVendorSettlementProcessing(vendor.id);
      await db.vendors.put({ ...vendor, settlementStatus: "PROCESSING", syncStatus: "synced" });
    } catch {
      alert("Couldn't update the settlement status. Try again.");
    } finally {
      setBusyId(null);
    }
  }

  async function settleVendor(vendor: LocalVendor) {
    if (!confirm(`Mark ${vendor.name}'s settlement as paid out? This sends them an SMS with the amount.`)) return;
    setBusyId(vendor.id);
    try {
      const result = await markVendorSettlementProcessed(vendor.id);
      await db.vendors.put({
        ...vendor,
        settlementStatus: "SETTLED",
        settlementAmountCents: result.amountCents,
        settlementProcessedAt: new Date().toISOString(),
        syncStatus: "synced",
      });
    } catch {
      alert("Couldn't settle this vendor. Try again.");
    } finally {
      setBusyId(null);
    }
  }

  async function rejectVendor(vendor: LocalVendor) {
    if (!confirm(`Reject ${vendor.name}'s application?`)) return;
    setBusyId(vendor.id);
    try {
      await db.vendors.put({
        ...vendor,
        status: "REJECTED",
        feeStatus: vendor.feeStatus === "PAID" ? "REFUNDED" : vendor.feeStatus,
        syncStatus: "pending",
      });
      await queueOp("REJECT_VENDOR", { vendorId: vendor.id, vendorClientId: vendor.clientId });
    } finally {
      setBusyId(null);
    }
  }

  async function addVendor(e: React.FormEvent) {
    e.preventDefault();
    if (!addName.trim() || !event) return;
    setAdding(true);

    const clientId = newLocalId();
    const badgeCode = generateTicketCode();
    const vendor: LocalVendor = {
      id: clientId,
      clientId,
      eventId: event.id,
      eventClientId: event.clientId,
      name: addName.trim(),
      category: addCategory,
      description: "",
      contactEmail: "",
      contactPhone: "",
      status: "APPROVED",
      boothNumber: addBooth.trim() || null,
      stallFeeCents: 0,
      currency: event.currency,
      feeStatus: "NONE",
      ownerUserId: null,
      badgeCode,
      checkedIn: false,
      checkedInAt: null,
      settlementStatus: "PENDING",
      settlementAmountCents: 0,
      settlementProcessedAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      syncStatus: "pending",
    };

    await db.vendors.put(vendor);
    await queueOp("ADD_VENDOR", {
      clientId,
      eventId: event.id,
      eventClientId: event.clientId,
      name: vendor.name,
      category: vendor.category,
      boothNumber: vendor.boothNumber ?? undefined,
      badgeCode,
      feeStatus: "NONE",
    });

    setAddName("");
    setAddBooth("");
    setShowAddForm(false);
    setAdding(false);
  }

  const pending = (vendors ?? []).filter((v) => v.status === "PENDING");
  const approved = (vendors ?? []).filter((v) => v.status === "APPROVED");
  const rejected = (vendors ?? []).filter((v) => v.status === "REJECTED");

  const anomalyRows = (allOrgVendors ?? []).map((v) => ({
    id: v.id,
    contactEmail: v.contactEmail,
    contactPhone: v.contactPhone,
    ownerUserId: v.ownerUserId,
    createdAt: v.createdAt,
  }));
  const vendorAnomalies = detectVendorAnomalies(anomalyRows);
  const anomaliesByVendorId = new Map<string, string[]>();
  for (const flag of vendorAnomalies) {
    anomaliesByVendorId.set(flag.relatedId, [...(anomaliesByVendorId.get(flag.relatedId) ?? []), flag.message]);
  }
  const riskRows = (allOrgVendors ?? []).map((v) => ({
    id: v.id,
    contactEmail: v.contactEmail,
    contactPhone: v.contactPhone,
    description: v.description,
    ownerUserId: v.ownerUserId,
    createdAt: v.createdAt,
  }));
  const riskByVendorId = new Map(riskRows.map((row) => [row.id, scoreVendorRisk(row, { allVendors: riskRows })]));

  return (
    <div className="mx-auto max-w-3xl px-4 pb-20 pt-8 sm:px-6">
      <Link href={`/dashboard/events/${event.id}`} className="text-sm text-muted hover:text-foreground">
        ← {event.title}
      </Link>
      <div className="mt-3 flex items-center justify-between">
        <h1 className="text-2xl font-bold">Vendors</h1>
        <button className="btn-secondary" onClick={() => setShowAddForm((v) => !v)}>
          + Add vendor
        </button>
      </div>

      {showAddForm && (
        <form onSubmit={addVendor} className="card mt-4 space-y-3 p-4">
          <div className="grid grid-cols-[1fr_140px] gap-3">
            <div>
              <label className="label" htmlFor="addName">Name</label>
              <input id="addName" className="input" value={addName} onChange={(e) => setAddName(e.target.value)} required />
            </div>
            <div>
              <label className="label" htmlFor="addCategory">Category</label>
              <select id="addCategory" className="input" value={addCategory} onChange={(e) => setAddCategory(e.target.value)}>
                {VENDOR_CATEGORIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label className="label" htmlFor="addBooth">Booth number (optional)</label>
            <input id="addBooth" className="input" value={addBooth} onChange={(e) => setAddBooth(e.target.value)} />
          </div>
          <button type="submit" disabled={adding} className="btn-primary w-full">
            {adding ? "Adding…" : "Add & approve"}
          </button>
        </form>
      )}

      {exhibitorBookings !== undefined && exhibitorBookings.length > 0 && (
        <>
          <h2 className="mb-1 mt-8 font-semibold">Exhibitor space bookings ({exhibitorBookings.length})</h2>
          <p className="mb-3 text-xs text-muted">
            Self-service, paid bookings — a separate flow from the applications below. Nothing here needs approval.
          </p>
          <div className="space-y-2">
            {exhibitorBookings.map(({ order, spaces, staffPassCount }) => (
              <Link
                key={order.id}
                href={`/dashboard/customers/${order.userId}`}
                className="card flex items-center justify-between gap-3 p-3 hover:border-accent"
              >
                <div>
                  <p className="text-sm font-medium">
                    {spaces.map((s) => `${s.quantity}× ${s.ticketTypeName}`).join(", ")}
                  </p>
                  <p className="text-xs text-muted">
                    {new Date(order.createdAt).toLocaleDateString()}
                    {staffPassCount > 0 && ` · ${staffPassCount} staff pass${staffPassCount === 1 ? "" : "es"} issued`}
                  </p>
                </div>
                <p className="shrink-0 text-sm font-semibold">{formatCents(order.totalCents, order.currency)}</p>
              </Link>
            ))}
          </div>
        </>
      )}

      <h2 className="mb-3 mt-8 font-semibold">Pending ({pending.length})</h2>
      {pending.length === 0 ? (
        <p className="text-sm text-muted">No applications waiting on review.</p>
      ) : (
        <div className="card divide-y divide-border">
          {pending.map((v) => (
            <div key={v.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div>
                <p className="font-medium">
                  {v.name}
                  {(() => {
                    const risk = riskByVendorId.get(v.id);
                    if (!risk || risk.band === "LOW") return null;
                    return (
                      <span
                        className={`ml-2 ${RISK_STYLE[risk.band]}`}
                        title={(anomaliesByVendorId.get(v.id) ?? risk.reasons).join("; ")}
                      >
                        Risk: {risk.band.toLowerCase()}
                      </span>
                    );
                  })()}
                </p>
                <p className="text-sm text-muted">
                  {v.category} · {v.contactEmail} · {v.contactPhone}
                  {v.stallFeeCents > 0 && ` · ${formatCents(v.stallFeeCents, v.currency)} (${v.feeStatus === "PAID" ? "paid" : v.feeStatus})`}
                </p>
              </div>
              <div className="flex gap-2">
                <button
                  className="text-xs font-medium text-danger hover:underline disabled:opacity-50"
                  disabled={busyId === v.id}
                  onClick={() => rejectVendor(v)}
                >
                  Reject
                </button>
                <button
                  className="btn-primary !px-3 !py-1.5 text-xs disabled:opacity-50"
                  disabled={busyId === v.id}
                  onClick={() => approveVendor(v)}
                >
                  {busyId === v.id ? "…" : "Approve"}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <h2 className="mb-3 mt-8 font-semibold">Approved ({approved.length})</h2>
      {approved.length === 0 ? (
        <p className="text-sm text-muted">No approved vendors yet.</p>
      ) : (
        <div className="card divide-y divide-border">
          {approved.map((v) => (
            <div key={v.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div>
                <p className="font-medium">{v.name}</p>
                <p className="text-sm text-muted">
                  {v.category}{v.boothNumber ? ` · Booth ${v.boothNumber}` : ""} · badge {v.badgeCode}
                </p>
                <p className="mt-1 text-sm text-muted">
                  Settlement: <span className={SETTLEMENT_STYLE[v.settlementStatus]}>{SETTLEMENT_LABEL[v.settlementStatus]}</span>
                  {v.settlementStatus === "SETTLED" && ` · ${formatCents(v.settlementAmountCents, v.currency)}`}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-3">
                <span className={`pill ${v.checkedIn ? "border-ok/40 bg-ok/10 text-ok" : "border-border text-muted"}`}>
                  {v.checkedIn ? "Checked in" : "Not checked in"}
                </span>
                {v.syncStatus === "synced" && (
                  <>
                    <button
                      className="text-xs font-medium text-accent-hover hover:underline disabled:opacity-50"
                      disabled={busyId === v.id}
                      onClick={() => sendPortalLink(v)}
                    >
                      Vendor portal ↗
                    </button>
                    {v.settlementStatus === "PENDING" && (
                      <button
                        className="text-xs font-medium text-accent-hover hover:underline disabled:opacity-50"
                        disabled={busyId === v.id}
                        onClick={() => startSettlementProcessing(v)}
                      >
                        Start settlement
                      </button>
                    )}
                    {v.settlementStatus !== "SETTLED" && (
                      <button
                        className="text-xs font-medium text-ok hover:underline disabled:opacity-50"
                        disabled={busyId === v.id}
                        onClick={() => settleVendor(v)}
                      >
                        Mark settled
                      </button>
                    )}
                    <button
                      className="text-xs font-medium text-danger hover:underline disabled:opacity-50"
                      disabled={busyId === v.id}
                      onClick={() => regenerateBadge(v)}
                    >
                      Mark lost & issue new code
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {rejected.length > 0 && (
        <>
          <h2 className="mb-3 mt-8 font-semibold">Rejected ({rejected.length})</h2>
          <div className="card divide-y divide-border">
            {rejected.map((v) => (
              <div key={v.id} className="p-4 text-sm text-muted">
                {v.name} · {v.category}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
