import type { PaymentMethodChoice, PaymentProvider } from "./types";
import { simulatedProvider } from "./simulated";
import { airpayProvider } from "./airpay";
import { selcomProvider } from "./selcom";
import { bankProvider } from "./bank";

// Routing policy lives here, and only here: which providers are tried, in
// which order, for each buyer-facing payment method choice. Selcom is tried
// before Airpay within MOBILE_MONEY — Airpay has never gone live in
// production (isConfigured() requires seven AIRPAY_* env vars nothing sets
// today), so it's kept only as a dormant fallback, not a live policy
// choice. Adding a provider means adding it to one of these lists, not
// touching the functions below.
//
// Functions, not top-level consts: a provider import (airpayProvider,
// selcomProvider, bankProvider) must only ever be dereferenced lazily,
// inside a call — several existing tests fully replace
// "@/lib/payments/airpay" with vi.mock(() => ({ verifyAirpayOrder: ... }))
// and never mock "@/lib/payments" itself (they never call
// getActivePaymentProvider, only verifyAirpayOrder directly). A top-level
// const here would eagerly read airpayProvider off that mock the moment
// this module loads — which happens via the shared sync-handlers.ts import
// graph regardless of whether a given test ever calls a function below —
// and crash on the mock's missing export. See pending-topups.test.ts.
function mobileMoneyProviders(): PaymentProvider[] {
  return [selcomProvider, airpayProvider];
}
function bankCardProviders(): PaymentProvider[] {
  return [bankProvider];
}
function allRealProviders(): PaymentProvider[] {
  return [...mobileMoneyProviders(), ...bankCardProviders()];
}

/**
 * The single place that decides which payment provider is active for a
 * given buyer-facing choice (see PaymentMethodChoice in types.ts). Called
 * from handleSellTickets and friends (src/lib/sync-handlers.ts et al.) for
 * every online checkout — falls back to the simulator whenever no provider
 * in that family has credentials configured, which is what makes the
 * online/offline (Option C) split work in dev and in a pilot org that
 * hasn't finished onboarding with any real aggregator yet.
 *
 * `method` defaults to "MOBILE_MONEY" so every existing call site (none of
 * which pass it yet) keeps today's exact behavior — Selcom/Airpay-or-
 * simulator — unchanged. Only a call site that's been deliberately updated
 * to offer the buyer a bank/card choice should ever pass "BANK_CARD".
 */
export function getActivePaymentProvider(method: PaymentMethodChoice = "MOBILE_MONEY"): PaymentProvider {
  const candidates = method === "BANK_CARD" ? bankCardProviders() : mobileMoneyProviders();
  return candidates.find((p) => p.isConfigured()) ?? simulatedProvider;
}

/**
 * The verify/poll-side counterpart to getActivePaymentProvider: given the
 * paymentMethod tag already stamped on an Order/WalletTransaction at charge
 * time (see PaymentProvider.paymentMethod in types.ts), finds the provider
 * that must have created it, so a PENDING charge can be resolved by asking
 * the provider that actually issued it — never by guessing.
 *
 * Defaults to airpayProvider for null/unrecognized tags: every row
 * persisted before this routing layer existed is either "AIRPAY_ONLINE" or
 * something that's never verified at all ("OFFLINE_DEFERRED", "POOL", or
 * legacy null — see schema.prisma's paymentMethod comment), so this
 * preserves exactly today's behavior for every existing row.
 */
export function getProviderFor(paymentMethod: string | null | undefined): PaymentProvider {
  return allRealProviders().find((p) => p.paymentMethod === paymentMethod) ?? airpayProvider;
}

/**
 * Whether checkout should attempt a real online charge at all. "online"
 * requires both at least one fully-configured real provider (env vars — the
 * same check getActivePaymentProvider uses) and a connected device to reach
 * it; missing either one means checkout should stay on the instant-PAID,
 * reconcile-later offline path instead. Device connectivity isn't
 * something this module can observe on its own (it isn't browser code),
 * so the caller passes it in — see useOnlineStatus in src/lib/sync-engine.ts.
 */
export function getPaymentMode(deviceOnline: boolean): "online" | "offline" {
  return allRealProviders().some((p) => p.isConfigured()) && deviceOnline ? "online" : "offline";
}

export type { ChargeRequest, ChargeResult, ChargeStatus, PaymentMethodChoice, PaymentProvider } from "./types";
