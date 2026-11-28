import { redirect } from "next/navigation";
import Link from "next/link";
import { auth } from "@/auth";
import { orgHasFeature } from "@/lib/org-features";
import { formatCents } from "@/lib/format";
import {
  trendWindowStart,
  bucketRevenueByDay,
  bucketByDay,
  checkInRateByEvent,
  ticketTypeSellThrough,
  summarizeVendors,
  summarizeWalletBalances,
  summarizeWalletActivity,
  spendByVendor,
  sponsorTapsBySponsor,
  TREND_WINDOW_DAYS,
} from "@/lib/analytics";
import { getOrganizerAnalyticsData } from "@/lib/analytics-data";
import { summarizeCarryOverVolume } from "@/lib/carry-over";
import { summarizeTransferVolume } from "@/lib/wallet-transfer";
import { summarizeGroupSales } from "@/lib/ticket-groups";
import { summarizePoolActivity } from "@/lib/ticket-pool";
import { getOrganizerResaleListings } from "@/lib/resale";
import { summarizeResaleRevenue } from "@/lib/resale-pricing";
import { getOrganizerRedemptions, getLoyaltyDrivenRevenue, summarizeRedemptionsByTier, mostPopularRewards } from "@/lib/loyalty-rewards";
import BarSeries from "@/components/charts/BarSeries";
import ProgressBar from "@/components/charts/ProgressBar";

export default async function OrganizerAnalyticsPage() {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/login?callbackUrl=/dashboard/analytics");
  }
  // Middleware already redirects GATE_CREW away from this route — this is
  // defense-in-depth (see src/middleware.ts).
  if (session.user.organizationRole === "GATE_CREW") {
    redirect("/dashboard");
  }
  if (!(await orgHasFeature(session.user.organizationId, "analytics"))) {
    redirect("/dashboard");
  }

  const { myEvents, revenueOrders, ticketTypes, tickets, vendors, wallets, walletTxs, ticketGroups, ticketPools } =
    await getOrganizerAnalyticsData(session.user.organizationId);
  const resaleStats = summarizeResaleRevenue(await getOrganizerResaleListings(session.user.organizationId));
  const loyaltyRedemptions = await getOrganizerRedemptions(session.user.organizationId);
  const redemptionsByTier = summarizeRedemptionsByTier(loyaltyRedemptions);
  const popularRewards = mostPopularRewards(loyaltyRedemptions);
  const loyaltyRevenueByCurrency = await getLoyaltyDrivenRevenue(session.user.organizationId);

  if (myEvents.length === 0) {
    return (
      <div className="mx-auto max-w-4xl px-4 pb-20 pt-8 text-center sm:px-6">
        <Link href="/dashboard" className="text-sm text-muted hover:text-foreground">← Dashboard</Link>
        <p className="mt-10 font-semibold">Create your first event to see analytics here.</p>
        <Link href="/dashboard/events/new" className="btn-primary mt-4 inline-flex">+ Create Event</Link>
      </div>
    );
  }

  const windowStart = trendWindowStart();

  const revenueByCurrency = bucketRevenueByDay(revenueOrders);
  const ticketsSoldTrend = bucketByDay(
    tickets.filter((t) => t.createdAt >= windowStart),
    (t) => t.createdAt,
    () => 1
  );
  const checkIns = checkInRateByEvent(tickets, myEvents);
  const sellThrough = ticketTypeSellThrough(ticketTypes);
  const vendorStats = summarizeVendors(vendors);
  const revenueCurrencies = Object.keys(revenueByCurrency).sort();
  const walletBalanceStats = summarizeWalletBalances(wallets);
  const walletActivityStats = summarizeWalletActivity(walletTxs);
  const carryOverVolumeByCurrency = summarizeCarryOverVolume(walletTxs);
  const transferStats = summarizeTransferVolume(walletTxs);
  const groupSales = summarizeGroupSales(ticketGroups);
  const poolActivity = summarizePoolActivity(ticketPools);
  const vendorSpend = spendByVendor(walletTxs);
  const tapsByZone = sponsorTapsBySponsor(walletTxs);

  return (
    <div className="mx-auto max-w-4xl px-4 pb-20 pt-8 sm:px-6">
      <Link href="/dashboard" className="text-sm text-muted hover:text-foreground">← Dashboard</Link>
      <div className="mb-6 mt-3 flex items-center justify-between gap-4">
        <div>
          <h1 className="mb-1 text-2xl font-bold">Analytics</h1>
          <p className="text-sm text-muted">Last {TREND_WINDOW_DAYS} days, across all your events.</p>
        </div>
        <a href="/api/dashboard/analytics/export" className="btn-secondary shrink-0 text-sm">Download CSV</a>
      </div>

      <h2 className="mb-3 font-semibold">Revenue</h2>
      {revenueCurrencies.length === 0 ? (
        <div className="card p-6 text-center text-sm text-muted">No revenue in the last {TREND_WINDOW_DAYS} days.</div>
      ) : (
        <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2">
          {revenueCurrencies.map((currency) => {
            const series = revenueByCurrency[currency];
            const total = series.reduce((s, p) => s + p.value, 0);
            return (
              <div key={currency} className="card p-5">
                <p className="text-xs uppercase tracking-wide text-muted">Revenue ({currency})</p>
                <p className="mb-3 mt-1 text-2xl font-bold">{formatCents(total, currency)}</p>
                <BarSeries
                  data={series.map((p) => ({ label: p.date, value: p.value, displayValue: formatCents(p.value, currency) }))}
                  emptyLabel={`No ${currency} revenue in the last ${TREND_WINDOW_DAYS} days.`}
                />
              </div>
            );
          })}
        </div>
      )}

      <h2 className="mb-3 mt-8 font-semibold">Tickets sold</h2>
      <div className="card mb-8 p-5">
        <p className="mb-3 text-2xl font-bold">{ticketsSoldTrend.reduce((s, p) => s + p.value, 0)}</p>
        <BarSeries
          data={ticketsSoldTrend.map((p) => ({ label: p.date, value: p.value, displayValue: `${p.value} sold` }))}
          emptyLabel={`No tickets sold in the last ${TREND_WINDOW_DAYS} days.`}
        />
      </div>

      <h2 className="mb-3 mt-8 font-semibold">Check-in rate</h2>
      <div className="card mb-8 space-y-4 p-5">
        {checkIns.length === 0 ? (
          <p className="text-center text-sm text-muted">No tickets sold yet.</p>
        ) : (
          checkIns.map((c) => (
            <ProgressBar key={c.eventId} label={c.title} pct={c.pct} detail={`${c.checkedIn}/${c.total}`} />
          ))
        )}
      </div>

      <h2 className="mb-3 mt-8 font-semibold">Ticket type performance</h2>
      <div className="card mb-8 p-5">
        <BarSeries
          data={sellThrough.map((s) => ({
            label: `${s.name} — ${s.eventTitle}`,
            value: s.pct,
            displayValue: `${s.quantitySold}/${s.quantityTotal} (${s.pct}%)`,
          }))}
          emptyLabel="No ticket sales yet."
        />
      </div>

      <h2 className="mb-3 mt-8 font-semibold">Vendor marketplace</h2>
      <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Applications</p>
          <p className="mt-1 text-2xl font-bold">{vendorStats.applications}</p>
          <p className="mt-1 text-xs text-muted">
            {vendorStats.approved} approved · {vendorStats.pending} pending · {vendorStats.rejected} rejected
          </p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Approval rate</p>
          {vendorStats.approvalRatePct === null ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            <p className="mt-1 text-2xl font-bold">{vendorStats.approvalRatePct}%</p>
          )}
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Fee revenue</p>
          {Object.keys(vendorStats.feeRevenueByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(vendorStats.feeRevenueByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
        </div>
      </div>

      <h2 className="mb-3 mt-8 font-semibold">Cashless wallets</h2>
      <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Top-up volume</p>
          {Object.keys(walletActivityStats.topupVolumeByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(walletActivityStats.topupVolumeByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Spend volume</p>
          {Object.keys(walletActivityStats.spendVolumeByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(walletActivityStats.spendVolumeByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Outstanding balance</p>
          {Object.keys(walletBalanceStats.outstandingBalanceByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(walletBalanceStats.outstandingBalanceByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
          <p className="mt-1 text-xs text-muted">{walletBalanceStats.walletCount} wallet(s) registered</p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Carry-over volume</p>
          {Object.keys(carryOverVolumeByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(carryOverVolumeByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
          <p className="mt-1 text-xs text-muted">Balance carried in from your past events</p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Wallet transfers</p>
          {Object.keys(transferStats.transferVolumeByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(transferStats.transferVolumeByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
          <p className="mt-1 text-xs text-muted">
            {transferStats.transferCount} transfer{transferStats.transferCount === 1 ? "" : "s"} between attendees
          </p>
        </div>
      </div>

      <h2 className="mb-3 mt-8 font-semibold">Group ticketing</h2>
      <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Group tickets sold</p>
          <p className="mt-1 text-2xl font-bold">{groupSales.totalGroupTickets}</p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Groups</p>
          <p className="mt-1 text-2xl font-bold">{groupSales.groupCount}</p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Average group size</p>
          <p className="mt-1 text-2xl font-bold">{groupSales.averageGroupSize ?? "—"}</p>
        </div>
      </div>

      <h2 className="mb-3 mt-8 font-semibold">Ticket pools</h2>
      <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Pools started</p>
          <p className="mt-1 text-2xl font-bold">{poolActivity.poolCount}</p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Booked a ticket</p>
          <p className="mt-1 text-2xl font-bold">{poolActivity.convertedCount}</p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Raised</p>
          {Object.keys(poolActivity.raisedByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(poolActivity.raisedByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
        </div>
      </div>

      <h2 className="mb-3 mt-8 font-semibold">Ticket resale</h2>
      <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Resales completed</p>
          <p className="mt-1 text-2xl font-bold">{resaleStats.salesCount}</p>
          <p className="mt-1 text-xs text-muted">Tickets resold between attendees, all time</p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Resale volume</p>
          {Object.keys(resaleStats.volumeByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(resaleStats.volumeByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
          <p className="mt-1 text-xs text-muted">Not part of your ticket revenue above</p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Resale commission revenue</p>
          {Object.keys(resaleStats.commissionByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(resaleStats.commissionByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
          <p className="mt-1 text-xs text-muted">Chaap&apos;s 5% commission on your events&apos; resales</p>
        </div>
      </div>

      <h2 className="mb-3 mt-8 font-semibold">Loyalty rewards</h2>
      <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Redemptions</p>
          <p className="mt-1 text-2xl font-bold">{loyaltyRedemptions.length}</p>
          <p className="mt-1 text-xs text-muted">
            NEW {redemptionsByTier.NEW} · REPEAT {redemptionsByTier.REPEAT} · VIP {redemptionsByTier.VIP}
          </p>
        </div>
        <div className="card p-5">
          <p className="text-xs uppercase tracking-wide text-muted">Loyalty-driven revenue</p>
          {Object.keys(loyaltyRevenueByCurrency).length === 0 ? (
            <p className="mt-1 text-2xl font-bold text-muted">—</p>
          ) : (
            Object.entries(loyaltyRevenueByCurrency).map(([currency, cents]) => (
              <p key={currency} className="mt-1 text-2xl font-bold">{formatCents(cents, currency)}</p>
            ))
          )}
          <p className="mt-1 text-xs text-muted">Orders paid for with a loyalty discount code</p>
        </div>
        <div className="card p-5">
          <p className="mb-2 text-xs uppercase tracking-wide text-muted">Most popular reward</p>
          {popularRewards.length === 0 ? (
            <p className="text-sm text-muted">No redemptions yet.</p>
          ) : (
            <div>
              <p className="text-lg font-semibold">{popularRewards[0].label}</p>
              <p className="text-xs text-muted">{popularRewards[0].value} redemption{popularRewards[0].value === 1 ? "" : "s"}</p>
            </div>
          )}
        </div>
      </div>

      {popularRewards.length > 1 && (
        <div className="mb-8 card p-5">
          <p className="mb-3 text-xs uppercase tracking-wide text-muted">Redemptions by reward</p>
          <BarSeries
            data={popularRewards.map((r) => ({ label: r.label, value: r.value, displayValue: String(r.value) }))}
            emptyLabel="No redemptions yet."
          />
        </div>
      )}

      {Object.keys(vendorSpend).length > 0 && (
        <>
          <h3 className="mb-3 mt-6 text-sm font-semibold text-muted">Spend by vendor</h3>
          <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2">
            {Object.entries(vendorSpend).map(([currency, entries]) => (
              <div key={currency} className="card p-5">
                <p className="mb-3 text-xs uppercase tracking-wide text-muted">By {currency}</p>
                <BarSeries
                  data={entries.map((e) => ({ label: e.label, value: e.value, displayValue: formatCents(e.value, currency) }))}
                  emptyLabel="No wallet spend yet."
                />
              </div>
            ))}
          </div>
        </>
      )}

      {tapsByZone.length > 0 && (
        <>
          <h3 className="mb-3 mt-6 text-sm font-semibold text-muted">Sponsor zone taps</h3>
          <div className="card mb-8 p-5">
            <BarSeries
              data={tapsByZone.map((e) => ({ label: e.label, value: e.value, displayValue: `${e.value} taps` }))}
              emptyLabel="No sponsor taps yet."
            />
          </div>
        </>
      )}
    </div>
  );
}
