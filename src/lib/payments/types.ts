export interface ChargeRequest {
  orderClientId: string;
  amountCents: number;
  /** E.164-ish local format, e.g. "255712345678" — required by real mobile money providers for STK push. */
  phoneNumber?: string;
  /** Which network to charge — "MPESA" | "TIGO" | "AIRTEL" (Airpay Tanzania's only confirmed bankcodes today; HALOTEL/HaloPesa and T-Pesa aren't available yet — see mapNetworkToBankcode in airpay.ts) — unset defaults to MPESA. */
  mobileNetwork?: string;
  /** Bank/card providers only — where the aggregator's hosted page redirects the buyer back to once they've completed (or abandoned) payment there. Ignored by mobile-money providers, which never leave the buyer's own phone. */
  returnUrl?: string;
  description: string;
}

export type ChargeStatus = "PAID" | "PENDING" | "FAILED";

export interface ChargeResult {
  status: ChargeStatus;
  /** Provider's reference for this charge — used to reconcile the webhook callback. */
  reference: string;
  message?: string;
  /** Bank/card providers only — the aggregator's hosted checkout URL the buyer's browser must be sent to next. Mobile-money providers never set this; the buyer confirms on their own phone instead. */
  redirectUrl?: string;
}

/**
 * The buyer-facing choice at checkout — "which family of aggregator handles
 * this charge" — not to be confused with Order.paymentMethod in
 * schema.prisma, which records which concrete provider actually ran
 * ("AIRPAY_ONLINE" | "SELCOM_ONLINE" | "BANK_ONLINE" | ...). This value is
 * only ever a routing input (see getActivePaymentProvider in index.ts); it's
 * never persisted.
 */
export type PaymentMethodChoice = "MOBILE_MONEY" | "BANK_CARD";

export interface PaymentProvider {
  name: string;
  /**
   * The tag this provider's charges get stamped with on
   * Order.paymentMethod/WalletTransaction (see schema.prisma) once a charge
   * is initiated. Lets the verify/poll side (getProviderFor in index.ts)
   * route a PENDING charge back to the provider that created it, without
   * re-deciding routing policy.
   */
  paymentMethod: string;
  /** True once real credentials are configured; false means calls fall through to the simulator. */
  isConfigured(): boolean;
  initiateCharge(req: ChargeRequest): Promise<ChargeResult>;
  /**
   * Resolves a PENDING charge to its final status. Always call this via
   * getProviderFor(order.paymentMethod).verifyCharge(ref) from generic
   * call sites — never import a specific provider's verify function
   * directly, or it silently stops working the moment a charge was routed
   * to a different provider.
   */
  verifyCharge(providerReference: string): Promise<ChargeResult>;
}
