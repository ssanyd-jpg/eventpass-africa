import type { ChargeRequest, ChargeResult, PaymentProvider } from "./types";

/**
 * Selcom Tanzania — stub. Routing (index.ts) and the PaymentProvider
 * interface are wired up so this slots in exactly like airpayProvider once
 * real credentials and API calls are built; isConfigured() is hardcoded
 * false until then, so getActivePaymentProvider("MOBILE_MONEY") always
 * falls through to airpayProvider (also never configured in production
 * today) and then to the simulator — identical to today's behavior.
 *
 * initiateCharge/verifyCharge should be unreachable while isConfigured() is
 * false; they throw rather than silently no-op so a routing bug that
 * reaches them anyway fails loudly instead of pretending to charge someone.
 */
export const selcomProvider: PaymentProvider = {
  name: "SELCOM_TZ",
  paymentMethod: "SELCOM_ONLINE",
  isConfigured: () => false,

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async initiateCharge(_req: ChargeRequest): Promise<ChargeResult> {
    throw new Error("selcomProvider.initiateCharge is not implemented yet — isConfigured() should have kept this unreachable.");
  },

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async verifyCharge(_providerReference: string): Promise<ChargeResult> {
    throw new Error("selcomProvider.verifyCharge is not implemented yet — isConfigured() should have kept this unreachable.");
  },
};
