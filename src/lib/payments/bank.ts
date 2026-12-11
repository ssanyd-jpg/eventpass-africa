import type { ChargeRequest, ChargeResult, PaymentProvider } from "./types";

/**
 * Bank aggregator (TBD which one) — stub. This is the BANK_CARD routing
 * family's only member (see getActivePaymentProvider in index.ts): unlike
 * mobile money, bank/card checkout is expected to be hosted-redirect —
 * initiateCharge should eventually return a ChargeResult.redirectUrl the
 * buyer's browser is sent to, and ChargeRequest.returnUrl is where the
 * aggregator sends them back. Resolution will likely need both a
 * redirect-return leg and a server-to-server webhook, not just polling —
 * see verifyCharge's note below.
 *
 * isConfigured() is hardcoded false until a real integration exists;
 * initiateCharge/verifyCharge throw rather than silently no-op so a
 * routing bug that reaches them anyway fails loudly instead of pretending
 * to charge someone.
 */
export const bankProvider: PaymentProvider = {
  name: "BANK_TZ",
  paymentMethod: "BANK_ONLINE",
  isConfigured: () => false,

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async initiateCharge(_req: ChargeRequest): Promise<ChargeResult> {
    throw new Error("bankProvider.initiateCharge is not implemented yet — isConfigured() should have kept this unreachable.");
  },

  // Still required by the PaymentProvider interface for the poll path (see
  // getProviderFor in index.ts) even if the real integration ends up
  // resolving most charges via webhook instead — a verify entry point is
  // still needed for a buyer who abandons the redirect and never completes
  // the webhook round-trip.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async verifyCharge(_providerReference: string): Promise<ChargeResult> {
    throw new Error("bankProvider.verifyCharge is not implemented yet — isConfigured() should have kept this unreachable.");
  },
};
