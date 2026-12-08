"use client";

import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { db, newLocalId } from "@/lib/db";
import { queueOp } from "@/lib/sync-engine";
import { useAppSession } from "@/lib/use-app-session";
import { useTranslation } from "@/lib/use-translation";
import { formatCents, formatDateTime } from "@/lib/format";
import TicketQr from "@/components/TicketQr";
import { SkeletonPage } from "@/components/Skeleton";

// HaloPesa/T-Pesa aren't available on Airpay Tanzania yet — confirmed by
// Airpay support — so neither is offered here (see mapNetworkToBankcode in
// src/lib/payments/airpay.ts).
const NETWORKS = [
  { value: "MPESA", label: "M-Pesa" },
  { value: "TIGO", label: "Tigo Pesa / Mixx by Yas" },
  { value: "AIRTEL", label: "Airtel Money" },
];

const STATUS_STYLE: Record<string, string> = {
  COMPLETED: "border-ok/40 bg-ok/10 text-ok",
  PENDING: "border-warn/40 bg-warn/10 text-warn",
  FAILED: "border-danger/40 bg-danger/10 text-danger",
};

const TYPE_LABEL: Record<string, string> = {
  TOPUP: "Top-up",
  SALE: "Purchase",
  SPONSOR_TAP: "Sponsor tap",
  WITHDRAWAL: "Withdrawal",
  CARRY_OVER: "Carry-over",
  LOYALTY_CREDIT: "Loyalty reward",
  TICKET_CREDIT: "Ticket bonus credit",
  TRANSFER_OUT: "Sent",
  TRANSFER_IN: "Received",
};

interface NDEFWriterLike {
  write(message: { records: { recordType: string; data: string }[] }): Promise<void>;
}
declare global {
  interface Window {
    NDEFWriter?: new () => NDEFWriterLike;
  }
}

export default function WalletDetailPage() {
  const { walletId } = useParams<{ walletId: string }>();
  const router = useRouter();
  const { user, status } = useAppSession();
  const { t } = useTranslation();

  const wallet = useLiveQuery(async () => db.wallets.get(walletId), [walletId]);
  const event = useLiveQuery(async () => (wallet ? db.events.get(wallet.eventId) : undefined), [wallet?.eventId]);
  const transactions = useLiveQuery(async () => {
    const all = await db.walletTransactions.where("walletId").equals(walletId).toArray();
    return all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }, [walletId]);

  // Session 11 — if this wallet was created by carrying a balance over,
  // resolve the previous event's name for the "Carried over from …" note.
  // The source wallet + its event are already in the buyer's local Dexie.
  const carryOverSourceEventTitle = useLiveQuery(async () => {
    if (!wallet?.carryOverSourceWalletId) return null;
    const src = await db.wallets.get(wallet.carryOverSourceWalletId);
    if (!src) return null;
    return (await db.events.get(src.eventId))?.title ?? null;
  }, [wallet?.carryOverSourceWalletId]);

  const [amountMajor, setAmountMajor] = useState("");
  const [phone, setPhone] = useState("");
  const [network, setNetwork] = useState(NETWORKS[0].value);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nfcSupported, setNfcSupported] = useState(false);
  const [nfcStatus, setNfcStatus] = useState<string | null>(null);

  const [wAmountMajor, setWAmountMajor] = useState("");
  const [wPhone, setWPhone] = useState("");
  const [wNetwork, setWNetwork] = useState(NETWORKS[0].value);
  const [wSubmitting, setWSubmitting] = useState(false);
  const [wError, setWError] = useState<string | null>(null);

  // Session 37 — "Receive": a 6-digit code (valid 15 minutes) another
  // attendee types into their transfer page to send money to this wallet.
  const [receiveOpen, setReceiveOpen] = useState(false);
  const [receiveBusy, setReceiveBusy] = useState(false);
  const [receiveError, setReceiveError] = useState<string | null>(null);
  const [receiveCode, setReceiveCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNfcSupported(typeof window !== "undefined" && "NDEFWriter" in window);
  }, []);

  // Countdown tick, only while a code is on screen.
  useEffect(() => {
    if (!receiveCode) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [receiveCode]);

  useEffect(() => {
    if (status !== "loading" && !user) router.push(`/login?callbackUrl=/account/wallet/${walletId}`);
  }, [status, user, router, walletId]);

  // Auto-check any pending top-up once, on load.
  useEffect(() => {
    const pending = (transactions ?? []).find((t) => t.type === "TOPUP" && t.status === "PENDING");
    if (pending) checkStatus(pending.id, pending.clientId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transactions?.length]);

  if (!user) return null;

  if (wallet === undefined) {
    return <SkeletonPage maxWidth="max-w-lg" />;
  }
  if (!wallet) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16 text-center">
        <p className="font-semibold">Wallet not found on this device.</p>
        <Link href="/account/wallet" className="btn-secondary mt-6 inline-flex">← My Wallets</Link>
      </div>
    );
  }

  const eventCancelled = event?.status === "CANCELLED";

  async function checkStatus(walletTransactionId: string, walletTransactionClientId?: string | null) {
    await queueOp("CHECK_TOPUP_STATUS", {
      clientId: newLocalId(),
      walletTransactionId,
      walletTransactionClientId,
    });
  }

  // Generating a code needs the server (it has to exist before anyone can
  // claim it), so unlike the sender's side this is online-only.
  async function generateReceiveCode() {
    if (!wallet) return;
    setReceiveOpen(true);
    setReceiveError(null);
    if (!navigator.onLine) {
      setReceiveError("Generating a transfer code needs a connection. Try again when you're back online.");
      return;
    }
    setReceiveBusy(true);
    try {
      const res = await fetch("/api/wallet-transfer/receive-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ walletId: wallet.id, clientId: newLocalId() }),
      });
      const json = await res.json().catch(() => null);
      if (!json?.ok) {
        setReceiveError(
          json?.reason === "TRANSFERS_DISABLED"
            ? "The organiser hasn't enabled wallet transfers for this event."
            : json?.reason === "RATE_LIMITED"
              ? "Too many requests. Wait a minute and try again."
              : "Couldn't generate a code. Try again."
        );
        return;
      }
      setNowMs(Date.now());
      setReceiveCode({ code: json.code, expiresAt: new Date(json.expiresAt).getTime() });
    } catch {
      setReceiveError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setReceiveBusy(false);
    }
  }

  async function bindNfc() {
    if (!wallet) return;
    setNfcStatus(null);
    try {
      const writer = new window.NDEFWriter!();
      await writer.write({ records: [{ recordType: "text", data: wallet.code }] });
      setNfcStatus("Wristband bound successfully.");
    } catch {
      setNfcStatus("Couldn't write to a tag — hold a writable NFC tag near the device and try again.");
    }
  }

  async function topUp(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!wallet || eventCancelled) return;
    const amountCents = Math.round(parseFloat(amountMajor || "0") * 100);
    if (!amountCents || amountCents < 100) {
      setError("Enter an amount of at least 1.00.");
      return;
    }
    setSubmitting(true);

    const clientId = newLocalId();
    await db.walletTransactions.put({
      id: clientId,
      clientId,
      walletId: wallet.id,
      type: "TOPUP",
      status: "PENDING",
      amountCents,
      currency: wallet.currency,
      providerReference: null,
      providerMessage: "Test checkout — no real payment is processed.",
      phoneNumber: phone.trim() || null,
      mobileNetwork: null,
      note: null,
      vendorId: null,
      vendorName: null,
      sponsorId: null,
      sponsorName: null,
      campaignId: null,
      campaignName: null,
      item: null,
      spentByTicketId: null,
      spentByMemberName: null,
      sourceOrderId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      syncStatus: "pending",
    });

    await queueOp("TOPUP_WALLET", {
      clientId,
      walletId: wallet.id,
      walletClientId: wallet.clientId,
      amountCents,
      phoneNumber: phone.trim() || undefined,
      mobileNetwork: network,
    });

    setAmountMajor("");
    setSubmitting(false);
  }

  // Unlike top-up's optimistic UI (which only writes the pending tx row and
  // never touches the balance, since a real provider charge can genuinely
  // still be pending), a withdrawal's balance change is certain the
  // instant it's requested — the server does the same CAS-decrement
  // synchronously (handleWithdrawWallet), not pending on an async provider
  // callback — so the local balance is decremented optimistically here too,
  // corrected by the server-authoritative row once synced.
  async function withdraw(e: React.FormEvent) {
    e.preventDefault();
    setWError(null);
    if (!wallet) return;
    const amountCents = Math.round(parseFloat(wAmountMajor || "0") * 100);
    if (!amountCents || amountCents < 100) {
      setWError("Enter an amount of at least 1.00.");
      return;
    }
    if (amountCents > wallet.balanceCents) {
      setWError("You can't withdraw more than your balance.");
      return;
    }
    if (!wPhone.trim()) {
      setWError("Enter the phone number to receive the payout.");
      return;
    }
    setWSubmitting(true);

    const clientId = newLocalId();
    await db.wallets.put({ ...wallet, balanceCents: wallet.balanceCents - amountCents, syncStatus: "pending" });
    await db.walletTransactions.put({
      id: clientId,
      clientId,
      walletId: wallet.id,
      type: "WITHDRAWAL",
      status: "PENDING",
      amountCents,
      currency: wallet.currency,
      providerReference: null,
      providerMessage: null,
      phoneNumber: wPhone.trim(),
      mobileNetwork: wNetwork,
      note: null,
      vendorId: null,
      vendorName: null,
      sponsorId: null,
      sponsorName: null,
      campaignId: null,
      campaignName: null,
      item: null,
      spentByTicketId: null,
      spentByMemberName: null,
      sourceOrderId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      syncStatus: "pending",
    });

    await queueOp("WITHDRAW_WALLET", {
      clientId,
      walletId: wallet.id,
      walletClientId: wallet.clientId,
      amountCents,
      phoneNumber: wPhone.trim(),
      mobileNetwork: wNetwork,
    });

    setWAmountMajor("");
    setWPhone("");
    setWSubmitting(false);
  }

  return (
    <div className="mx-auto max-w-lg px-4 pb-20 pt-8 sm:px-6">
      <Link href="/account/wallet" className="text-sm text-muted hover:text-foreground">← My Wallets</Link>
      <h1 className="mb-1 mt-3 text-2xl font-bold">{event?.title ?? "Wallet"}</h1>

      <div className="card mt-4 flex flex-col items-center gap-3 p-6 text-center">
        <p className="text-xs uppercase tracking-wide text-muted">Balance</p>
        <p className="text-3xl font-bold">{formatCents(wallet.balanceCents, wallet.currency)}</p>
        <TicketQr code={wallet.code} />
        <p className="font-mono text-sm">{wallet.code}</p>
        {wallet.syncStatus === "pending" && (
          <span className="pill border-warn/40 bg-warn/10 text-warn">Pending sync</span>
        )}
        {wallet.carryOverSourceWalletId && carryOverSourceEventTitle && (
          <p className="text-xs text-muted">{t("walletAccount.carriedOverFrom", { eventTitle: carryOverSourceEventTitle })}</p>
        )}
        {wallet.isGroupWallet && (
          <Link href="/account/groups" className="text-xs font-medium text-accent-hover">
            {wallet.groupName ? `${wallet.groupName} — ` : ""}Manage group →
          </Link>
        )}
        {nfcSupported && (
          <button className="btn-secondary mt-2 w-full" onClick={bindNfc}>
            Bind to NFC wristband
          </button>
        )}
        {nfcStatus && <p className="text-xs text-muted">{nfcStatus}</p>}
      </div>

      {!eventCancelled && event?.transferEnabled === true && (
        <div className="mt-6">
          <div className="grid grid-cols-2 gap-3">
            <Link href={`/account/wallet/${wallet.id}/transfer`} className="btn-primary inline-flex items-center justify-center">
              Send
            </Link>
            <button type="button" className="btn-secondary" onClick={generateReceiveCode} disabled={receiveBusy}>
              Receive
            </button>
          </div>
          {receiveOpen && (
            <div className="card mt-3 p-5 text-center">
              <h2 className="font-semibold">Receive transfer</h2>
              {receiveBusy ? (
                <p className="mt-2 text-sm text-muted">Generating a code…</p>
              ) : receiveError ? (
                <p className="mt-2 text-sm text-danger">{receiveError}</p>
              ) : receiveCode && receiveCode.expiresAt > nowMs ? (
                <>
                  <p className="mt-2 font-mono text-4xl font-bold tracking-widest">{receiveCode.code}</p>
                  <p className="mt-2 text-sm text-muted">
                    Give this code to the person sending you money. Expires in{" "}
                    {Math.floor((receiveCode.expiresAt - nowMs) / 60000)}:
                    {String(Math.floor(((receiveCode.expiresAt - nowMs) % 60000) / 1000)).padStart(2, "0")}.
                  </p>
                </>
              ) : receiveCode ? (
                <p className="mt-2 text-sm text-muted">That code has expired.</p>
              ) : null}
              <button type="button" className="btn-secondary mt-3 w-full" onClick={generateReceiveCode} disabled={receiveBusy}>
                {receiveCode ? "New code" : "Try again"}
              </button>
            </div>
          )}
        </div>
      )}

      {eventCancelled ? (
        <div className="card mt-6 p-5">
          <p className="font-semibold text-danger">This event was cancelled.</p>
          <p className="mt-2 text-sm text-muted">
            Your remaining balance of {formatCents(wallet.balanceCents, wallet.currency)} can&apos;t
            be spent anymore, but you can still withdraw it below.
          </p>
        </div>
      ) : (
        <form onSubmit={topUp} className="card mt-6 space-y-4 p-6">
          <h2 className="font-semibold">Top up</h2>
          <div>
            <label className="label" htmlFor="amount">Amount ({wallet.currency})</label>
            <input
              id="amount"
              type="number"
              min="1"
              step="500"
              className="input"
              value={amountMajor}
              onChange={(e) => setAmountMajor(e.target.value)}
              required
            />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="label" htmlFor="network">Network</label>
              <select id="network" className="input" value={network} onChange={(e) => setNetwork(e.target.value)}>
                {NETWORKS.map((n) => (
                  <option key={n.value} value={n.value}>{n.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="phone">Phone number</label>
              <input id="phone" className="input" placeholder="+255 7XX XXX XXX" value={phone} onChange={(e) => setPhone(e.target.value)} />
            </div>
          </div>
          <div className="rounded-lg border border-border bg-surface2 p-3 text-xs text-muted">
            Test checkout — no real payment is processed. Top-ups complete
            instantly, even offline, and sync automatically when connected.
          </div>
          {error && <p className="text-sm text-danger">{error}</p>}
          <button type="submit" disabled={submitting} className="btn-primary w-full">
            {submitting ? "Submitting…" : "Top up"}
          </button>
        </form>
      )}

      {wallet.balanceCents > 0 && (
        <form onSubmit={withdraw} className="card mt-6 space-y-4 p-6">
          <h2 className="font-semibold">Withdraw</h2>
          <p className="text-xs text-muted">
            Cash out any of your remaining balance. An organizer reviews
            requests and pays you out via mobile money — this usually isn&apos;t
            instant.
          </p>
          <div>
            <label className="label" htmlFor="wAmount">Amount ({wallet.currency})</label>
            <input
              id="wAmount"
              type="number"
              min="1"
              // No step here — unlike top-up (which has no natural upper
              // bound, so a step:500 spinner is a convenience), a
              // withdrawal is capped at the current balance, which is
              // often small. A fixed step could make it impossible to
              // enter a valid amount at all (e.g. a step-500 field with a
              // sub-500 balance has no valid non-zero value).
              max={wallet.balanceCents / 100}
              className="input"
              value={wAmountMajor}
              onChange={(e) => setWAmountMajor(e.target.value)}
              required
            />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="label" htmlFor="wNetwork">Network</label>
              <select id="wNetwork" className="input" value={wNetwork} onChange={(e) => setWNetwork(e.target.value)}>
                {NETWORKS.map((n) => (
                  <option key={n.value} value={n.value}>{n.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="wPhone">Phone number</label>
              <input
                id="wPhone"
                className="input"
                placeholder="+255 7XX XXX XXX"
                value={wPhone}
                onChange={(e) => setWPhone(e.target.value)}
                required
              />
            </div>
          </div>
          {wError && <p className="text-sm text-danger">{wError}</p>}
          <button type="submit" disabled={wSubmitting} className="btn-secondary w-full">
            {wSubmitting ? "Submitting…" : "Request withdrawal"}
          </button>
        </form>
      )}

      <h2 className="mb-3 mt-8 font-semibold">Transaction history</h2>
      {(transactions ?? []).length === 0 ? (
        <div className="card p-8 text-center text-muted">No activity yet.</div>
      ) : (
        <div className="card divide-y divide-border">
          {(transactions ?? []).map((t) => (
            <div key={t.id} className="flex items-center justify-between p-4 text-sm">
              <div>
                <p className="font-medium">
                  {/* Session 37 — a transfer names the OTHER party by first
                      name only (stored in note; see WalletTransfer). */}
                  {t.type === "TRANSFER_OUT"
                    ? `Sent to ${t.note ?? "someone"}`
                    : t.type === "TRANSFER_IN"
                      ? `Received from ${t.note ?? "someone"}`
                      : TYPE_LABEL[t.type] ?? t.type}
                  {t.vendorName ? ` — ${t.vendorName}` : ""}
                  {t.sponsorName ? ` — ${t.sponsorName}` : ""}
                </p>
                <p className="text-xs text-muted">{formatDateTime(t.createdAt)}</p>
                {t.status === "PENDING" && t.type === "TOPUP" && (
                  <button
                    className="mt-1 text-xs font-medium text-accent-hover"
                    onClick={() => checkStatus(t.id, t.clientId)}
                  >
                    Check status
                  </button>
                )}
                {t.type === "TRANSFER_OUT" && t.status === "PENDING" && (
                  <p className="mt-1 text-xs text-muted">Sending…</p>
                )}
                {t.type === "TRANSFER_OUT" && t.status === "FAILED" && (
                  <p className="mt-1 text-xs text-muted">{t.syncError ?? t.providerMessage ?? "Not sent — your money was returned."}</p>
                )}
                {t.status === "PENDING" && t.type === "WITHDRAWAL" && (
                  <p className="mt-1 text-xs text-muted">Waiting for organizer review</p>
                )}
              </div>
              <div className="text-right">
                {t.amountCents !== null && (
                  <p
                    className={`font-semibold ${
                      t.status === "FAILED" ? "" : t.type === "TRANSFER_OUT" ? "text-danger" : t.type === "TRANSFER_IN" ? "text-ok" : ""
                    }`}
                  >
                    {/* CARRY_OVER is the one signed type — a credit on the
                        new wallet, a debit on the old one (see the
                        WalletTransaction note in prisma/schema.prisma). */}
                    {t.type === "TOPUP" || t.type === "LOYALTY_CREDIT" || t.type === "TICKET_CREDIT" || t.type === "TRANSFER_IN" || (t.type === "CARRY_OVER" && t.amountCents > 0) ? "+" : "-"}
                    {formatCents(Math.abs(t.amountCents), t.currency)}
                  </p>
                )}
                <span className={`pill ${STATUS_STYLE[t.status] ?? ""}`}>{t.status}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
