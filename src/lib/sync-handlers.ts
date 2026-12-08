import crypto from "crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { generateTicketCode, slugify, formatCents, formatDate } from "@/lib/format";
import { sendNotification } from "@/lib/notifications";
import { CURRENCY_CODES, DEFAULT_CURRENCY } from "@/lib/currency";
import { getActivePaymentProvider } from "@/lib/payments";
import { verifyAirpayOrder } from "@/lib/payments/airpay";
import { normalizeTanzaniaPhone } from "@/lib/sms";
import { buildOrderConfirmationHtml, buildExhibitorBookingConfirmationHtml } from "@/lib/email";
import { computeGunTimeOffsetSeconds, computeSplitTimeSeconds } from "@/lib/timing";
import { EVENT_TYPES } from "@/lib/event-modes";
import { releaseWaitlistCapacity, convertWaitlistEntry, sendWaitlistClosureNotifications } from "@/lib/waitlist";
import { currentPriceCents, validatePricingTiers } from "@/lib/pricing";
import { sendGroupInvite } from "@/lib/whatsapp-group";
import { dictionaries, type Locale, type TranslationKey } from "@/lib/i18n";
import { deriveTicketSecret, verifyRotatingProof, parseScannedTicketCode } from "@/lib/ticket-rotation";

// Pure server-side template lookup, same pattern as waitlist.ts/
// post-event-memory.ts's own local translate() — no per-user locale exists
// on User today, so every call site here defaults to "en".
function translate(locale: Locale, key: TranslationKey, vars?: Record<string, string | number>): string {
  const template = dictionaries[locale][key] ?? dictionaries.en[key] ?? key;
  if (!vars) return template;
  return Object.entries(vars).reduce((acc, [name, value]) => acc.replaceAll(`{${name}}`, String(value)), template as string);
}

// Core business logic behind POST /api/sync/push, extracted out of the
// route file so it can be exercised directly in tests without going
// through HTTP/session plumbing (Next.js route files may only export
// recognized route handlers, e.g. GET/POST, not arbitrary helpers).

const ticketTypeInputSchema = z.object({
  clientId: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string().max(500).optional(),
  priceCents: z.number().int().min(0),
  quantityTotal: z.number().int().min(1),
});

export const VENDOR_CATEGORIES = ["Food", "Merchandise", "Services", "Other"] as const;
export const SPONSOR_TIERS = ["Platinum", "Gold", "Silver", "Bronze", "Other"] as const;
export const REGISTRATION_QUESTION_TYPES = ["TEXT", "SELECT", "CHECKBOX"] as const;
export const DISCOUNT_TYPES = ["PERCENT_OFF", "FIXED_AMOUNT_OFF"] as const;

const registrationQuestionInputSchema = z.object({
  id: z.string().optional(),
  clientId: z.string().min(1),
  label: z.string().min(1).max(200),
  type: z.enum(REGISTRATION_QUESTION_TYPES),
  options: z.string().max(1000).optional(),
  required: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

// Session 27 — one price step of a TIERED ticket type. id present means an
// update to an existing tier; absent means create (resolved by clientId) —
// same id-or-clientId shape as registrationQuestionInputSchema.
const pricingTierInputSchema = z.object({
  id: z.string().optional(),
  clientId: z.string().min(1),
  label: z.string().max(60).nullable().optional(),
  fromQuantity: z.number().int().min(0),
  priceCents: z.number().int().min(0),
});

// ticketTypeId may reference a real, already-persisted TicketType.id, OR
// (when a code is created in the same save as the ticket type it applies
// to) that ticket type's clientId — handleEditEvent resolves this after its
// ticketTypes upsert loop runs. See the cross-reference-resolution note there.
const discountCodeInputSchema = z.object({
  id: z.string().optional(),
  clientId: z.string().min(1),
  code: z.string().min(3).max(20),
  type: z.enum(DISCOUNT_TYPES),
  ticketTypeId: z.string().min(1),
  percentOff: z.number().int().min(1).max(100).optional(),
  amountOffCents: z.number().int().min(1).optional(),
  maxRedemptions: z.number().int().min(1).optional(),
  expiresAt: z.string().optional(),
  active: z.boolean().optional(),
});

export const payloadSchemas = {
  CREATE_EVENT: z.object({
    eventId: z.string().min(1),
    title: z.string().min(1).max(120),
    description: z.string().max(4000).optional(),
    category: z.string().min(1).max(40),
    venue: z.string().min(1).max(120),
    city: z.string().min(1).max(120),
    startsAt: z.string().min(1),
    endsAt: z.string().nullable().optional(),
    imageUrl: z.string().min(1),
    currency: z.enum(CURRENCY_CODES).optional(),
    ticketTypes: z.array(ticketTypeInputSchema).min(1),
  }),
  SELL_TICKETS: z.object({
    clientId: z.string().min(1),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    items: z
      .array(
        z.object({
          ticketTypeId: z.string().min(1),
          quantity: z.number().int().min(1).max(50),
          codes: z.array(z.string().min(1).max(40)).optional(),
        })
      )
      .min(1),
    answers: z.array(z.object({ questionId: z.string().min(1), value: z.string().max(2000) })).optional(),
    waiverAccepted: z.boolean().optional(),
    // Never trusted for the actual discount math — the client can't
    // pre-validate a code offline (codes don't ride in the public event
    // pull), so this is re-looked-up and re-validated server-side inside
    // handleSellTickets. An invalid/inapplicable code never blocks the
    // sale — see the soft-fail discount block below.
    discountCode: z.string().max(40).optional(),
    // Omitted entirely = legacy/pre-payment-feature behavior: no charge
    // attempt, instant PAID/NEEDS_REVIEW exactly as before this field
    // existed. AIRPAY_ONLINE requires a phoneNumber (can't STK-push without
    // one); mobileNetwork stays optional like TOPUP_WALLET's, since Airpay
    // itself defaults an unset network to MPESA.
    paymentMethod: z.enum(["AIRPAY_ONLINE", "OFFLINE_DEFERRED"]).optional(),
    phoneNumber: z.string().min(6).max(20).optional(),
    // Airpay Tanzania's only confirmed bankcodes today — see
    // mapNetworkToBankcode in airpay.ts. HALOTEL/HaloPesa and T-Pesa aren't
    // available on their side yet, so they're not accepted here either.
    mobileNetwork: z.enum(["MPESA", "TIGO", "AIRTEL"]).optional(),
    // Session 13 — group/family checkout. When present, every ticket being
    // purchased in this order is named for one member and linked to one
    // shared wallet (see handleSellTickets). memberNames maps 1:1 onto the
    // flattened tickets this order creates, in the same order items are
    // listed/expanded — enforced below, since a mismatch would silently
    // misattribute wristbands to the wrong person.
    group: z.object({
      name: z.string().min(1).max(120),
      memberNames: z.array(z.string().min(1).max(80)).min(1).max(50),
    }).optional(),
  }).superRefine((val, ctx) => {
    if (val.paymentMethod === "AIRPAY_ONLINE" && !val.phoneNumber) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["phoneNumber"], message: "phoneNumber is required for AIRPAY_ONLINE." });
    }
    if (val.group) {
      const totalQty = val.items.reduce((sum, i) => sum + i.quantity, 0);
      if (val.group.memberNames.length !== totalQty) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["group", "memberNames"], message: "memberNames must have exactly one name per ticket." });
      }
    }
  }),
  CHECK_IN: z.object({
    clientId: z.string().min(1),
    ticketCode: z.string().min(1).max(40),
    eventId: z.string().min(1),
    scannedAt: z.string().optional(),
  }),
  ADD_MOBILE_MONEY_ACCOUNT: z.object({
    clientId: z.string().min(1),
    provider: z.enum(["MPESA_TZ", "TIGO_PESA", "AIRTEL_MONEY", "HALOPESA"]),
    phoneNumber: z.string().min(6).max(20),
    accountName: z.string().min(1).max(120),
  }),
  EDIT_EVENT: z.object({
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    title: z.string().min(1).max(120).optional(),
    description: z.string().max(4000).optional(),
    category: z.string().min(1).max(40).optional(),
    venue: z.string().min(1).max(120).optional(),
    city: z.string().min(1).max(120).optional(),
    startsAt: z.string().min(1).optional(),
    imageUrl: z.string().min(1).optional(),
    currency: z.enum(CURRENCY_CODES).optional(),
    ticketTypes: z
      .array(
        z.object({
          id: z.string().optional(),
          clientId: z.string().min(1),
          name: z.string().min(1).max(80),
          description: z.string().max(500).optional(),
          priceCents: z.number().int().min(0),
          quantityTotal: z.number().int().min(1),
          // Session 14 — explicit VIP fast-track opt-in, independent of name.
          isFastTrack: z.boolean().optional(),
          // Session 27 — FIXED | TIERED, see PricingTier's schema comment.
          pricingStrategy: z.enum(["FIXED", "TIERED"]).optional(),
          pricingTiers: z.array(pricingTierInputSchema).optional(),
          // Session 29 — see TicketType.physicalCapacity's schema comment.
          // null clears it (no more density monitoring for this zone).
          physicalCapacity: z.number().int().min(0).nullable().optional(),
          // Session 41 — see TicketType.kind's schema comment. Deliberately
          // excludes "EXHIBITOR_STAFF_PASS" — a client can never create or
          // edit a companion row directly, only handleEditEvent itself does.
          kind: z.enum(["GENERAL", "EXHIBITOR_SPACE"]).optional(),
          exhibitorZone: z.string().max(80).nullable().optional(),
          dimensionsLabel: z.string().max(60).nullable().optional(),
          staffPassesPerSpace: z.number().int().min(0).max(50).optional(),
          // Fungible wallet credit bundled into this ticket type — see
          // TicketType.includedCreditCents's schema comment. 0/unset = none.
          includedCreditCents: z.number().int().min(0).optional(),
        })
      )
      .optional(),
    vendorApplicationsOpen: z.boolean().optional(),
    vendorStallFeeCents: z.number().int().min(0).optional(),
    // Session 41 — see Event.exhibitorBookingEnabled's schema comment.
    exhibitorBookingEnabled: z.boolean().optional(),
    exhibitorBookingCutoffHours: z.number().int().min(0).optional(),
    waiverText: z.string().max(8000).nullable().optional(),
    // Session 11 — optional end datetime and the carry-over opt-in toggle.
    endsAt: z.string().nullable().optional(),
    carryOverEnabled: z.boolean().optional(),
    // Session 37 — organiser opt-in for peer-to-peer wallet transfers.
    transferEnabled: z.boolean().optional(),
    // Organiser opt-in for the rotating in-app ticket QR — see
    // src/lib/ticket-rotation.ts.
    rotatingQrEnabled: z.boolean().optional(),
    // Session 12 — GENERAL | MARATHON | CONFERENCE. Session 14 added
    // FOOTBALL (display-only, no dedicated tooling — unlike MARATHON).
    // Session 22 added CONCERT | FESTIVAL — see EVENT_TYPES in event-modes.ts,
    // the single source of truth this now validates against.
    eventType: z.enum(EVENT_TYPES).optional(),
    registrationQuestions: z.array(registrationQuestionInputSchema).optional(),
    discountCodes: z.array(discountCodeInputSchema).optional(),
    // Same exact shape as registrationQuestions — post-event survey
    // questions, reusing registrationQuestionInputSchema verbatim rather
    // than duplicating it (see the SurveyQuestion schema comment).
    surveyQuestions: z.array(registrationQuestionInputSchema).optional(),
  }),
  CANCEL_EVENT: z.object({
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
  }),
  REFUND_ORDER: z.object({
    clientId: z.string().min(1),
    orderId: z.string().min(1),
    orderClientId: z.string().nullable().optional(),
  }),
  // Deliberately excludes feeStatus/stallFeeCents/currency — the server
  // derives these from the event itself rather than trusting client input,
  // same discipline SELL_TICKETS uses for totalCents.
  APPLY_VENDOR: z.object({
    clientId: z.string().min(1),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    name: z.string().min(1).max(120),
    category: z.enum(VENDOR_CATEGORIES),
    description: z.string().max(1000).optional(),
    contactEmail: z.string().email().max(160),
    contactPhone: z.string().min(6).max(20),
  }),
  ADD_VENDOR: z.object({
    clientId: z.string().min(1),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    name: z.string().min(1).max(120),
    category: z.enum(VENDOR_CATEGORIES),
    description: z.string().max(1000).optional(),
    contactEmail: z.string().email().max(160).optional(),
    contactPhone: z.string().min(6).max(20).optional(),
    boothNumber: z.string().max(20).optional(),
    badgeCode: z.string().min(1).max(40),
    feeStatus: z.enum(["NONE", "PAID"]).optional(),
  }),
  ADD_SPONSOR: z.object({
    clientId: z.string().min(1),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    name: z.string().min(1).max(120),
    tier: z.enum(SPONSOR_TIERS),
    description: z.string().max(1000).optional(),
    contactEmail: z.string().email().max(160).optional(),
    contactPhone: z.string().min(6).max(20).optional(),
    feeCents: z.number().int().min(0).optional(),
    feeStatus: z.enum(["NONE", "PAID"]).optional(),
  }),
  APPROVE_VENDOR: z.object({
    vendorId: z.string().min(1),
    vendorClientId: z.string().nullable().optional(),
    boothNumber: z.string().max(20).optional(),
    badgeCode: z.string().min(1).max(40),
  }),
  REJECT_VENDOR: z.object({
    vendorId: z.string().min(1),
    vendorClientId: z.string().nullable().optional(),
  }),
  CHECK_IN_VENDOR: z.object({
    clientId: z.string().min(1),
    badgeCode: z.string().min(1).max(40),
    eventId: z.string().min(1),
    scannedAt: z.string().optional(),
  }),
  CREATE_WALLET: z.object({
    clientId: z.string().min(1),
    code: z.string().min(1).max(40),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
  }),
  // Session 11: register a wallet for a new event by carrying a positive
  // balance over from a wallet at a previous, already-ended event by the
  // same organisation. Same shape as CREATE_WALLET plus the source wallet
  // id — the server re-verifies every eligibility condition (see
  // handleCarryOverWallet), the client's own findCarryOverCandidate check
  // is only what decides whether to offer the prompt.
  CARRY_OVER_WALLET: z.object({
    clientId: z.string().min(1),
    code: z.string().min(1).max(40),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    sourceWalletId: z.string().min(1),
  }),
  // Exactly one of: userId (an already-resolved attendee), email+name (a
  // walk-up attendee with no account yet), or ticketId (Session 13 — a
  // group-member ticket, identified directly by its own id rather than any
  // User at all, since the member may have no account — see
  // handleProvisionCredential's ticketId branch) must be present.
  PROVISION_CREDENTIAL: z.object({
    clientId: z.string().min(1),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    nfcUid: z.string().min(1),
    userId: z.string().min(1).optional(),
    email: z.string().email().optional(),
    name: z.string().min(1).max(120).optional(),
    ticketId: z.string().min(1).optional(),
    // Set only when the provisioning page had to optimistically create a
    // brand-new local Wallet (no existing wallet found for this attendee) —
    // lets the new server-side Wallet row carry the same clientId that
    // local optimistic row used, so applyProvisionCredentialResult can
    // delete-then-replace it the same way applyCreateWalletResult does.
    walletClientId: z.string().min(1).optional(),
  }).superRefine((val, ctx) => {
    if (!val.userId && !val.ticketId && !(val.email && val.name)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "One of userId, ticketId, or email+name is required." });
    }
  }),
  // Wristband replacement — identifies the attendee by their CURRENT
  // (about-to-be-superseded) tag's uid rather than by userId/email, since by
  // the time this op is queued the replace page has already resolved that
  // uid to an attendee via the local credentials/wallets cache (see
  // src/app/scan/[eventId]/replace/page.tsx). No eventId needed: Credential
  // rows are organization-scoped, not event-scoped, and the old uid lookup
  // is already scoped to the caller's own organizationId server-side.
  REPLACE_CREDENTIAL: z.object({
    clientId: z.string().min(1),
    eventId: z.string().min(1),
    oldNfcUid: z.string().min(1),
    newNfcUid: z.string().min(1),
    reason: z.enum(["LOST", "DAMAGED", "STOLEN"]),
  }),
  TOPUP_WALLET: z.object({
    clientId: z.string().min(1),
    walletId: z.string().min(1),
    walletClientId: z.string().nullable().optional(),
    amountCents: z.number().int().min(100).max(50000000),
    phoneNumber: z.string().min(6).max(20).optional(),
    // See SELL_TICKETS's own comment on why HALOTEL isn't in this list.
    mobileNetwork: z.enum(["MPESA", "TIGO", "AIRTEL"]).optional(),
  }),
  CHECK_TOPUP_STATUS: z.object({
    clientId: z.string().min(1),
    walletTransactionId: z.string().min(1),
    walletTransactionClientId: z.string().nullable().optional(),
  }),
  CHECK_ORDER_PAYMENT_STATUS: z.object({
    clientId: z.string().min(1),
    orderId: z.string().min(1),
    orderClientId: z.string().nullable().optional(),
  }),
  // Buyer self-action — same dual orderId/orderClientId lookup shape as
  // CHECK_ORDER_PAYMENT_STATUS, since the buyer taps "Cancel" while the
  // order may or may not have synced yet.
  CANCEL_PENDING_ORDER: z.object({
    clientId: z.string().min(1),
    orderId: z.string().min(1),
    orderClientId: z.string().nullable().optional(),
  }),
  // Organizer-only reconciliation action (see handleMarkOrderPaid) — for
  // when the buyer confirmed on their phone but Airpay's callback/poll
  // never caught it. Same dual-lookup shape as the two ops above.
  MARK_ORDER_PAID: z.object({
    clientId: z.string().min(1),
    orderId: z.string().min(1),
    orderClientId: z.string().nullable().optional(),
  }),
  // Unlike TOPUP_WALLET, phoneNumber/mobileNetwork are required — no real
  // disbursement API exists, so the organizer pays the buyer out manually
  // once approved, and can't do that without knowing where to send it.
  WITHDRAW_WALLET: z.object({
    clientId: z.string().min(1),
    walletId: z.string().min(1),
    walletClientId: z.string().nullable().optional(),
    amountCents: z.number().int().min(100).max(50000000),
    phoneNumber: z.string().min(6).max(20),
    mobileNetwork: z.enum(["MPESA", "TIGO", "AIRTEL", "HALOTEL"]),
  }),
  // Session 37 — peer-to-peer wallet transfer (see wallet-transfer.ts). The
  // recipient is identified by exactly the one field matching `method`; the
  // server re-resolves it rather than trusting a wallet id from the client,
  // so a code entered offline is validated at sync time. Amount limits are
  // deliberately NOT in the schema: a range violation here is a 400 the
  // outbox drops silently, while the lib reports it as a soft decline the
  // sender's row can show.
  INITIATE_WALLET_TRANSFER: z
    .object({
      clientId: z.string().min(1),
      senderWalletId: z.string().min(1),
      senderWalletClientId: z.string().nullable().optional(),
      method: z.enum(["NFC", "CODE", "PHONE"]),
      amountCents: z.number().int().positive(),
      nfcUid: z.string().min(1).max(100).optional(),
      code: z.string().min(1).max(20).optional(),
      phone: z.string().min(6).max(20).optional(),
    })
    .refine(
      (p) => (p.method === "NFC" ? !!p.nfcUid : p.method === "CODE" ? !!p.code : !!p.phone),
      { message: "Missing the recipient identifier for this transfer method" }
    ),
  // Acts on the transfer the INITIATE op created, found via that op's
  // clientId (which the TRANSFER_OUT row carries) — an offline client never
  // learns the transfer's server id.
  COMPLETE_WALLET_TRANSFER: z.object({
    clientId: z.string().min(1),
    senderWalletId: z.string().min(1),
    senderWalletClientId: z.string().nullable().optional(),
    initiateClientId: z.string().min(1),
  }),
  APPROVE_WITHDRAWAL: z.object({
    clientId: z.string().min(1),
    walletTransactionId: z.string().min(1),
    walletTransactionClientId: z.string().nullable().optional(),
  }),
  REJECT_WITHDRAWAL: z.object({
    clientId: z.string().min(1),
    walletTransactionId: z.string().min(1),
    walletTransactionClientId: z.string().nullable().optional(),
    reason: z.string().max(500).optional(),
  }),
  // Deliberately excludes anything currency/fee-derived — the server
  // re-derives currency from the wallet, same discipline SELL_TICKETS uses
  // for totalCents and APPLY_VENDOR uses for feeStatus.
  CHARGE_WALLET: z.object({
    clientId: z.string().min(1),
    walletCode: z.string().min(1).max(40),
    vendorId: z.string().min(1),
    vendorClientId: z.string().nullable().optional(),
    amountCents: z.number().int().min(1),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    scannedAt: z.string().optional(),
    // Optional and nullable — an already-offline-queued charge from before
    // this field existed has no `item` key at all and must still parse (see
    // WalletTransaction.item in prisma/schema.prisma).
    item: z.string().trim().max(120).nullable().optional(),
    // Session 13 — set by the wallet terminal only when the tap that
    // resolved this walletCode was an NFC read (see resolveCodeFromUid):
    // the terminal also looks up that same uid's ticket-linked Credential
    // row locally, so a group wallet's charge can be attributed to the
    // specific member's ticket rather than just the shared wallet. Ignored
    // (harmless) for a non-group wallet or a charge entered/scanned by code.
    attendeeTicketId: z.string().min(1).optional(),
  }),
  // Session 15 — split payment: the wallet's existing balance covers part
  // of the charge, an AirPay top-up for the shortfall covers the rest.
  // walletContributionCents rides along for the audit trail only — the
  // authoritative split is always recomputed server-side in
  // handleSplitPayment against the wallet's actual current balance, never
  // trusted from the client (see the re-verification there). phoneNumber is
  // required (not optional like TOPUP_WALLET's) since there's no split
  // payment without a real STK push to charge.
  SPLIT_PAYMENT: z.object({
    clientId: z.string().min(1),
    walletCode: z.string().min(1).max(40),
    vendorId: z.string().min(1),
    vendorClientId: z.string().nullable().optional(),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    totalAmountCents: z.number().int().min(1),
    walletContributionCents: z.number().int().min(0),
    topUpAmountCents: z.number().int().min(1),
    phoneNumber: z.string().min(6).max(20),
    // See SELL_TICKETS's own comment on why HALOTEL isn't in this list.
    mobileNetwork: z.enum(["MPESA", "TIGO", "AIRTEL"]).optional(),
    item: z.string().trim().max(120).nullable().optional(),
    attendeeTicketId: z.string().min(1).optional(),
  }),
  // Session 28 — vendor terminal Direct Sale: a mobile money charge to a
  // walk-up customer with no wristband, via an AirPay STK push. No
  // walletCode/vendorId at all — unlike CHARGE_WALLET/SPLIT_PAYMENT this
  // never resolves a Wallet or a Vendor stall, only the event and whichever
  // staff account is operating the terminal (session.user.id server-side).
  CHARGE_DIRECT_SALE: z.object({
    clientId: z.string().min(1),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    amountCents: z.number().int().min(1),
    customerPhone: z.string().min(6).max(20),
    // See SELL_TICKETS's own comment on why HALOTEL isn't in this list.
    mobileNetwork: z.enum(["MPESA", "TIGO", "AIRTEL"]),
    item: z.string().trim().max(120).nullable().optional(),
  }),
  // Dual id/clientId lookup, same shape as CHECK_TOPUP_STATUS/
  // CHECK_ORDER_PAYMENT_STATUS — the terminal polls this every 5s while a
  // Direct Sale is PENDING.
  CHECK_DIRECT_SALE_STATUS: z.object({
    clientId: z.string().min(1),
    directSaleId: z.string().min(1),
    directSaleClientId: z.string().nullable().optional(),
  }),
  // Staff "never mind" for a still-PENDING direct sale, same dual-lookup
  // shape as CANCEL_PENDING_ORDER.
  CANCEL_DIRECT_SALE: z.object({
    clientId: z.string().min(1),
    directSaleId: z.string().min(1),
    directSaleClientId: z.string().nullable().optional(),
  }),
  SPONSOR_TAP: z.object({
    clientId: z.string().min(1),
    walletCode: z.string().min(1).max(40),
    sponsorId: z.string().min(1),
    sponsorClientId: z.string().nullable().optional(),
    eventId: z.string().min(1),
    eventClientId: z.string().nullable().optional(),
    scannedAt: z.string().optional(),
    // nullable AND optional — an already-offline-queued tap from before
    // this field existed has no `note` key at all and must still parse.
    note: z.string().trim().max(500).nullable().optional(),
    // A real SponsorCampaign id (or its clientId, for one created in the
    // same offline session) — never a typed code; the scan terminal offers
    // a dropdown of that sponsor's offline-cached campaigns.
    campaignId: z.string().nullable().optional(),
    campaignClientId: z.string().nullable().optional(),
  }),
  ADD_SPONSOR_CAMPAIGN: z.object({
    clientId: z.string().min(1),
    sponsorId: z.string().min(1),
    sponsorClientId: z.string().nullable().optional(),
    name: z.string().min(1).max(120),
    code: z.string().min(2).max(30),
    maxRedemptions: z.number().int().min(1).optional(),
    expiresAt: z.string().nullable().optional(),
  }),
  DEACTIVATE_SPONSOR_CAMPAIGN: z.object({
    clientId: z.string().min(1),
    campaignId: z.string().min(1),
    campaignClientId: z.string().nullable().optional(),
  }),
  // Session 12 — a timing operator's tap at one timing point. Either nfcUid
  // (wristband tap) or ticketCode (QR/manual bib scan) must resolve to the
  // SAME thing server-side: the athlete's ACTIVE, ticket-linked Credential
  // (see resolveCredentialForTiming) — a QR scan is just an alternate input
  // path onto the same credential a wristband tap would hit, not a
  // different kind of record. recordedAt is the scanning device's own
  // clock, not the server's — see ChipTime's schema comment for why that
  // matters for an offline tap synced later.
  RECORD_CHIP_TIME: z
    .object({
      clientId: z.string().min(1),
      eventId: z.string().min(1),
      eventClientId: z.string().nullable().optional(),
      timingPointId: z.string().min(1),
      timingPointClientId: z.string().nullable().optional(),
      nfcUid: z.string().min(1).optional(),
      ticketCode: z.string().min(1).max(40).optional(),
      recordedAt: z.string().min(1),
      // Set only for a "Mark as DNF" tap at the finish timing point — see
      // ChipTime.dnfReason's own schema comment for what this changes
      // downstream (excluded from finish/leaderboard ranking, counted as a
      // DNF with a reason instead).
      dnfReason: z.string().min(1).max(40).optional(),
    })
    .superRefine((val, ctx) => {
      if (!val.nfcUid && !val.ticketCode) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Either nfcUid or ticketCode is required." });
      }
    }),
  // Session 19 — a session scanner's tap into ONE conference session. Same
  // nfcUid-or-ticketCode shape as RECORD_CHIP_TIME above, resolved to the
  // exact same kind of credential (see resolveCredentialForTiming, reused
  // as-is by handleRecordSessionAttendance).
  RECORD_SESSION_ATTENDANCE: z
    .object({
      clientId: z.string().min(1),
      eventId: z.string().min(1),
      eventClientId: z.string().nullable().optional(),
      eventSessionId: z.string().min(1),
      eventSessionClientId: z.string().nullable().optional(),
      nfcUid: z.string().min(1).optional(),
      ticketCode: z.string().min(1).max(40).optional(),
      recordedAt: z.string().min(1),
    })
    .superRefine((val, ctx) => {
      if (!val.nfcUid && !val.ticketCode) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Either nfcUid or ticketCode is required." });
      }
    }),
  // Session 19 — an exhibitor's lead-capture tap at their booth. Resolved
  // the same nfcUid-or-ticketCode way as a session/timing tap — never a
  // wallet code, since capturing a lead has nothing to do with the
  // attendee's wallet (contrast SPONSOR_TAP, which is walletCode-based
  // because it's tied to redemption-cap bookkeeping on the wallet itself).
  CAPTURE_EXHIBITOR_LEAD: z
    .object({
      clientId: z.string().min(1),
      eventId: z.string().min(1),
      eventClientId: z.string().nullable().optional(),
      vendorId: z.string().min(1),
      vendorClientId: z.string().nullable().optional(),
      nfcUid: z.string().min(1).optional(),
      ticketCode: z.string().min(1).max(40).optional(),
      notes: z.string().trim().max(500).nullable().optional(),
    })
    .superRefine((val, ctx) => {
      if (!val.nfcUid && !val.ticketCode) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Either nfcUid or ticketCode is required." });
      }
    }),
} as const;

async function resolveEventId(eventId: string, eventClientId?: string | null) {
  const byId = await prisma.event.findUnique({ where: { id: eventId } });
  if (byId) return byId;
  if (eventClientId) {
    const byClientId = await prisma.event.findUnique({ where: { clientId: eventClientId } });
    if (byClientId) return byClientId;
  }
  return null;
}

export async function handleCreateEvent(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.eventId);

  const existing = await prisma.event.findUnique({
    where: { clientId },
    include: {
      ticketTypes: { include: { pricingTiers: true } },
      organization: { select: { name: true, displayName: true } },
      vendors: { where: { status: "APPROVED" }, select: { id: true, name: true, category: true, boothNumber: true } },
      registrationQuestions: { orderBy: { sortOrder: "asc" } },
    },
  });
  if (existing) {
    return { ok: true, event: shapeEvent(existing, existing.organization.name, existing.organization.displayName) };
  }

  const baseSlug = slugify(String(payload.title));
  let slug = baseSlug;
  let n = 1;
  while (await prisma.event.findUnique({ where: { slug } })) {
    slug = `${baseSlug}-${++n}`;
  }

  const created = await prisma.event.create({
    data: {
      clientId,
      slug,
      title: String(payload.title),
      description: String(payload.description ?? ""),
      category: String(payload.category),
      venue: String(payload.venue),
      city: String(payload.city),
      startsAt: new Date(payload.startsAt),
      endsAt: payload.endsAt ? new Date(payload.endsAt) : null,
      imageUrl: String(payload.imageUrl),
      currency: String(payload.currency ?? DEFAULT_CURRENCY),
      organizationId,
      ticketTypes: {
        create: (payload.ticketTypes as any[]).map((tt) => ({
          clientId: String(tt.clientId),
          name: String(tt.name),
          description: String(tt.description ?? ""),
          priceCents: Number(tt.priceCents),
          quantityTotal: Number(tt.quantityTotal),
        })),
      },
    },
    include: {
      ticketTypes: { include: { pricingTiers: true } },
      organization: { select: { name: true, displayName: true } },
      vendors: { where: { status: "APPROVED" }, select: { id: true, name: true, category: true, boothNumber: true } },
      registrationQuestions: { orderBy: { sortOrder: "asc" } },
    },
  });

  return { ok: true, event: shapeEvent(created, created.organization.name, created.organization.displayName) };
}

// Session 39 — orgDisplayName is the Case A branding override (a distinct
// concept from organizerName above: organizerName is the org's own
// account/legal name, "hosted by"; orgDisplayName is what should replace
// the word "Chaap" in attendee-facing copy, and an organiser may set only
// one or neither). null/undefined means the organiser hasn't configured
// branding — callers fall back to Chaap's own branding themselves.
export function shapeEvent(e: any, organizerName: string, orgDisplayName?: string | null) {
  return {
    id: e.id,
    clientId: e.clientId,
    slug: e.slug,
    title: e.title,
    description: e.description,
    category: e.category,
    venue: e.venue,
    city: e.city,
    startsAt: e.startsAt.toISOString(),
    endsAt: e.endsAt ? e.endsAt.toISOString() : null,
    imageUrl: e.imageUrl,
    status: e.status,
    currency: e.currency,
    carryOverEnabled: e.carryOverEnabled ?? false,
    transferEnabled: e.transferEnabled ?? false,
    // Session 14 fix — previously missing here, which meant
    // applyEditOrCancelEventResult's full db.events.put(server) silently
    // wiped a MARATHON event's eventType/gunStartAt back to undefined on
    // every CREATE_EVENT/EDIT_EVENT/CANCEL_EVENT round-trip (the
    // Timing-link gate and the new FOOTBALL label both depend on this).
    eventType: e.eventType ?? "GENERAL",
    gunStartAt: e.gunStartAt ? e.gunStartAt.toISOString() : null,
    vendorApplicationsOpen: e.vendorApplicationsOpen,
    vendorStallFeeCents: e.vendorStallFeeCents,
    // Session 26 — same "missing here wipes it on every round-trip" fix as
    // eventType/gunStartAt above.
    waitlistEnabled: e.waitlistEnabled ?? false,
    // Session 41 — see TicketType.kind's schema comment.
    exhibitorBookingEnabled: e.exhibitorBookingEnabled ?? false,
    exhibitorBookingCutoffHours: e.exhibitorBookingCutoffHours ?? 0,
    organizationId: e.organizationId,
    organizerName,
    organizationDisplayName: orgDisplayName ?? null,
    createdAt: e.createdAt.toISOString(),
    updatedAt: e.updatedAt.toISOString(),
    // Session 41 — EXHIBITOR_STAFF_PASS companion rows are server-internal
    // bookkeeping only (see TicketType.kind's schema comment) and must never
    // reach a buyer-facing surface: filtered out here before anything else
    // touches this array (public pull, event-editor pull, etc. all go
    // through shapeEvent).
    ticketTypes: e.ticketTypes
      .filter((tt: any) => tt.kind !== "EXHIBITOR_STAFF_PASS")
      .map((tt: any) => ({
      id: tt.id,
      clientId: tt.clientId,
      name: tt.name,
      description: tt.description,
      priceCents: tt.priceCents,
      quantityTotal: tt.quantityTotal,
      quantitySold: tt.quantitySold,
      isFastTrack: tt.isFastTrack ?? false,
      // Session 27 — see PricingTier's own doc comment in schema.prisma.
      pricingStrategy: tt.pricingStrategy ?? "FIXED",
      pricingTiers: (tt.pricingTiers ?? []).map((pt: any) => ({
        id: pt.id,
        clientId: pt.clientId,
        label: pt.label,
        fromQuantity: pt.fromQuantity,
        priceCents: pt.priceCents,
      })),
      // Session 29 — see TicketType.physicalCapacity's schema comment.
      physicalCapacity: tt.physicalCapacity ?? null,
      // Session 41 — see TicketType.kind's schema comment.
      kind: tt.kind ?? "GENERAL",
      exhibitorZone: tt.exhibitorZone ?? null,
      dimensionsLabel: tt.dimensionsLabel ?? null,
      staffPassesPerSpace: tt.staffPassesPerSpace ?? 0,
      // Fungible wallet credit bundled into this ticket type — see
      // TicketType.includedCreditCents's schema comment.
      includedCreditCents: tt.includedCreditCents ?? 0,
    })),
    // Public summary shape only (approved vendors, no contact info) — this
    // is the same `events` Dexie table the public pull writes to, so the
    // shape must match regardless of who's asking. Full vendor detail
    // lives in the separate `vendors` table/pull field.
    vendors: (e.vendors ?? []).map((v: any) => ({
      id: v.id,
      name: v.name,
      category: v.category,
      boothNumber: v.boothNumber,
    })),
    waiverText: e.waiverText ?? null,
    registrationQuestions: (e.registrationQuestions ?? []).map((q: any) => ({
      id: q.id,
      clientId: q.clientId,
      label: q.label,
      type: q.type,
      options: q.options,
      required: q.required,
      sortOrder: q.sortOrder,
    })),
  };
}

export function shapeOrder(o: any) {
  return {
    id: o.id,
    clientId: o.clientId,
    status: o.status,
    totalCents: o.totalCents,
    currency: o.currency,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
    userId: o.userId,
    eventId: o.eventId,
    eventClientId: o.event?.clientId ?? null,
    eventTitle: o.event?.title ?? "",
    items: o.items.map((i: any) => ({
      ticketTypeId: i.ticketTypeId,
      ticketTypeName: i.ticketType.name,
      quantity: i.quantity,
      unitPriceCents: i.unitPriceCents,
      // Session 41 — see TicketType.kind's schema comment.
      ticketTypeKind: i.ticketType.kind ?? "GENERAL",
    })),
    tickets: o.tickets.map((t: any) => ({
      id: t.id,
      clientId: t.clientId,
      code: t.code,
      ticketTypeId: t.ticketTypeId,
      ticketTypeName: t.ticketType.name,
      // Session 14 — denormalized the same way ticketTypeName already is,
      // so the gate scanner's VIP signal works fully offline off the
      // synced order/ticket data, with no separate ticketType lookup.
      isFastTrack: t.ticketType.isFastTrack ?? false,
      checkedIn: t.checkedIn,
      checkedInAt: t.checkedInAt ? t.checkedInAt.toISOString() : null,
      currentHolderUserId: t.currentHolderUserId ?? null,
      ticketGroupId: t.ticketGroupId ?? null,
      ticketGroupName: t.ticketGroup?.name ?? null,
      groupMemberName: t.groupMemberName ?? null,
    })),
    waiverText: o.waiverText ?? null,
    waiverAcceptedAt: o.waiverAcceptedAt ? o.waiverAcceptedAt.toISOString() : null,
    answers: (o.registrationAnswers ?? []).map((a: any) => ({
      questionId: a.questionId,
      questionLabel: a.question.label,
      value: a.value,
    })),
    discountCents: o.discountCents ?? 0,
    discountCode: o.discountCodeText ?? null,
    discountTicketTypeName: o.discountTicketTypeName ?? null,
    providerReference: o.providerReference ?? null,
    providerMessage: o.providerMessage ?? null,
    paymentMethod: o.paymentMethod ?? null,
    // Set only transiently on the return value of handleSellTickets itself
    // (never persisted) — informs the buyer why a typed code didn't apply.
    // Absent on every other shapeOrder call site (pull/replay/refund),
    // which is correct: those don't have this context and shouldn't invent one.
    discountRejectReason: o.discountRejectReason ?? null,
  };
}

// Shared by handleSellTickets' idempotency lookup, its normal order.create,
// and the immediate-payment-decline branch — all three need the same shape
// for shapeOrder to work on the result. Exported so src/lib/ticket-recovery.ts
// can query orders the exact same way instead of hand-rolling a second
// include that could drift from what shapeOrder expects (the way
// src/app/api/sync/pull/route.ts's own independent myOrders shaping already
// has).
export const fullOrderInclude = {
  items: { include: { ticketType: true } },
  tickets: { include: { ticketType: true, ticketGroup: { select: { name: true } } } },
  // organizationId added for handleMarkOrderPaid's ownership check, slug
  // for the retry links in PAYMENT_FAILED notifications, startsAt for the
  // "Date: ..." line in the WhatsApp order-confirmation message (Session
  // 24) — shapeOrder itself reads none of these, so this is a no-op for
  // every other existing caller.
  event: {
    select: { id: true, clientId: true, title: true, organizationId: true, slug: true, startsAt: true, rotatingQrEnabled: true },
  },
  registrationAnswers: { include: { question: true } },
} as const;

export async function handleSellTickets(userId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.order.findUnique({
    where: { clientId },
    include: fullOrderInclude,
  });
  if (existing) {
    // Session 13 replay: re-resolve the shared wallet so a dropped-response
    // retry still gets applySellTicketsResult's local wallet write, same as
    // the first successful call did.
    const existingGroupTicket = existing.tickets.find((t: any) => t.ticketGroupId);
    const existingGroup = existingGroupTicket
      ? await prisma.ticketGroup.findUnique({ where: { id: existingGroupTicket.ticketGroupId! }, include: { sharedWallet: { include: walletInclude } } })
      : null;
    return {
      ok: true,
      order: shapeOrder(existing),
      oversold: existing.status === "NEEDS_REVIEW",
      ticketTypeUpdates: [],
      sharedWallet: existingGroup ? shapeWallet(existingGroup.sharedWallet) : null,
    };
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }

  // Client-side "Continue" gating is a UX nicety only — never trust it for
  // anything that matters, same discipline as APPLY_VENDOR deriving
  // feeStatus server-side rather than trusting client input.
  if (event.waiverText && !payload.waiverAccepted) {
    return { ok: false, reason: "WAIVER_REQUIRED" };
  }

  const items = payload.items as Array<{ ticketTypeId: string; quantity: number; codes?: string[] }>;

  // Session 41 — resolved once, outside the transaction, for two cross-cart
  // checks that need to see every item's kind at once rather than one at a
  // time: (a) reject a cart mixing EXHIBITOR_SPACE with GENERAL items, which
  // keeps "which confirmation template fires" below unambiguous, and (b) the
  // booking-cutoff check, which must only ever apply to exhibitor-space
  // purchases. Checked server-side (never trusting a client-side-only
  // "booking closed" UI state), same discipline as the waiver check above.
  const itemTicketTypeKinds = await prisma.ticketType.findMany({
    where: { id: { in: items.map((i) => i.ticketTypeId) } },
    select: { id: true, kind: true },
  });
  const kindById = new Map(itemTicketTypeKinds.map((tt) => [tt.id, tt.kind ?? "GENERAL"]));
  const hasExhibitorSpaceItem = items.some((i) => kindById.get(i.ticketTypeId) === "EXHIBITOR_SPACE");
  const hasGeneralItem = items.some((i) => kindById.get(i.ticketTypeId) !== "EXHIBITOR_SPACE");
  if (hasExhibitorSpaceItem && hasGeneralItem) {
    return { ok: false, reason: "MIXED_CART_NOT_SUPPORTED" };
  }
  if (hasExhibitorSpaceItem && event.exhibitorBookingCutoffHours > 0) {
    const cutoff = new Date(event.startsAt.getTime() - event.exhibitorBookingCutoffHours * 3600_000);
    if (new Date() > cutoff) {
      return { ok: false, reason: "EXHIBITOR_BOOKING_CLOSED" };
    }
  }

  // AIRPAY_ONLINE charges the buyer BEFORE any inventory is touched — a
  // hard-declined charge (e.g. no phone number) must never reserve tickets.
  // Mirrors handleTopupWallet's exact ordering: initiateCharge happens
  // outside/before the inventory-mutating $transaction.
  let charge: { status: "PAID" | "PENDING" | "FAILED"; reference: string; message?: string } | null = null;
  // Persisted on the order itself (see Order.buyerPhone's schema comment) so
  // src/lib/purchase-velocity.ts can look across orders, not just each
  // user's current (overwritable) User.phone. null for anything that never
  // collected a checkout phone (OFFLINE_DEFERRED, free tickets, POOL).
  let buyerPhone: string | null = null;
  if (payload.paymentMethod === "AIRPAY_ONLINE") {
    let precheckTotalCents = 0;
    for (const item of items) {
      const tt = await prisma.ticketType.findUnique({
        where: { id: item.ticketTypeId },
        select: { priceCents: true, pricingStrategy: true, quantitySold: true, pricingTiers: true },
      });
      if (tt) precheckTotalCents += currentPriceCents(tt, tt.pricingTiers) * item.quantity;
    }

    // Every selected ticket type is free (e.g. all priceCents 0) — nothing
    // to charge, so skip AirPay entirely rather than initiating a
    // zero-amount STK push (the provider isn't guaranteed to handle that
    // sanely). charge stays null, same as the no-paymentMethod legacy path
    // below, so the order falls straight through to instant PAID.
    if (precheckTotalCents > 0) {
      // Opportunistic capture — this checkout phone number is the only
      // source SMS notifications have to reach this buyer at all (see
      // src/lib/sms.ts and User.phone's own doc comment in schema.prisma).
      // Persisted regardless of how the charge below resolves, so even a
      // FAILED attempt's retry SMS later in this same function has a number
      // to send to. `phone` is unique (it also doubles as the phone-OTP
      // sign-in key — see auth.ts), so this can collide with a different
      // account that already claimed the same number; never let that fail
      // the charge over a best-effort contact-info write.
      const normalizedPhone = normalizeTanzaniaPhone(String(payload.phoneNumber));
      buyerPhone = normalizedPhone;
      await prisma.user.update({ where: { id: userId }, data: { phone: normalizedPhone } }).catch((err) => {
        if (err?.code !== "P2002") throw err;
      });

      const provider = getActivePaymentProvider();
      charge = await provider.initiateCharge({
        orderClientId: clientId,
        amountCents: precheckTotalCents,
        phoneNumber: String(payload.phoneNumber),
        mobileNetwork: payload.mobileNetwork ? String(payload.mobileNetwork) : undefined,
        description: `Tickets — ${event.title}`,
      });

      if (charge.status === "FAILED") {
        // No inventory was ever reserved — persist a terminal order anyway
        // (rather than returning ok: false with nothing saved) so the
        // buyer's optimistic local PENDING order has something real to
        // reconcile to; see applySellTicketsResult in sync-engine.ts.
        const failedOrder = await prisma.order.create({
          data: {
            clientId,
            status: "PAYMENT_FAILED",
            totalCents: precheckTotalCents,
            currency: event.currency,
            waiverText: event.waiverText ?? null,
            waiverAcceptedAt: payload.waiverAccepted ? new Date() : null,
            paymentMethod: "AIRPAY_ONLINE",
            buyerPhone,
            providerReference: charge.reference || null,
            providerMessage: charge.message ?? null,
            userId,
            eventId: event.id,
          },
          include: fullOrderInclude,
        });

        const buyer = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true, phone: true } });
        if (buyer) {
          const retryUrl = `${process.env.NEXTAUTH_URL ?? ""}/events/${event.slug}`;
          const declineReason = charge.message ? `: ${charge.message}` : ".";
          await sendNotification({
            type: "ORDER_PAYMENT_FAILED",
            channel: "EMAIL",
            recipient: buyer.email,
            subject: `Payment failed for ${event.title}`,
            body: `Hi ${buyer.name}, your mobile money payment for ${event.title} could not be completed${declineReason} No tickets were issued and nothing was charged. Try again: ${retryUrl}`,
            html: `<p>Hi ${buyer.name}, your mobile money payment for ${event.title} could not be completed${declineReason}</p><p>No tickets were issued and nothing was charged.</p><p><a href="${retryUrl}">Try again</a></p>`,
          });
          if (buyer.phone) {
            await sendNotification({
              type: "ORDER_PAYMENT_FAILED",
              channel: "WHATSAPP",
              recipient: buyer.phone,
              subject: "Payment failed",
              body: `❌ Payment failed for ${event.title}. Tap here to try again: ${retryUrl}`,
            });
          }
        }
        return { ok: true, order: shapeOrder(failedOrder), oversold: false, ticketTypeUpdates: [] };
      }
      // charge.status is PENDING (Airpay's real provider always returns this)
      // or PAID (the simulator, or a rare synchronous-approve) — fall through
      // into the normal inventory-reserving transaction either way.
    }
  }

  let oversold = false;
  let totalCents = 0;
  // Accumulated in the main items loop only — never inside the
  // EXHIBITOR_STAFF_PASS fan-out below, whose synthetic companion rows never
  // carry credit. Credited after the order resolves (see below).
  let totalIncludedCreditCents = 0;
  const ticketTypeUpdates: Array<{ id: string; quantitySold: number }> = [];
  // Ticket types that crossed from "capacity remaining" to "sold out" in
  // this exact sale — collected inside the transaction (where the
  // before/after quantitySold values are both at hand) and notified after
  // it commits, same split as the buyer confirmation below.
  const soldOutTicketTypeIds: string[] = [];

  const { order, discountRejectReason, sharedWallet } = await prisma.$transaction(async (tx) => {
    const orderItemsData: any[] = [];
    const ticketsData: any[] = [];

    for (const item of items) {
      const tt = await tx.ticketType.findUnique({
        where: { id: item.ticketTypeId },
        include: { pricingTiers: true, staffPassTicketType: true },
      });
      if (!tt) continue;

      if (tt.quantitySold + item.quantity > tt.quantityTotal) {
        oversold = true;
      }
      if (tt.quantitySold < tt.quantityTotal && tt.quantitySold + item.quantity >= tt.quantityTotal) {
        soldOutTicketTypeIds.push(tt.id);
      }

      // Priced against quantitySold as of this read, before the increment
      // below — the buyer pays the tier that was current the instant their
      // purchase claimed inventory, matching the precheck above.
      const unitPriceCents = currentPriceCents(tt, tt.pricingTiers);

      const updatedTt = await tx.ticketType.update({
        where: { id: tt.id },
        data: { quantitySold: { increment: item.quantity } },
      });
      ticketTypeUpdates.push({ id: updatedTt.id, quantitySold: updatedTt.quantitySold });

      totalCents += unitPriceCents * item.quantity;
      totalIncludedCreditCents += (tt.includedCreditCents ?? 0) * item.quantity;
      orderItemsData.push({
        ticketTypeId: tt.id,
        quantity: item.quantity,
        unitPriceCents,
      });

      for (let i = 0; i < item.quantity; i++) {
        // Reuse the buyer-visible code generated at purchase time when
        // present — falls back to generating one only for older/offline
        // clients that didn't send codes yet.
        ticketsData.push({
          code: item.codes?.[i] ?? generateTicketCode(),
          eventId: event.id,
          ticketTypeId: tt.id,
          // Default-opted-in whenever the event already has the WhatsApp
          // group feature on at purchase time — see Event.whatsappGroupLink's
          // own doc comment on why this doesn't also require a link to be
          // set yet (the organiser may paste it in later).
          whatsappGroupOptedIn: event.whatsappGroupEnabled,
        });
      }

      // Session 41 — bundled exhibitor-staff-pass fan-out. Each booked space
      // auto-issues staffPassesPerSpace zero-price Tickets against its
      // auto-managed companion TicketType (see TicketType.kind's schema
      // comment for why these are real Tickets, not Credential rows: they
      // need their own scannable code and checkedIn state, which only
      // Ticket provides). Reuses every piece of state the space's own block
      // above already set up (oversold/ticketTypeUpdates/orderItemsData/
      // ticketsData, generateTicketCode) — no new transaction, no new
      // concurrency handling.
      if (tt.kind === "EXHIBITOR_SPACE" && tt.staffPassesPerSpace > 0 && tt.staffPassTicketType) {
        const passTt = tt.staffPassTicketType;
        const passQty = tt.staffPassesPerSpace * item.quantity;

        if (passTt.quantitySold + passQty > passTt.quantityTotal) {
          oversold = true;
        }

        const updatedPassTt = await tx.ticketType.update({
          where: { id: passTt.id },
          data: { quantitySold: { increment: passQty } },
        });
        ticketTypeUpdates.push({ id: updatedPassTt.id, quantitySold: updatedPassTt.quantitySold });

        orderItemsData.push({ ticketTypeId: passTt.id, quantity: passQty, unitPriceCents: 0 });
        for (let i = 0; i < passQty; i++) {
          ticketsData.push({
            code: generateTicketCode(),
            eventId: event.id,
            ticketTypeId: passTt.id,
            whatsappGroupOptedIn: event.whatsappGroupEnabled,
          });
        }
      }
    }

    // Session 13 — group/family checkout: every ticket just built above gets
    // linked to one TicketGroup and named for one member, sharing one Wallet
    // (the lead buyer's own wallet for this event, flagged isGroupWallet)
    // that every member's later-provisioned wristband will draw from — see
    // handleProvisionCredential's ticketId path. Reuses an existing group
    // for this lead+event if one already exists (buying a second batch of
    // group tickets just adds more members) rather than trying to create a
    // second one — TicketGroup.sharedWalletId is unique, mirroring Wallet's
    // own one-per-user-per-event constraint, so there's at most one group
    // per lead per event to find or create.
    let sharedWalletFull: any = null;
    if (payload.group) {
      const memberNames = (payload.group.memberNames as string[]).map((n) => String(n).trim());

      let sharedWallet = await tx.wallet.findUnique({
        where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: userId } },
      });
      if (!sharedWallet) {
        sharedWallet = await tx.wallet.create({
          data: {
            code: generateTicketCode(),
            eventId: event.id,
            ownerUserId: userId,
            currency: event.currency,
            isGroupWallet: true,
          },
        });
      } else if (!sharedWallet.isGroupWallet) {
        sharedWallet = await tx.wallet.update({ where: { id: sharedWallet.id }, data: { isGroupWallet: true } });
      }

      let group = await tx.ticketGroup.findUnique({ where: { sharedWalletId: sharedWallet.id } });
      if (!group) {
        group = await tx.ticketGroup.create({
          data: {
            name: String(payload.group.name).trim(),
            eventId: event.id,
            leadUserId: userId,
            sharedWalletId: sharedWallet.id,
          },
        });
      }

      ticketsData.forEach((t, i) => {
        t.ticketGroupId = group!.id;
        t.groupMemberName = memberNames[i] ?? null;
      });

      sharedWalletFull = await tx.wallet.findUniqueOrThrow({ where: { id: sharedWallet.id }, include: walletInclude });
    }

    // Filtered against this event's real questions, defensive against a
    // stale/tampered client — mirrors the silent-skip-on-not-found behavior
    // the ticketType lookup above already applies.
    const validQuestionIds = new Set(
      (await tx.registrationQuestion.findMany({ where: { eventId: event.id }, select: { id: true } })).map((q) => q.id)
    );
    const answersData = ((payload.answers ?? []) as Array<{ questionId: string; value: string }>)
      .filter((a) => validQuestionIds.has(a.questionId))
      .map((a) => ({ questionId: a.questionId, value: String(a.value) }));

    // Discount codes are re-looked-up and re-validated entirely server-side
    // — the client can't pre-validate offline (codes deliberately don't
    // ride in the public event pull, so a browser can't enumerate an
    // organizer's promo codes). Never a hard reject: like the oversell
    // check above, an invalid/expired/exhausted/inapplicable code doesn't
    // block the sale, it just doesn't apply — the order still completes at
    // full price with a reason reported back for the buyer to see.
    const rawCode = payload.discountCode ? String(payload.discountCode).trim().toUpperCase() : null;
    let discountCents = 0;
    let discountRejectReason: string | null = null;
    let appliedDiscount: { id: string; code: string; ticketTypeName: string } | null = null;

    if (rawCode) {
      const dc = await tx.discountCode.findUnique({
        where: { eventId_code: { eventId: event.id, code: rawCode } },
        include: { ticketType: { include: { pricingTiers: true } } },
      });
      const matchingItem = dc ? items.find((it) => it.ticketTypeId === dc.ticketTypeId) : undefined;

      if (!dc) discountRejectReason = "DISCOUNT_NOT_FOUND";
      else if (!dc.active) discountRejectReason = "DISCOUNT_INACTIVE";
      else if (dc.expiresAt && dc.expiresAt < new Date()) discountRejectReason = "DISCOUNT_EXPIRED";
      else if (dc.maxRedemptions != null && dc.redemptionCount >= dc.maxRedemptions) discountRejectReason = "DISCOUNT_MAX_REDEEMED";
      else if (!matchingItem) discountRejectReason = "DISCOUNT_NOT_APPLICABLE";
      else {
        // CAS on redemptionCount — same discipline as handleChargeWallet's
        // balanceCents updateMany, so two buyers racing the last redemption
        // slot can't both win.
        const res = await tx.discountCode.updateMany({
          where: {
            id: dc.id,
            active: true,
            OR: [{ maxRedemptions: null }, { redemptionCount: { lt: dc.maxRedemptions ?? 0 } }],
          },
          data: { redemptionCount: { increment: 1 } },
        });
        if (res.count === 1) {
          const lineTotalCents = currentPriceCents(dc.ticketType, dc.ticketType.pricingTiers) * matchingItem.quantity;
          discountCents = dc.type === "PERCENT_OFF"
            ? Math.round(lineTotalCents * ((dc.percentOff ?? 0) / 100))
            : Math.min(dc.amountOffCents ?? 0, lineTotalCents);
          appliedDiscount = { id: dc.id, code: rawCode, ticketTypeName: dc.ticketType.name };
        } else {
          discountRejectReason = "DISCOUNT_MAX_REDEEMED"; // lost the race
        }
      }
    }
    const finalTotalCents = Math.max(0, totalCents - discountCents);

    // Oversold always wins as NEEDS_REVIEW regardless of payment path — that
    // pre-existing behavior is unrelated to whether a charge is pending.
    // Otherwise a PENDING charge (Airpay's real, always-returned status)
    // leaves the order PENDING until handleCheckOrderPaymentStatus confirms
    // it; a PAID charge (simulator) or no payment method at all is the
    // legacy instant-PAID path, unchanged.
    const status = oversold ? "NEEDS_REVIEW" : charge?.status === "PENDING" ? "PENDING" : "PAID";

    const created = await tx.order.create({
      data: {
        clientId,
        status,
        totalCents: finalTotalCents,
        currency: event.currency,
        waiverText: event.waiverText ?? null,
        waiverAcceptedAt: payload.waiverAccepted ? new Date() : null,
        discountCodeId: appliedDiscount?.id ?? null,
        discountCodeText: appliedDiscount?.code ?? null,
        discountTicketTypeName: appliedDiscount?.ticketTypeName ?? null,
        discountCents,
        paymentMethod: payload.paymentMethod ?? null,
        buyerPhone,
        providerReference: charge?.reference ?? null,
        providerMessage: charge?.message ?? null,
        userId,
        eventId: event.id,
        items: { create: orderItemsData },
        tickets: { create: ticketsData },
        registrationAnswers: { create: answersData },
      },
      include: fullOrderInclude,
    });

    if (totalIncludedCreditCents > 0 && (status === "PAID" || status === "NEEDS_REVIEW")) {
      await creditTicketBundledWallet(tx, {
        eventId: event.id,
        ownerUserId: userId,
        currency: event.currency,
        orderId: created.id,
        totalCreditCents: totalIncludedCreditCents,
      });
    }

    return { order: created, discountRejectReason, sharedWallet: sharedWalletFull };
    // Neon's pooled connection needs `pgbouncer=true` for interactive
    // transactions to commit correctly at all (see DEPLOYMENT.md) — that
    // makes Prisma hold one connection for the whole transaction, which
    // needs more than the 5s default when each statement is a real network
    // round-trip rather than a local one.
  }, { timeout: 15000, maxWait: 10000 });

  // A ticket type that just crossed into sold-out territory — tell the org
  // OWNER via WhatsApp so they notice before a buyer complains, mirroring
  // the dashboard's own SoldOutCallout. Idempotent the same way
  // sendRenewalOffer (season-renewal.ts) is: the ticket type's id rides
  // inside `subject`, so a NotificationLog row for it already existing is
  // proof this was sent before — never resent, even on a retried/replayed
  // call with the same clientId (which wouldn't reach this far a second
  // time anyway) or a later sale that pushes the same ticket type further
  // past capacity (oversold).
  for (const ticketTypeId of soldOutTicketTypeIds) {
    const subject = `Ticket type sold out — ${ticketTypeId}`;
    const alreadySent = await prisma.notificationLog.findFirst({
      where: { type: "TICKET_TYPE_SOLD_OUT", subject },
    });
    if (alreadySent) continue;

    const soldOutTt = await prisma.ticketType.findUnique({ where: { id: ticketTypeId }, select: { name: true } });
    const owner = await prisma.organizationMembership.findFirst({
      where: { organizationId: event.organizationId, role: "OWNER" },
      include: { user: { select: { phone: true } } },
    });
    if (!soldOutTt || !owner?.user.phone) continue;

    const dashboardLink = `${process.env.NEXTAUTH_URL ?? ""}/dashboard/events/${event.id}`;
    await sendNotification({
      type: "TICKET_TYPE_SOLD_OUT",
      channel: "WHATSAPP",
      recipient: owner.user.phone,
      subject,
      body: `🎟 Your ${soldOutTt.name} tickets for ${event.title} just sold out! Tap here to add more capacity: ${dashboardLink}`,
    });
  }

  // Session 26 — a buyer who followed their "Join waitlist" notification's
  // purchase link (EventDetailClient passes the entryId straight through)
  // just bought their spot: mark it CONVERTED so the expiry cron doesn't
  // later mistake it for a no-show and hand the same spot to someone else.
  // No-op (updateMany matches nothing) if the entry isn't NOTIFIED or wasn't
  // sent at all — never blocks the sale either way.
  if (payload.waitlistEntryId) {
    await convertWaitlistEntry(String(payload.waitlistEntryId));
  }

  // Deferred until handleCheckOrderPaymentStatus confirms payment for a
  // still-PENDING order — sending it now would tell the buyer they have
  // valid tickets before Airpay has actually confirmed anything.
  const buyer = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true, phone: true } });
  if (buyer && order.status !== "PENDING") {
    const waiverLine = order.waiverAcceptedAt ? " You accepted the event waiver at checkout." : "";
    const discountLine = order.discountCents > 0
      ? ` A discount of ${formatCents(order.discountCents, event.currency)} (code ${order.discountCodeText}) was applied.`
      : "";
    const totalFormatted = formatCents(order.totalCents, event.currency);
    const ticketCodes = order.tickets.map((t) => t.code);
    // Session 41 — guaranteed unambiguous by the mixed-cart rejection above:
    // an order is either entirely EXHIBITOR_SPACE+its staff-pass companions,
    // or entirely GENERAL, never both.
    if (hasExhibitorSpaceItem) {
      const spaces = order.items
        .filter((i: any) => i.ticketType.kind === "EXHIBITOR_SPACE")
        .map((i: any) => ({ zone: i.ticketType.exhibitorZone ?? null, label: i.ticketType.name, quantity: i.quantity }));
      const staffPassCodes = order.tickets
        .filter((t: any) => t.ticketType.kind === "EXHIBITOR_STAFF_PASS")
        .map((t: any) => t.code);
      await sendNotification({
        type: "EXHIBITOR_BOOKING_CONFIRMATION",
        channel: "EMAIL",
        recipient: buyer.email,
        subject: `Your exhibitor booking for ${event.title}`,
        body: `Hi ${buyer.name}, your exhibitor space booking for ${event.title} is confirmed. Total: ${totalFormatted}.${discountLine}${waiverLine}`,
        html: await buildExhibitorBookingConfirmationHtml({
          buyerName: buyer.name,
          eventTitle: event.title,
          totalFormatted,
          spaces,
          staffPassCodes,
        }),
        organizationId: event.organizationId,
      });
    } else {
      await sendNotification({
        type: "ORDER_CONFIRMATION",
        channel: "EMAIL",
        recipient: buyer.email,
        subject: `Your tickets for ${event.title}`,
        body: `Hi ${buyer.name}, your order for ${event.title} is confirmed. Total: ${totalFormatted}. Ticket code(s): ${ticketCodes.join(", ")}.${discountLine}${waiverLine}`,
        html: await buildOrderConfirmationHtml({
          buyerName: buyer.name,
          eventTitle: event.title,
          totalFormatted,
          ticketCodes,
          extraLines: [discountLine, waiverLine].map((l) => l.trim()).filter(Boolean),
          viewLiveTicketUrl: event.rotatingQrEnabled ? `${process.env.NEXTAUTH_URL ?? ""}/orders/${order.id}` : undefined,
        }),
        organizationId: event.organizationId,
      });
    }
    if (buyer.phone) {
      const codePart = ticketCodes.length === 1 ? `Code: ${ticketCodes[0]}` : `${ticketCodes.length} tickets confirmed`;
      const orderLink = `${process.env.NEXTAUTH_URL ?? ""}/orders/${order.id}`;
      await sendNotification({
        type: "ORDER_CONFIRMATION",
        channel: "WHATSAPP",
        recipient: buyer.phone,
        subject: "Order confirmed",
        body: `🎟 Your Chaap ticket is confirmed! Event: ${event.title}, Date: ${formatDate(event.startsAt)}, ${codePart}. Show this at the gate: ${orderLink}`,
      });
    }
    if (event.whatsappGroupEnabled && event.whatsappGroupLink) {
      for (const ticket of order.tickets) {
        await sendGroupInvite(ticket.id);
      }
    }
  }

  // discountRejectReason is transient buyer-facing feedback, not persisted
  // — attached onto the shaped order here rather than threaded as a new
  // shapeOrder parameter, since every other call site (pull/idempotent
  // replay/refund) has no such context and must not fabricate one.
  // sharedWallet (Session 13, group checkout only) rides the same way —
  // applySellTicketsResult writes it into the buyer's local wallets table so
  // the shared wallet/its code is available on this device immediately,
  // without waiting for the next pull.
  return {
    ok: true,
    order: { ...shapeOrder(order), discountRejectReason },
    oversold,
    ticketTypeUpdates,
    sharedWallet: sharedWallet ? shapeWallet(sharedWallet) : null,
  };
}

const ticketInclude = {
  event: { select: { id: true, organizationId: true, rotatingQrEnabled: true } },
  order: { select: { id: true, status: true } },
  // Session 14 — lets shapeTicket surface isFastTrack on the CHECK_IN
  // response, same field the client already has locally via shapeOrder's
  // denormalized ticket.isFastTrack.
  ticketType: { select: { isFastTrack: true } },
} as const;

export function shapeTicket(t: any) {
  return {
    id: t.id,
    clientId: t.clientId,
    code: t.code,
    checkedIn: t.checkedIn,
    checkedInAt: t.checkedInAt ? t.checkedInAt.toISOString() : null,
    orderId: t.orderId,
    eventId: t.eventId,
    ticketTypeId: t.ticketTypeId,
    isFastTrack: t.ticketType?.isFastTrack ?? false,
    ticketGroupId: t.ticketGroupId ?? null,
    groupMemberName: t.groupMemberName ?? null,
  };
}

export async function handleCheckIn(userId: string, organizationId: string, payload: any) {
  // The in-app rotating QR (TicketQr.tsx) encodes "<code>:<proof>"; manual
  // entry and the emailed/PDF QR are always a bare code with no colon, so
  // this is a no-op for every scan path that existed before rotation did.
  const { code, proof } = parseScannedTicketCode(String(payload.ticketCode));
  const ticket = await prisma.ticket.findUnique({ where: { code }, include: ticketInclude });
  if (!ticket) {
    return { ok: false, retry: true, reason: "TICKET_NOT_FOUND" };
  }
  if (ticket.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  // Payment/refund problems aren't fixable by retrying the scan — unlike
  // TICKET_NOT_FOUND, none of these carry retry: true. NEEDS_REVIEW stays
  // allowed at the gate — pre-existing, unrelated oversell-review behavior.
  if (ticket.order.status === "PENDING") {
    return { ok: false, reason: "PAYMENT_PENDING" };
  }
  if (ticket.order.status === "PAYMENT_FAILED") {
    return { ok: false, reason: "PAYMENT_FAILED" };
  }
  if (ticket.order.status === "REFUNDED") {
    return { ok: false, reason: "ORDER_REFUNDED" };
  }
  // AirPay chargeback/reversal (see handlePaymentReversal in
  // src/lib/payment-reversal.ts) — the order-level status gate already used
  // for PENDING/PAYMENT_FAILED/REFUNDED above is what "suspends" every
  // ticket on a reversed order: there's no separate per-ticket status to
  // keep in sync, and a reversal always covers the whole order anyway.
  if (ticket.order.status === "REVERSED") {
    return { ok: false, reason: "ORDER_REVERSED" };
  }
  if (ticket.checkedIn) {
    // The strongest live signal of a shared/screenshotted ticket — logged
    // regardless of whether this particular scan carried a rotating proof,
    // so it also catches a reused static code. Never allowed to turn a
    // legitimate re-entry attempt into an error: a logging failure here
    // must not block the (already informative) alreadyCheckedIn response.
    const scanner = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
    await prisma.ticketScanAttempt
      .create({
        data: {
          ticketId: ticket.id,
          eventId: ticket.event.id,
          scannedByUserId: userId,
          scannedByName: scanner?.name ?? scanner?.email ?? "Unknown",
          deviceId: payload.deviceId ? String(payload.deviceId) : null,
        },
      })
      .catch((err) => console.error("[handleCheckIn] failed to log duplicate scan attempt", err));
    return { ok: true, ticket: shapeTicket(ticket), alreadyCheckedIn: true };
  }
  // Only evaluated when the event has opted into rotation AND this scan
  // actually carried a proof — a non-rotating event's tickets never produce
  // one, so this can't spuriously reject anything for them.
  if (ticket.event.rotatingQrEnabled && proof) {
    const valid = await verifyRotatingProof(await deriveTicketSecret(ticket.id), proof);
    if (!valid) {
      return { ok: false, reason: "STALE_QR" };
    }
  }
  const updated = await prisma.ticket.update({
    where: { id: ticket.id },
    data: { checkedIn: true, checkedInAt: new Date(payload.scannedAt ?? Date.now()) },
    include: ticketInclude,
  });
  return {
    ok: true,
    ticket: shapeTicket(updated),
  };
}

export async function handleAddMobileMoneyAccount(userId: string, organizationId: string, payload: any) {
  const account = await prisma.mobileMoneyAccount.create({
    data: {
      provider: String(payload.provider),
      phoneNumber: String(payload.phoneNumber),
      accountName: String(payload.accountName),
      isDefault: true,
      organizationId,
    },
  });
  await prisma.mobileMoneyAccount.updateMany({
    where: { organizationId, id: { not: account.id } },
    data: { isDefault: false },
  });
  return {
    ok: true,
    account: {
      id: account.id,
      clientId: account.id,
      provider: account.provider,
      phoneNumber: account.phoneNumber,
      accountName: account.accountName,
      isDefault: account.isDefault,
      organizationId: account.organizationId,
    },
  };
}

export async function handleEditEvent(userId: string, organizationId: string, payload: any) {
  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const data: Record<string, unknown> = {};
  for (const key of ["title", "description", "category", "venue", "city", "imageUrl"] as const) {
    if (payload[key] !== undefined) data[key] = String(payload[key]);
  }
  if (payload.startsAt !== undefined) data.startsAt = new Date(payload.startsAt);
  if (payload.endsAt !== undefined) data.endsAt = payload.endsAt ? new Date(payload.endsAt) : null;
  if (payload.carryOverEnabled !== undefined) data.carryOverEnabled = Boolean(payload.carryOverEnabled);
  if (payload.transferEnabled !== undefined) data.transferEnabled = Boolean(payload.transferEnabled);
  if (payload.eventType !== undefined) data.eventType = String(payload.eventType);
  if (payload.vendorApplicationsOpen !== undefined) data.vendorApplicationsOpen = Boolean(payload.vendorApplicationsOpen);
  if (payload.exhibitorBookingEnabled !== undefined) data.exhibitorBookingEnabled = Boolean(payload.exhibitorBookingEnabled);
  if (payload.exhibitorBookingCutoffHours !== undefined) data.exhibitorBookingCutoffHours = Number(payload.exhibitorBookingCutoffHours);
  if (payload.waitlistEnabled !== undefined) data.waitlistEnabled = Boolean(payload.waitlistEnabled);
  if (payload.rotatingQrEnabled !== undefined) data.rotatingQrEnabled = Boolean(payload.rotatingQrEnabled);
  if (payload.vendorStallFeeCents !== undefined) data.vendorStallFeeCents = Number(payload.vendorStallFeeCents);
  if (payload.waiverText !== undefined) {
    data.waiverText = payload.waiverText === null || payload.waiverText === "" ? null : String(payload.waiverText);
  }

  if (payload.currency !== undefined && payload.currency !== event.currency) {
    // Changing currency after any ticket has sold would make historical
    // order/settlement totals silently wrong (no conversion happens) — the
    // event has to be re-created instead.
    const hasSales = await prisma.ticketType.findFirst({
      where: { eventId: event.id, quantitySold: { gt: 0 } },
    });
    if (hasSales) {
      return { ok: false, reason: "CURRENCY_LOCKED" };
    }
    data.currency = String(payload.currency);
  }

  // Populated as ticketTypes are upserted below, so a discountCode in the
  // SAME payload can target a ticket type that only gets its real id right
  // here (e.g. an organizer creating "VIP" and a VIP-only code in one save).
  const ticketTypeIdByClientId = new Map<string, string>();

  // Session 27 — same upsert-by-id-or-clientId, never-delete shape as
  // discountCodes below, but nested one level under its own ticket type
  // (a PricingTier only ever belongs to one TicketType, so it rides inside
  // that ticket type's own payload entry rather than a separate top-level
  // array).
  async function upsertPricingTiers(ticketTypeId: string, tiers: any[]) {
    for (const tier of tiers) {
      const tierData = {
        label: tier.label != null ? String(tier.label) : null,
        fromQuantity: Number(tier.fromQuantity),
        priceCents: Number(tier.priceCents),
        ticketTypeId,
      };
      if (tier.id) {
        const current = await prisma.pricingTier.findUnique({ where: { id: tier.id } });
        if (!current || current.ticketTypeId !== ticketTypeId) continue;
        await prisma.pricingTier.update({ where: { id: tier.id }, data: tierData });
      } else {
        const existingByClientId = await prisma.pricingTier.findUnique({ where: { clientId: String(tier.clientId) } });
        if (!existingByClientId) {
          await prisma.pricingTier.create({ data: { clientId: String(tier.clientId), ...tierData } });
        }
      }
    }
  }

  // Session 41 — keeps an EXHIBITOR_SPACE row's auto-managed
  // EXHIBITOR_STAFF_PASS companion (see TicketType.kind's schema comment)
  // in sync with it: upserted by parentSpaceTicketTypeId (never by
  // id/clientId — the client never names this row), quantityTotal always
  // recomputed as spaceQuantityTotal * staffPassesPerSpace. Returns the same
  // QUANTITY_BELOW_SOLD shape the space's own quantityTotal check above
  // uses, for the same reason: shrinking capacity below what's already been
  // issued would silently invalidate already-sold staff passes.
  async function upsertStaffPassCompanion(
    space: { id: string; name: string; exhibitorZone: string | null; eventId: string },
    staffPassesPerSpace: number,
    spaceQuantityTotal: number
  ): Promise<{ ok: true } | { ok: false; reason: "QUANTITY_BELOW_SOLD" }> {
    const targetQuantityTotal = staffPassesPerSpace * spaceQuantityTotal;
    const existing = await prisma.ticketType.findUnique({ where: { parentSpaceTicketTypeId: space.id } });
    if (existing) {
      if (targetQuantityTotal < existing.quantitySold) {
        return { ok: false, reason: "QUANTITY_BELOW_SOLD" };
      }
      await prisma.ticketType.update({
        where: { id: existing.id },
        data: { name: `${space.name} — Staff Pass`, exhibitorZone: space.exhibitorZone, quantityTotal: targetQuantityTotal },
      });
    } else if (targetQuantityTotal > 0) {
      await prisma.ticketType.create({
        data: {
          eventId: space.eventId,
          name: `${space.name} — Staff Pass`,
          priceCents: 0,
          quantityTotal: targetQuantityTotal,
          kind: "EXHIBITOR_STAFF_PASS",
          exhibitorZone: space.exhibitorZone,
          parentSpaceTicketTypeId: space.id,
        },
      });
    }
    return { ok: true };
  }

  if (Array.isArray(payload.ticketTypes)) {
    for (const tt of payload.ticketTypes as any[]) {
      const pricingStrategy = String(tt.pricingStrategy ?? "FIXED");
      if (pricingStrategy === "TIERED") {
        const tierCheck = validatePricingTiers(
          ((tt.pricingTiers ?? []) as any[]).map((t) => ({ fromQuantity: Number(t.fromQuantity), priceCents: Number(t.priceCents) }))
        );
        if (!tierCheck.ok) {
          return { ok: false, reason: tierCheck.reason };
        }
      }

      if (tt.id) {
        const current = await prisma.ticketType.findUnique({ where: { id: tt.id } });
        if (!current || current.eventId !== event.id) continue;
        if (Number(tt.quantityTotal) < current.quantitySold) {
          return { ok: false, reason: "QUANTITY_BELOW_SOLD" };
        }
        const newQuantityTotal = Number(tt.quantityTotal);
        const kind = tt.kind === "EXHIBITOR_SPACE" ? "EXHIBITOR_SPACE" : "GENERAL";
        const exhibitorZone = tt.exhibitorZone != null ? String(tt.exhibitorZone) : null;
        const staffPassesPerSpace = Number(tt.staffPassesPerSpace ?? 0);
        await prisma.ticketType.update({
          where: { id: tt.id },
          data: {
            name: String(tt.name),
            description: String(tt.description ?? ""),
            priceCents: Number(tt.priceCents),
            quantityTotal: newQuantityTotal,
            isFastTrack: Boolean(tt.isFastTrack ?? false),
            pricingStrategy,
            physicalCapacity: tt.physicalCapacity != null ? Number(tt.physicalCapacity) : null,
            kind,
            exhibitorZone,
            dimensionsLabel: tt.dimensionsLabel != null ? String(tt.dimensionsLabel) : null,
            staffPassesPerSpace,
            includedCreditCents: Number(tt.includedCreditCents ?? 0),
          },
        });
        if (Array.isArray(tt.pricingTiers)) {
          await upsertPricingTiers(tt.id, tt.pricingTiers);
        }
        if (kind === "EXHIBITOR_SPACE") {
          const companionResult = await upsertStaffPassCompanion(
            { id: tt.id, name: String(tt.name), exhibitorZone, eventId: event.id },
            staffPassesPerSpace,
            newQuantityTotal
          );
          if (!companionResult.ok) return companionResult;
        }
        // Session 26 — organiser raised capacity on a ticket type that may
        // have a waitlist (e.g. after this same save also flips
        // waitlistEnabled on) — resolve against the just-computed `data`
        // when this save touches it in the same request, else the event's
        // current value.
        if (newQuantityTotal > current.quantityTotal) {
          const waitlistEnabled = data.waitlistEnabled !== undefined ? Boolean(data.waitlistEnabled) : event.waitlistEnabled;
          if (waitlistEnabled) {
            await releaseWaitlistCapacity(tt.id, newQuantityTotal - current.quantityTotal);
          }
        }
        if (tt.clientId) ticketTypeIdByClientId.set(String(tt.clientId), tt.id);
      } else {
        const existingByClientId = await prisma.ticketType.findUnique({ where: { clientId: String(tt.clientId) } });
        if (!existingByClientId) {
          const kind = tt.kind === "EXHIBITOR_SPACE" ? "EXHIBITOR_SPACE" : "GENERAL";
          const exhibitorZone = tt.exhibitorZone != null ? String(tt.exhibitorZone) : null;
          const staffPassesPerSpace = Number(tt.staffPassesPerSpace ?? 0);
          const quantityTotal = Number(tt.quantityTotal);
          const createdTt = await prisma.ticketType.create({
            data: {
              clientId: String(tt.clientId),
              eventId: event.id,
              name: String(tt.name),
              description: String(tt.description ?? ""),
              priceCents: Number(tt.priceCents),
              quantityTotal,
              isFastTrack: Boolean(tt.isFastTrack ?? false),
              pricingStrategy,
              physicalCapacity: tt.physicalCapacity != null ? Number(tt.physicalCapacity) : null,
              kind,
              exhibitorZone,
              dimensionsLabel: tt.dimensionsLabel != null ? String(tt.dimensionsLabel) : null,
              staffPassesPerSpace,
              includedCreditCents: Number(tt.includedCreditCents ?? 0),
            },
          });
          if (Array.isArray(tt.pricingTiers)) {
            await upsertPricingTiers(createdTt.id, tt.pricingTiers);
          }
          if (kind === "EXHIBITOR_SPACE") {
            // A freshly-created space type can never already have sales
            // against it, so the companion's own create path (not the
            // QUANTITY_BELOW_SOLD-checked update path) always applies here.
            await upsertStaffPassCompanion(
              { id: createdTt.id, name: String(tt.name), exhibitorZone, eventId: event.id },
              staffPassesPerSpace,
              quantityTotal
            );
          }
          ticketTypeIdByClientId.set(String(tt.clientId), createdTt.id);
        } else {
          ticketTypeIdByClientId.set(String(tt.clientId), existingByClientId.id);
        }
      }
    }
  }

  // Same upsert-by-id-or-clientId shape as ticketTypes above — never
  // deleted server-side: removing a question from the organizer's form
  // just stops sending it, it isn't explicitly dropped (same convention).
  if (Array.isArray(payload.registrationQuestions)) {
    for (const q of payload.registrationQuestions as any[]) {
      if (q.id) {
        const current = await prisma.registrationQuestion.findUnique({ where: { id: q.id } });
        if (!current || current.eventId !== event.id) continue;
        await prisma.registrationQuestion.update({
          where: { id: q.id },
          data: {
            label: String(q.label),
            type: String(q.type),
            options: q.options !== undefined ? String(q.options) : null,
            required: Boolean(q.required ?? false),
            sortOrder: Number(q.sortOrder ?? 0),
          },
        });
      } else {
        const existingByClientId = await prisma.registrationQuestion.findUnique({ where: { clientId: String(q.clientId) } });
        if (!existingByClientId) {
          await prisma.registrationQuestion.create({
            data: {
              clientId: String(q.clientId),
              eventId: event.id,
              label: String(q.label),
              type: String(q.type),
              options: q.options !== undefined ? String(q.options) : null,
              required: Boolean(q.required ?? false),
              sortOrder: Number(q.sortOrder ?? 0),
            },
          });
        }
      }
    }
  }

  // Identical upsert-by-id-or-clientId shape as registrationQuestions above
  // — post-event survey questions, same never-delete convention. Rides
  // inside this same EDIT_EVENT save (one form, one save button) rather
  // than a separate op.
  if (Array.isArray(payload.surveyQuestions)) {
    for (const q of payload.surveyQuestions as any[]) {
      if (q.id) {
        const current = await prisma.surveyQuestion.findUnique({ where: { id: q.id } });
        if (!current || current.eventId !== event.id) continue;
        await prisma.surveyQuestion.update({
          where: { id: q.id },
          data: {
            label: String(q.label),
            type: String(q.type),
            options: q.options !== undefined ? String(q.options) : null,
            required: Boolean(q.required ?? false),
            sortOrder: Number(q.sortOrder ?? 0),
          },
        });
      } else {
        const existingByClientId = await prisma.surveyQuestion.findUnique({ where: { clientId: String(q.clientId) } });
        if (!existingByClientId) {
          await prisma.surveyQuestion.create({
            data: {
              clientId: String(q.clientId),
              eventId: event.id,
              label: String(q.label),
              type: String(q.type),
              options: q.options !== undefined ? String(q.options) : null,
              required: Boolean(q.required ?? false),
              sortOrder: Number(q.sortOrder ?? 0),
            },
          });
        }
      }
    }
  }

  // Same upsert-by-id-or-clientId shape as ticketTypes/registrationQuestions
  // above — never deleted server-side, "deactivate" flips active: false.
  // ticketTypeId may be a real id or a ticketTypes[].clientId from this same
  // payload — see ticketTypeIdByClientId above.
  if (Array.isArray(payload.discountCodes)) {
    for (const dc of payload.discountCodes as any[]) {
      const resolvedTicketTypeId = ticketTypeIdByClientId.get(String(dc.ticketTypeId)) ?? String(dc.ticketTypeId);
      const ticketType = await prisma.ticketType.findUnique({ where: { id: resolvedTicketTypeId } });
      if (!ticketType || ticketType.eventId !== event.id) continue; // can't resolve — skip, don't abort the whole save

      const isValidAmount =
        (dc.type === "PERCENT_OFF" && dc.percentOff != null && dc.amountOffCents == null) ||
        (dc.type === "FIXED_AMOUNT_OFF" && dc.amountOffCents != null && dc.percentOff == null);
      if (!isValidAmount) {
        return { ok: false, reason: "INVALID_DISCOUNT_CODE" };
      }

      const code = String(dc.code).trim().toUpperCase();
      const codeData = {
        code,
        type: String(dc.type),
        percentOff: dc.percentOff != null ? Number(dc.percentOff) : null,
        amountOffCents: dc.amountOffCents != null ? Number(dc.amountOffCents) : null,
        maxRedemptions: dc.maxRedemptions != null ? Number(dc.maxRedemptions) : null,
        expiresAt: dc.expiresAt ? new Date(dc.expiresAt) : null,
        active: dc.active ?? true,
        ticketTypeId: ticketType.id,
      };

      if (dc.id) {
        const current = await prisma.discountCode.findUnique({ where: { id: dc.id } });
        if (!current || current.eventId !== event.id) continue;
        const clash = await prisma.discountCode.findUnique({ where: { eventId_code: { eventId: event.id, code } } });
        if (clash && clash.id !== dc.id) {
          return { ok: false, reason: "DISCOUNT_CODE_TAKEN" };
        }
        await prisma.discountCode.update({ where: { id: dc.id }, data: codeData });
      } else {
        const existingByClientId = await prisma.discountCode.findUnique({ where: { clientId: String(dc.clientId) } });
        if (!existingByClientId) {
          const clash = await prisma.discountCode.findUnique({ where: { eventId_code: { eventId: event.id, code } } });
          if (clash) {
            return { ok: false, reason: "DISCOUNT_CODE_TAKEN" };
          }
          await prisma.discountCode.create({
            data: { clientId: String(dc.clientId), eventId: event.id, ...codeData },
          });
        }
      }
    }
  }

  const updated = await prisma.event.update({
    where: { id: event.id },
    data,
    include: {
      ticketTypes: { include: { pricingTiers: true } },
      organization: { select: { name: true, displayName: true } },
      vendors: { where: { status: "APPROVED" }, select: { id: true, name: true, category: true, boothNumber: true } },
      registrationQuestions: { orderBy: { sortOrder: "asc" } },
    },
  });

  return { ok: true, event: shapeEvent(updated, updated.organization.name, updated.organization.displayName) };
}

export async function handleCancelEvent(userId: string, organizationId: string, payload: any) {
  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const updated = await prisma.event.update({
    where: { id: event.id },
    data: { status: "CANCELLED" },
    include: {
      ticketTypes: { include: { pricingTiers: true } },
      organization: { select: { name: true, displayName: true } },
      vendors: { where: { status: "APPROVED" }, select: { id: true, name: true, category: true, boothNumber: true } },
      registrationQuestions: { orderBy: { sortOrder: "asc" } },
    },
  });

  const affectedOrders = await prisma.order.findMany({
    where: { eventId: event.id, status: { in: ["PAID", "NEEDS_REVIEW"] } },
    include: { user: { select: { email: true, name: true } } },
    distinct: ["userId"],
  });
  for (const o of affectedOrders) {
    await sendNotification({
      type: "EVENT_CANCELLED",
      channel: "EMAIL",
      recipient: o.user.email,
      subject: `${event.title} has been cancelled`,
      body: `Hi ${o.user.name}, the organizer has cancelled ${event.title}. Please contact them about a refund.`,
    });
  }

  // Anyone still WAITING on this now-cancelled event is never getting that
  // spot — tell them right away rather than making them wait for the daily
  // closure sweep (runWaitlistClosureSweep) to notice. No-op (notifiedCount
  // 0) on an event nobody was ever waiting on.
  await sendWaitlistClosureNotifications(event.id);

  return { ok: true, event: shapeEvent(updated, updated.organization.name, updated.organization.displayName) };
}

export async function handleRefundOrder(userId: string, organizationId: string, payload: any) {
  const orderId = String(payload.orderId);
  const orderClientId = payload.orderClientId as string | null | undefined;

  const fullInclude = {
    items: { include: { ticketType: true } },
    tickets: { include: { ticketType: true } },
    event: { select: { id: true, clientId: true, title: true, organizationId: true } },
    user: { select: { email: true, name: true } },
  } as const;

  const order =
    (await prisma.order.findUnique({ where: { id: orderId }, include: fullInclude })) ??
    (orderClientId
      ? await prisma.order.findUnique({ where: { clientId: orderClientId }, include: fullInclude })
      : null);

  if (!order) {
    return { ok: false, retry: true, reason: "ORDER_NOT_SYNCED_YET" };
  }
  if (order.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (order.status === "REFUNDED") {
    return { ok: true, order: shapeOrder(order), ticketTypeUpdates: [] };
  }
  // A PENDING/PAYMENT_FAILED order never actually collected payment (or is
  // still awaiting it) — refunding it is nonsensical, and for PAYMENT_FAILED
  // its inventory has already been released by handleCheckOrderPaymentStatus.
  if (order.status === "PENDING" || order.status === "PAYMENT_FAILED") {
    return { ok: false, reason: "ORDER_NOT_PAID" };
  }

  const alreadySettled = await prisma.settlementItem.findFirst({ where: { orderId: order.id } });
  if (alreadySettled) {
    return { ok: false, reason: "ALREADY_SETTLED" };
  }

  const ticketTypeUpdates: Array<{ id: string; quantitySold: number }> = [];

  const updated = await prisma.$transaction(async (tx) => {
    for (const item of order.items) {
      const tt = await tx.ticketType.update({
        where: { id: item.ticketTypeId },
        data: { quantitySold: { decrement: item.quantity } },
      });
      ticketTypeUpdates.push({ id: tt.id, quantitySold: Math.max(0, tt.quantitySold) });
    }
    return tx.order.update({
      where: { id: order.id },
      data: { status: "REFUNDED" },
      include: {
        items: { include: { ticketType: true } },
        tickets: { include: { ticketType: true } },
        event: { select: { id: true, clientId: true, title: true } },
      },
    });
  }, { timeout: 15000, maxWait: 10000 });

  // Session 26 — each refunded item just freed real capacity; notify the
  // waitlist (no-op per ticket type when the event never opted in — see
  // releaseWaitlistCapacity's own waitlistEnabled gate).
  for (const item of order.items) {
    await releaseWaitlistCapacity(item.ticketTypeId, item.quantity);
  }

  await sendNotification({
    type: "REFUND_ISSUED",
    channel: "EMAIL",
    recipient: order.user.email,
    subject: `Your order for ${order.event.title} has been refunded`,
    body: `Hi ${order.user.name}, your order for ${order.event.title} (${formatCents(order.totalCents, order.currency)}) has been refunded and your ticket(s) are no longer valid for entry.`,
  });

  return { ok: true, order: shapeOrder(updated), ticketTypeUpdates };
}

// Mirrors handleCheckTopupStatus's CAS-on-status polling exactly, plus the
// CAS+release discipline handleRejectWithdrawal uses for its refund — here,
// a FAILED verification atomically flips the order status AND releases the
// inventory that was optimistically reserved at SELL_TICKETS time.
export async function handleCheckOrderPaymentStatus(payload: any) {
  const order =
    (await prisma.order.findUnique({ where: { id: String(payload.orderId) }, include: fullOrderInclude })) ??
    (payload.orderClientId
      ? await prisma.order.findUnique({ where: { clientId: String(payload.orderClientId) }, include: fullOrderInclude })
      : null);

  if (!order) {
    return { ok: false, retry: true, reason: "ORDER_NOT_SYNCED_YET" };
  }
  if (order.status !== "PENDING") {
    return { ok: true, order: shapeOrder(order), ticketTypeUpdates: [] };
  }
  if (!order.providerReference) {
    return { ok: true, order: shapeOrder(order), ticketTypeUpdates: [] };
  }

  const result = await verifyAirpayOrder(order.providerReference);
  if (result.status === "PENDING") {
    // Still waiting on the buyer's STK-push confirmation after a while —
    // reassure them so they don't panic and pay a second time. Idempotent
    // the same way TICKET_TYPE_SOLD_OUT is above: the order id rides inside
    // `subject`, so a NotificationLog row for it already existing is proof
    // this was sent before, even across repeated poll calls. Wrapped in its
    // own try/catch — a notification failure here is never allowed to turn
    // a successful poll into an error for the caller.
    if (Date.now() - order.createdAt.getTime() > 60_000) {
      try {
        const buyer = await prisma.user.findUnique({ where: { id: order.userId }, select: { phone: true } });
        if (buyer?.phone) {
          const subject = `Payment delayed — ${order.id}`;
          const alreadySent = await prisma.notificationLog.findFirst({
            where: { type: "PAYMENT_DELAYED", subject },
          });
          if (!alreadySent) {
            await sendNotification({
              type: "PAYMENT_DELAYED",
              channel: "WHATSAPP",
              recipient: buyer.phone,
              subject,
              body: translate("en", "paymentDelayed.message"),
            });
          }
        }
      } catch (err) {
        console.error(`[sync-handlers] PAYMENT_DELAYED notification failed for order ${order.id}`, err);
      }
    }
    return { ok: true, order: shapeOrder(order), ticketTypeUpdates: [] };
  }

  if (result.status === "PAID") {
    // CAS on status only — no inventory change needed, it was already
    // reserved at order-creation time (unlike a wallet top-up, which only
    // credits the balance once COMPLETED).
    const res = await prisma.order.updateMany({
      where: { id: order.id, status: "PENDING" },
      data: { status: "PAID", providerMessage: result.message ?? null },
    });
    const fresh = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: fullOrderInclude });
    if (res.count > 0) {
      // Just transitioned PENDING -> PAID by this call (the res.count CAS
      // above guards against a replayed poll double-crediting) — credit any
      // bundled ticket credit now, since handleSellTickets skipped it for
      // this order while it was still PENDING.
      const totalIncludedCreditCents = sumIncludedCreditCents(fresh.items);
      if (totalIncludedCreditCents > 0) {
        await prisma.$transaction((tx) =>
          creditTicketBundledWallet(tx, {
            eventId: fresh.event.id,
            ownerUserId: fresh.userId,
            currency: fresh.currency,
            orderId: fresh.id,
            totalCreditCents: totalIncludedCreditCents,
          }),
        );
      }
      // Only just transitioned to PAID by this call — fire the confirmation
      // that handleSellTickets deferred for a still-PENDING order.
      const buyer = await prisma.user.findUnique({ where: { id: fresh.userId }, select: { email: true, name: true, phone: true } });
      if (buyer) {
        const totalFormatted = formatCents(fresh.totalCents, fresh.currency);
        const ticketCodes = fresh.tickets.map((t) => t.code);
        // Session 41 — see the identical branch in handleSellTickets.
        const isExhibitorBooking = fresh.items.some((i: any) => i.ticketType.kind === "EXHIBITOR_SPACE");
        if (isExhibitorBooking) {
          const spaces = fresh.items
            .filter((i: any) => i.ticketType.kind === "EXHIBITOR_SPACE")
            .map((i: any) => ({ zone: i.ticketType.exhibitorZone ?? null, label: i.ticketType.name, quantity: i.quantity }));
          const staffPassCodes = fresh.tickets
            .filter((t: any) => t.ticketType.kind === "EXHIBITOR_STAFF_PASS")
            .map((t: any) => t.code);
          await sendNotification({
            type: "EXHIBITOR_BOOKING_CONFIRMATION",
            channel: "EMAIL",
            recipient: buyer.email,
            subject: `Your exhibitor booking for ${fresh.event.title}`,
            body: `Hi ${buyer.name}, your payment for ${fresh.event.title} was confirmed. Total: ${totalFormatted}.`,
            html: await buildExhibitorBookingConfirmationHtml({
              buyerName: buyer.name,
              eventTitle: fresh.event.title,
              totalFormatted,
              spaces,
              staffPassCodes,
            }),
            organizationId: fresh.event.organizationId,
          });
        } else {
          await sendNotification({
            type: "ORDER_CONFIRMATION",
            channel: "EMAIL",
            recipient: buyer.email,
            subject: `Your tickets for ${fresh.event.title}`,
            body: `Hi ${buyer.name}, your payment for ${fresh.event.title} was confirmed. Total: ${totalFormatted}. Ticket code(s): ${ticketCodes.join(", ")}.`,
            html: await buildOrderConfirmationHtml({
              buyerName: buyer.name,
              eventTitle: fresh.event.title,
              totalFormatted,
              ticketCodes,
              viewLiveTicketUrl: fresh.event.rotatingQrEnabled ? `${process.env.NEXTAUTH_URL ?? ""}/orders/${fresh.id}` : undefined,
            }),
            organizationId: fresh.event.organizationId,
          });
        }
        if (buyer.phone) {
          const codePart = ticketCodes.length === 1 ? `Code: ${ticketCodes[0]}` : `${ticketCodes.length} tickets confirmed`;
          const orderLink = `${process.env.NEXTAUTH_URL ?? ""}/orders/${fresh.id}`;
          await sendNotification({
            type: "ORDER_CONFIRMATION",
            channel: "WHATSAPP",
            recipient: buyer.phone,
            subject: "Order confirmed",
            body: `🎟 Your Chaap ticket is confirmed! Event: ${fresh.event.title}, Date: ${formatDate(fresh.event.startsAt)}, ${codePart}. Show this at the gate: ${orderLink}`,
          });
        }
      }
    }
    return { ok: true, order: shapeOrder(fresh), ticketTypeUpdates: [] };
  }

  // FAILED — CAS the status and release the reserved inventory atomically.
  // Ticket rows are never deleted (never-delete convention); they're simply
  // gated out of check-in by order.status going forward.
  const ticketTypeUpdates: Array<{ id: string; quantitySold: number }> = [];
  const outcome = await prisma.$transaction(async (tx) => {
    const res = await tx.order.updateMany({
      where: { id: order.id, status: "PENDING" },
      data: { status: "PAYMENT_FAILED", providerMessage: result.message ?? null },
    });
    if (res.count === 0) return null; // already resolved by a race/replay
    for (const item of order.items) {
      const tt = await tx.ticketType.update({
        where: { id: item.ticketTypeId },
        data: { quantitySold: { decrement: item.quantity } },
      });
      ticketTypeUpdates.push({ id: tt.id, quantitySold: Math.max(0, tt.quantitySold) });
    }
    return tx.order.findUniqueOrThrow({ where: { id: order.id }, include: fullOrderInclude });
  }, { timeout: 15000, maxWait: 10000 });

  if (!outcome) {
    const fresh = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: fullOrderInclude });
    return { ok: true, order: shapeOrder(fresh), ticketTypeUpdates: [] };
  }

  // Session 26 — same "capacity actually freed, tell the waitlist" hook as
  // handleRefundOrder/handleCancelPendingOrder.
  for (const item of order.items) {
    await releaseWaitlistCapacity(item.ticketTypeId, item.quantity);
  }

  const buyer = await prisma.user.findUnique({ where: { id: outcome.userId }, select: { email: true, name: true, phone: true } });
  if (buyer) {
    const retryUrl = `${process.env.NEXTAUTH_URL ?? ""}/events/${outcome.event.slug}`;
    const declineReason = result.message ? `: ${result.message}` : ".";
    await sendNotification({
      type: "ORDER_PAYMENT_FAILED",
      channel: "EMAIL",
      recipient: buyer.email,
      subject: `Payment failed for ${outcome.event.title}`,
      body: `Hi ${buyer.name}, your mobile money payment for ${outcome.event.title} was not confirmed${declineReason} Your reserved tickets have been released. No charge was made. Try again: ${retryUrl}`,
      html: `<p>Hi ${buyer.name}, your mobile money payment for ${outcome.event.title} was not confirmed${declineReason}</p><p>Your reserved tickets have been released. No charge was made.</p><p><a href="${retryUrl}">Try again</a></p>`,
    });
    if (buyer.phone) {
      await sendNotification({
        type: "ORDER_PAYMENT_FAILED",
        channel: "WHATSAPP",
        recipient: buyer.phone,
        subject: "Payment failed",
        body: `❌ Payment failed for ${outcome.event.title}. Tap here to try again: ${retryUrl}`,
      });
    }
  }
  return { ok: true, order: shapeOrder(outcome), ticketTypeUpdates };
}

// Buyer-initiated "never mind" for a still-PENDING Airpay charge (tapped
// back / gave up waiting) — same dual orderId/orderClientId resolution and
// CAS-then-release-inventory shape as handleCheckOrderPaymentStatus's
// FAILED branch, just triggered by the buyer instead of a poll result.
// Idempotent: replaying against an order that's already CANCELLED (or has
// since resolved to PAID/PAYMENT_FAILED some other way) just returns its
// current state rather than erroring — there's nothing left to cancel.
export async function handleCancelPendingOrder(userId: string, payload: any) {
  const order =
    (await prisma.order.findUnique({ where: { id: String(payload.orderId) }, include: fullOrderInclude })) ??
    (payload.orderClientId
      ? await prisma.order.findUnique({ where: { clientId: String(payload.orderClientId) }, include: fullOrderInclude })
      : null);

  if (!order) {
    return { ok: false, retry: true, reason: "ORDER_NOT_SYNCED_YET" };
  }
  if (order.userId !== userId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (order.status !== "PENDING") {
    return { ok: true, order: shapeOrder(order), ticketTypeUpdates: [] };
  }

  const ticketTypeUpdates: Array<{ id: string; quantitySold: number }> = [];
  const outcome = await prisma.$transaction(async (tx) => {
    const res = await tx.order.updateMany({
      where: { id: order.id, status: "PENDING" },
      data: { status: "CANCELLED" },
    });
    if (res.count === 0) return null; // already resolved by a race/replay
    for (const item of order.items) {
      const tt = await tx.ticketType.update({
        where: { id: item.ticketTypeId },
        data: { quantitySold: { decrement: item.quantity } },
      });
      ticketTypeUpdates.push({ id: tt.id, quantitySold: Math.max(0, tt.quantitySold) });
    }
    return tx.order.findUniqueOrThrow({ where: { id: order.id }, include: fullOrderInclude });
  }, { timeout: 15000, maxWait: 10000 });

  if (!outcome) {
    const fresh = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: fullOrderInclude });
    return { ok: true, order: shapeOrder(fresh), ticketTypeUpdates: [] };
  }

  // Session 26 — same "capacity actually freed, tell the waitlist" hook as
  // handleRefundOrder above.
  for (const item of order.items) {
    await releaseWaitlistCapacity(item.ticketTypeId, item.quantity);
  }

  return { ok: true, order: shapeOrder(outcome), ticketTypeUpdates };
}

// Organizer reconciliation action for a PENDING order the buyer says they
// completed on their phone but Airpay's callback/the buyer's own poll never
// caught — e.g. the buyer closed the tab before the confirmation landed.
// Deliberately does NOT call verifyAirpayOrder: this is staff vouching for
// a payment they've confirmed some other way (their own Airpay merchant
// dashboard, a call with the buyer), not a re-check of the same API. CAS +
// idempotent on replay, same discipline as every other status transition
// here; no inventory change since PENDING already reserved it.
export async function handleMarkOrderPaid(userId: string, organizationId: string, payload: any) {
  const order =
    (await prisma.order.findUnique({ where: { id: String(payload.orderId) }, include: fullOrderInclude })) ??
    (payload.orderClientId
      ? await prisma.order.findUnique({ where: { clientId: String(payload.orderClientId) }, include: fullOrderInclude })
      : null);

  if (!order) {
    return { ok: false, retry: true, reason: "ORDER_NOT_SYNCED_YET" };
  }
  if (order.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (order.status !== "PENDING") {
    return { ok: true, order: shapeOrder(order), ticketTypeUpdates: [] };
  }

  const res = await prisma.order.updateMany({
    where: { id: order.id, status: "PENDING" },
    data: { status: "PAID" },
  });
  const fresh = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: fullOrderInclude });

  if (res.count > 0) {
    // Same CAS-guarded bundled-credit crediting as
    // handleCheckOrderPaymentStatus's own PAID branch.
    const totalIncludedCreditCents = sumIncludedCreditCents(fresh.items);
    if (totalIncludedCreditCents > 0) {
      await prisma.$transaction((tx) =>
        creditTicketBundledWallet(tx, {
          eventId: fresh.event.id,
          ownerUserId: fresh.userId,
          currency: fresh.currency,
          orderId: fresh.id,
          totalCreditCents: totalIncludedCreditCents,
        }),
      );
    }
    // Only just transitioned to PAID by this call — same deferred
    // confirmation handleCheckOrderPaymentStatus's own PAID branch sends.
    const buyer = await prisma.user.findUnique({ where: { id: fresh.userId }, select: { email: true, name: true, phone: true } });
    if (buyer) {
      const totalFormatted = formatCents(fresh.totalCents, fresh.currency);
      const ticketCodes = fresh.tickets.map((t) => t.code);
      await sendNotification({
        type: "ORDER_CONFIRMATION",
        channel: "EMAIL",
        recipient: buyer.email,
        subject: `Your tickets for ${fresh.event.title}`,
        body: `Hi ${buyer.name}, your payment for ${fresh.event.title} was confirmed. Total: ${totalFormatted}. Ticket code(s): ${ticketCodes.join(", ")}.`,
        organizationId: fresh.event.organizationId,
        html: await buildOrderConfirmationHtml({
          buyerName: buyer.name,
          eventTitle: fresh.event.title,
          totalFormatted,
          ticketCodes,
          viewLiveTicketUrl: fresh.event.rotatingQrEnabled ? `${process.env.NEXTAUTH_URL ?? ""}/orders/${fresh.id}` : undefined,
        }),
      });
      if (buyer.phone) {
        const ticketPart = ticketCodes.length === 1 ? `Ticket ${ticketCodes[0]}` : `${ticketCodes.length} tickets confirmed`;
        await sendNotification({
          type: "ORDER_CONFIRMATION",
          channel: "SMS",
          recipient: buyer.phone,
          subject: "Order confirmed",
          body: `Chaap: ${ticketPart} for ${fresh.event.title}. Total ${totalFormatted}. See you there!`,
        });
      }
    }
  }
  return { ok: true, order: shapeOrder(fresh), ticketTypeUpdates: [] };
}

export function shapeVendor(v: any) {
  return {
    id: v.id,
    clientId: v.clientId,
    eventId: v.eventId,
    eventClientId: v.event?.clientId ?? null,
    name: v.name,
    category: v.category,
    description: v.description,
    contactEmail: v.contactEmail,
    contactPhone: v.contactPhone,
    status: v.status,
    boothNumber: v.boothNumber,
    stallFeeCents: v.stallFeeCents,
    currency: v.currency,
    feeStatus: v.feeStatus,
    ownerUserId: v.ownerUserId,
    badgeCode: v.badgeCode,
    checkedIn: v.checkedIn,
    checkedInAt: v.checkedInAt ? v.checkedInAt.toISOString() : null,
    createdAt: v.createdAt.toISOString(),
    updatedAt: v.updatedAt.toISOString(),
  };
}

const vendorInclude = { event: { select: { id: true, clientId: true, organizationId: true } } } as const;

export async function handleApplyVendor(userId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.vendor.findUnique({ where: { clientId }, include: vendorInclude });
  if (existing) {
    return { ok: true, vendor: shapeVendor(existing) };
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (!event.vendorApplicationsOpen) {
    return { ok: false, reason: "APPLICATIONS_CLOSED" };
  }

  const created = await prisma.vendor.create({
    data: {
      clientId,
      eventId: event.id,
      name: String(payload.name),
      category: String(payload.category),
      description: String(payload.description ?? ""),
      contactEmail: String(payload.contactEmail),
      contactPhone: String(payload.contactPhone),
      status: "PENDING",
      // Derived server-side from the event, never trusted from the client —
      // same discipline SELL_TICKETS uses for totalCents.
      stallFeeCents: event.vendorStallFeeCents,
      currency: event.currency,
      feeStatus: event.vendorStallFeeCents > 0 ? "PAID" : "NONE",
      ownerUserId: userId,
    },
    include: vendorInclude,
  });

  return { ok: true, vendor: shapeVendor(created) };
}

export async function handleAddVendor(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.vendor.findUnique({ where: { clientId }, include: vendorInclude });
  if (existing) {
    return { ok: true, vendor: shapeVendor(existing) };
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const created = await prisma.vendor.create({
    data: {
      clientId,
      eventId: event.id,
      name: String(payload.name),
      category: String(payload.category),
      description: String(payload.description ?? ""),
      contactEmail: String(payload.contactEmail ?? ""),
      contactPhone: String(payload.contactPhone ?? ""),
      status: "APPROVED",
      boothNumber: payload.boothNumber ? String(payload.boothNumber) : null,
      badgeCode: String(payload.badgeCode),
      feeStatus: payload.feeStatus === "PAID" ? "PAID" : "NONE",
      currency: event.currency,
    },
    include: vendorInclude,
  });

  return { ok: true, vendor: shapeVendor(created) };
}

export function shapeSponsor(s: any) {
  return {
    id: s.id,
    clientId: s.clientId,
    eventId: s.eventId,
    eventClientId: s.event?.clientId ?? null,
    name: s.name,
    tier: s.tier,
    description: s.description,
    contactEmail: s.contactEmail,
    contactPhone: s.contactPhone,
    feeCents: s.feeCents,
    currency: s.currency,
    feeStatus: s.feeStatus,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

const sponsorInclude = { event: { select: { id: true, clientId: true, organizationId: true } } } as const;

export async function handleAddSponsor(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.sponsor.findUnique({ where: { clientId }, include: sponsorInclude });
  if (existing) {
    return { ok: true, sponsor: shapeSponsor(existing) };
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const created = await prisma.sponsor.create({
    data: {
      clientId,
      eventId: event.id,
      name: String(payload.name),
      tier: String(payload.tier),
      description: String(payload.description ?? ""),
      contactEmail: String(payload.contactEmail ?? ""),
      contactPhone: String(payload.contactPhone ?? ""),
      feeCents: payload.feeCents != null ? Number(payload.feeCents) : 0,
      feeStatus: payload.feeStatus === "PAID" ? "PAID" : "NONE",
      currency: event.currency,
    },
    include: sponsorInclude,
  });

  return { ok: true, sponsor: shapeSponsor(created) };
}

export function shapeSponsorCampaign(c: any) {
  return {
    id: c.id,
    clientId: c.clientId,
    sponsorId: c.sponsorId,
    name: c.name,
    code: c.code,
    maxRedemptions: c.maxRedemptions,
    redemptionCount: c.redemptionCount,
    expiresAt: c.expiresAt ? c.expiresAt.toISOString() : null,
    active: c.active,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

async function resolveSponsor(sponsorId: string, sponsorClientId?: string | null) {
  return (
    (await prisma.sponsor.findUnique({ where: { id: sponsorId }, include: sponsorInclude })) ??
    (sponsorClientId
      ? await prisma.sponsor.findUnique({ where: { clientId: sponsorClientId }, include: sponsorInclude })
      : null)
  );
}

export async function handleAddSponsorCampaign(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.sponsorCampaign.findUnique({ where: { clientId } });
  if (existing) {
    return { ok: true, campaign: shapeSponsorCampaign(existing) };
  }

  const sponsor = await resolveSponsor(String(payload.sponsorId), payload.sponsorClientId);
  if (!sponsor) {
    return { ok: false, retry: true, reason: "SPONSOR_NOT_SYNCED_YET" };
  }
  if (sponsor.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const code = String(payload.code).trim().toUpperCase();
  const clash = await prisma.sponsorCampaign.findUnique({ where: { sponsorId_code: { sponsorId: sponsor.id, code } } });
  if (clash) {
    return { ok: false, reason: "CAMPAIGN_CODE_TAKEN" };
  }

  const created = await prisma.sponsorCampaign.create({
    data: {
      clientId,
      sponsorId: sponsor.id,
      name: String(payload.name),
      code,
      maxRedemptions: payload.maxRedemptions != null ? Number(payload.maxRedemptions) : null,
      expiresAt: payload.expiresAt ? new Date(payload.expiresAt) : null,
    },
  });

  return { ok: true, campaign: shapeSponsorCampaign(created) };
}

// Never a real delete, matching DiscountCode's own dashboard (no
// reactivate affordance either) — a deactivated campaign just stops
// showing up as redeemable in the scan terminal's dropdown.
export async function handleDeactivateSponsorCampaign(userId: string, organizationId: string, payload: any) {
  const campaign =
    (await prisma.sponsorCampaign.findUnique({ where: { id: String(payload.campaignId) }, include: { sponsor: { include: sponsorInclude } } })) ??
    (payload.campaignClientId
      ? await prisma.sponsorCampaign.findUnique({ where: { clientId: String(payload.campaignClientId) }, include: { sponsor: { include: sponsorInclude } } })
      : null);
  if (!campaign) {
    return { ok: false, retry: true, reason: "CAMPAIGN_NOT_SYNCED_YET" };
  }
  if (campaign.sponsor.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (!campaign.active) {
    return { ok: true, campaign: shapeSponsorCampaign(campaign) }; // idempotent
  }

  const updated = await prisma.sponsorCampaign.update({ where: { id: campaign.id }, data: { active: false } });
  return { ok: true, campaign: shapeSponsorCampaign(updated) };
}

async function resolveVendor(vendorId: string, vendorClientId?: string | null) {
  return (
    (await prisma.vendor.findUnique({ where: { id: vendorId }, include: vendorInclude })) ??
    (vendorClientId
      ? await prisma.vendor.findUnique({ where: { clientId: vendorClientId }, include: vendorInclude })
      : null)
  );
}

export async function handleApproveVendor(userId: string, organizationId: string, payload: any) {
  const vendor = await resolveVendor(String(payload.vendorId), payload.vendorClientId);
  if (!vendor) {
    return { ok: false, retry: true, reason: "VENDOR_NOT_SYNCED_YET" };
  }
  if (vendor.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (vendor.status === "APPROVED") {
    return { ok: true, vendor: shapeVendor(vendor) };
  }

  const updated = await prisma.vendor.update({
    where: { id: vendor.id },
    data: {
      status: "APPROVED",
      boothNumber: payload.boothNumber ? String(payload.boothNumber) : vendor.boothNumber,
      badgeCode: String(payload.badgeCode),
    },
    include: vendorInclude,
  });

  return { ok: true, vendor: shapeVendor(updated) };
}

export async function handleRejectVendor(userId: string, organizationId: string, payload: any) {
  const vendor = await resolveVendor(String(payload.vendorId), payload.vendorClientId);
  if (!vendor) {
    return { ok: false, retry: true, reason: "VENDOR_NOT_SYNCED_YET" };
  }
  if (vendor.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (vendor.status === "REJECTED") {
    return { ok: true, vendor: shapeVendor(vendor) };
  }

  const updated = await prisma.vendor.update({
    where: { id: vendor.id },
    data: {
      status: "REJECTED",
      // Symbolic — no real money moves anywhere in this app yet (see
      // README's "Simulated pieces"), matching how ticket refunds work.
      feeStatus: vendor.feeStatus === "PAID" ? "REFUNDED" : vendor.feeStatus,
    },
    include: vendorInclude,
  });

  return { ok: true, vendor: shapeVendor(updated) };
}

export async function handleCheckInVendor(userId: string, organizationId: string, payload: any) {
  const badgeCode = String(payload.badgeCode);
  const vendor = await prisma.vendor.findUnique({ where: { badgeCode }, include: vendorInclude });
  if (!vendor) {
    return { ok: false, retry: true, reason: "VENDOR_NOT_FOUND" };
  }
  if (vendor.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (vendor.status !== "APPROVED") {
    return { ok: false, reason: "NOT_APPROVED" };
  }
  if (vendor.checkedIn) {
    return { ok: true, vendor: shapeVendor(vendor), alreadyCheckedIn: true };
  }
  const updated = await prisma.vendor.update({
    where: { id: vendor.id },
    data: { checkedIn: true, checkedInAt: new Date(payload.scannedAt ?? Date.now()) },
    include: vendorInclude,
  });
  return { ok: true, vendor: shapeVendor(updated) };
}

export function shapeWallet(w: any) {
  return {
    id: w.id,
    clientId: w.clientId,
    code: w.code,
    eventId: w.eventId,
    eventClientId: w.event?.clientId ?? null,
    ownerUserId: w.ownerUserId,
    // Organizer-visible only in practice (a buyer's own wallet trivially
    // includes their own name/email) — surfaced so the withdrawal review
    // queue can show organizers who to pay.
    ownerName: w.owner?.name ?? null,
    ownerEmail: w.owner?.email ?? null,
    balanceCents: w.balanceCents,
    currency: w.currency,
    carryOverSourceWalletId: w.carryOverSourceWalletId ?? null,
    carryOverredAt: w.carryOverredAt ? w.carryOverredAt.toISOString() : null,
    // Session 13 — isGroupWallet is a plain column, always present; groupName
    // only resolves when the caller's query included the ticketGroup relation
    // (see walletInclude) — absent (undefined) otherwise, never a false null.
    isGroupWallet: w.isGroupWallet ?? false,
    groupName: w.ticketGroup?.name ?? null,
    createdAt: w.createdAt.toISOString(),
    updatedAt: w.updatedAt.toISOString(),
  };
}

export function shapeWalletTransaction(t: any) {
  return {
    id: t.id,
    clientId: t.clientId,
    walletId: t.walletId,
    type: t.type,
    status: t.status,
    amountCents: t.amountCents,
    currency: t.currency,
    providerReference: t.providerReference,
    providerMessage: t.providerMessage,
    airpayRef: t.airpayRef ?? null,
    phoneNumber: t.phoneNumber,
    mobileNetwork: t.mobileNetwork ?? null,
    note: t.note ?? null,
    item: t.item ?? null,
    spentByTicketId: t.spentByTicketId ?? null,
    spentByMemberName: t.spentByMemberName ?? null,
    sourceOrderId: t.sourceOrderId ?? null,
    vendorId: t.vendorId,
    vendorName: t.vendor?.name ?? null,
    sponsorId: t.sponsorId,
    sponsorName: t.sponsor?.name ?? null,
    campaignId: t.campaignId,
    campaignName: t.campaign?.name ?? null,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

// Σ (ticketType.includedCreditCents ?? 0) * quantity over an order's items
// — used by all three sites below to compute how much fungible credit a
// just-confirmed order bundles. Takes the already-resolved ticketType per
// item (never re-queries) so callers can feed it either the in-transaction
// items loop's own `tt` or fullOrderInclude's `items[].ticketType`.
function sumIncludedCreditCents(items: Array<{ ticketType?: { includedCreditCents?: number | null } | null; quantity: number }>): number {
  return items.reduce((sum, item) => sum + (item.ticketType?.includedCreditCents ?? 0) * item.quantity, 0);
}

// Credits a buyer's event wallet with a confirmed order's bundled ticket
// credit. Finds-or-creates the wallet by (eventId, ownerUserId) — the same
// shape as the group-checkout find-or-create above, so a group buyer's
// shared wallet (if just created) is the same row this finds, never a
// second wallet. Caller must only call this once totalCreditCents > 0 and
// the order's status is a confirmed PAID/NEEDS_REVIEW — never PENDING (see
// TICKET_CREDIT's schema comment for why).
async function creditTicketBundledWallet(
  tx: any,
  params: { eventId: string; ownerUserId: string; currency: string; orderId: string; totalCreditCents: number },
) {
  const { eventId, ownerUserId, currency, orderId, totalCreditCents } = params;
  let wallet = await tx.wallet.findUnique({ where: { eventId_ownerUserId: { eventId, ownerUserId } } });
  if (!wallet) {
    wallet = await tx.wallet.create({ data: { code: generateTicketCode(), eventId, ownerUserId, currency } });
  }
  await tx.wallet.update({ where: { id: wallet.id }, data: { balanceCents: { increment: totalCreditCents } } });
  await tx.walletTransaction.create({
    data: {
      type: "TICKET_CREDIT",
      status: "COMPLETED",
      amountCents: totalCreditCents,
      currency,
      walletId: wallet.id,
      sourceOrderId: orderId,
      providerMessage: "Ticket-bundled credit",
    },
  });
}

const walletInclude = {
  event: { select: { id: true, clientId: true, status: true, currency: true, organizationId: true } },
  owner: { select: { name: true, email: true, phone: true } },
  // Session 13 — present only on a group wallet (see Wallet.isGroupWallet);
  // shapeWallet reads just the name for display ("Okonkwo Family").
  ticketGroup: { select: { name: true } },
} as const;
const walletTxInclude = {
  vendor: { select: { name: true } },
  sponsor: { select: { name: true } },
  campaign: { select: { name: true } },
} as const;

async function resolveWallet(walletId: string, walletClientId?: string | null) {
  return (
    (await prisma.wallet.findUnique({ where: { id: walletId }, include: walletInclude })) ??
    (walletClientId
      ? await prisma.wallet.findUnique({ where: { clientId: walletClientId }, include: walletInclude })
      : null)
  );
}

export async function handleCreateWallet(userId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.wallet.findUnique({ where: { clientId }, include: walletInclude });
  if (existing) {
    return { ok: true, wallet: shapeWallet(existing) };
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.status !== "LIVE") {
    return { ok: false, reason: "EVENT_NOT_LIVE" };
  }

  // One wallet per user per event — if they already have one (e.g. this is
  // a replay with a different clientId, or a stale local record), return
  // the existing one instead of hitting the @@unique constraint.
  const existingForUser = await prisma.wallet.findUnique({
    where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: userId } },
    include: walletInclude,
  });
  if (existingForUser) {
    return { ok: true, wallet: shapeWallet(existingForUser) };
  }

  const created = await prisma.wallet.create({
    data: {
      clientId,
      code: String(payload.code),
      eventId: event.id,
      ownerUserId: userId,
      currency: event.currency,
    },
    include: walletInclude,
  });

  return { ok: true, wallet: shapeWallet(created) };
}

// Session 11: register a wallet for a new event AND move a positive balance
// into it from a wallet the buyer holds at a previous, already-ended event
// by the same organisation. The client's findCarryOverCandidate
// (src/lib/carry-over.ts) decides whether to OFFER this; every eligibility
// condition is re-checked here against the database and none is trusted
// from the payload — a "declined" carry-over just queues a plain
// CREATE_WALLET instead, leaving the source untouched.
export async function handleCarryOverWallet(userId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.wallet.findUnique({ where: { clientId }, include: walletInclude });
  if (existing) {
    return { ok: true, wallet: shapeWallet(existing) };
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.status !== "LIVE") {
    return { ok: false, reason: "EVENT_NOT_LIVE" };
  }
  if (!event.carryOverEnabled) {
    return { ok: false, reason: "CARRY_OVER_NOT_ENABLED" };
  }

  // Already has a wallet here — carry-over can't apply on top of an
  // existing balance; return the existing wallet unchanged (same
  // idempotency posture as handleCreateWallet).
  const existingForUser = await prisma.wallet.findUnique({
    where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: userId } },
    include: walletInclude,
  });
  if (existingForUser) {
    return { ok: true, wallet: shapeWallet(existingForUser) };
  }

  const source = await prisma.wallet.findUnique({
    where: { id: String(payload.sourceWalletId) },
    include: { event: { select: { organizationId: true, startsAt: true, endsAt: true } } },
  });
  if (!source) {
    return { ok: false, retry: true, reason: "SOURCE_WALLET_NOT_SYNCED_YET" };
  }
  if (source.ownerUserId !== userId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (source.event.organizationId !== event.organizationId) {
    return { ok: false, reason: "DIFFERENT_ORGANIZATION" };
  }
  if (source.currency !== event.currency) {
    return { ok: false, reason: "CURRENCY_MISMATCH" };
  }
  const sourceEnd = source.event.endsAt ?? source.event.startsAt;
  if (sourceEnd.getTime() >= Date.now()) {
    return { ok: false, reason: "SOURCE_EVENT_NOT_ENDED" };
  }
  if (source.balanceCents <= 0) {
    return { ok: false, reason: "SOURCE_BALANCE_ZERO" };
  }

  const carriedCents = source.balanceCents;

  const result = await prisma.$transaction(async (tx) => {
    // CAS-zero the source on its exact current balance — if a charge or
    // withdrawal landed between the read above and here, count is 0 and we
    // bail out so the client retries with the fresh figure.
    const zeroed = await tx.wallet.updateMany({
      where: { id: source.id, balanceCents: carriedCents },
      data: { balanceCents: 0 },
    });
    if (zeroed.count === 0) {
      return { raced: true as const };
    }

    const newWallet = await tx.wallet.create({
      data: {
        clientId,
        code: String(payload.code),
        eventId: event.id,
        ownerUserId: userId,
        currency: event.currency,
        balanceCents: carriedCents,
        carryOverSourceWalletId: source.id,
        carryOverredAt: new Date(),
      },
      include: walletInclude,
    });

    // Signed amounts — see the CARRY_OVER note on WalletTransaction in
    // prisma/schema.prisma. Source row is the debit (negative), the new
    // wallet's row is the credit (positive).
    await tx.walletTransaction.create({
      data: {
        type: "CARRY_OVER",
        status: "COMPLETED",
        amountCents: -carriedCents,
        currency: source.currency,
        walletId: source.id,
        providerMessage: `Carried over to ${event.title}`,
      },
    });
    await tx.walletTransaction.create({
      data: {
        type: "CARRY_OVER",
        status: "COMPLETED",
        amountCents: carriedCents,
        currency: event.currency,
        walletId: newWallet.id,
        providerMessage: `Carried over from a previous event`,
      },
    });

    const zeroedSource = await tx.wallet.findUniqueOrThrow({ where: { id: source.id }, include: walletInclude });
    return { raced: false as const, newWallet, zeroedSource };
  }, { timeout: 15000, maxWait: 10000 });

  if (result.raced) {
    return { ok: false, retry: true, reason: "SOURCE_BALANCE_CHANGED" };
  }

  return {
    ok: true,
    wallet: shapeWallet(result.newWallet),
    sourceWallet: shapeWallet(result.zeroedSource),
    carriedCents,
  };
}

const provisionUserSelect = { id: true, name: true, email: true, phone: true } as const;

function shapeCredential(c: any) {
  return {
    id: c.id,
    nfcUid: c.nfcUid,
    status: c.status,
    ticketId: c.ticketId,
    walletId: c.walletId,
    code: c.code,
    createdAt: c.createdAt.toISOString(),
    supersededAt: c.supersededAt ? c.supersededAt.toISOString() : null,
  };
}

// Offline outbox counterpart to what was previously the provisionWristband
// Server Action (src/lib/wristband-handlers.ts, now removed) — same
// find-or-create-attendee/wallet, best-effort ticket link, and
// supersede-then-create Credential logic, with one addition an outbox op
// needs that a single UI-triggered Server Action call didn't: a clientId
// idempotency check, since a queued op can be retried after a dropped
// response. findUnique(email) ?? create(...) for the attendee, and the
// eventId_ownerUserId unique for the wallet, are already replay-safe on
// their own (same reasoning handleCreateWallet's own fallback lookup
// relies on) — the clientId check below is specifically for the Credential
// rows themselves, which have no other natural uniqueness to fall back on.
export async function handleProvisionCredential(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existingCredentials = await prisma.credential.findMany({
    where: { clientId, organizationId },
    include: {
      wallet: { select: { eventId: true } },
      ticket: { select: { eventId: true } },
      vendor: { select: { eventId: true } },
    },
  });
  if (existingCredentials.length > 0) {
    const requestedEventId = String(payload.eventId);
    const belongsToEvent = (credential: (typeof existingCredentials)[number]) =>
      credential.wallet?.eventId === requestedEventId ||
      credential.ticket?.eventId === requestedEventId ||
      credential.vendor?.eventId === requestedEventId;
    if (!existingCredentials.some(belongsToEvent)) {
      return { ok: false, reason: "CREDENTIAL_EVENT_MISMATCH" };
    }
    const walletId = existingCredentials.find((c) => c.walletId)?.walletId ?? "";
    const ticketId = existingCredentials.find((c) => c.ticketId)?.ticketId ?? null;
    const [walletRow, ticketRow, event] = await Promise.all([
      prisma.wallet.findUnique({ where: { id: walletId }, include: walletInclude }),
      ticketId ? prisma.ticket.findUnique({ where: { id: ticketId }, select: { groupMemberName: true } }) : null,
      prisma.event.findUnique({ where: { id: String(payload.eventId) }, select: { title: true } }),
    ]);
    const wallet = walletRow ? shapeWallet(walletRow) : null;
    // Session 13: a group member's ticket has no attendee User account
    // resolved at all (see the ticketId branch below) — showing the lead
    // buyer's own name here on a replay would misattribute it, so user
    // stays null for that case instead.
    const user = ticketRow?.groupMemberName
      ? null
      : walletRow
        ? await prisma.user.findUnique({ where: { id: walletRow.ownerUserId }, select: provisionUserSelect })
        : null;
    return {
      ok: true,
      credentials: existingCredentials.map(shapeCredential),
      wallet,
      user,
      eventTitle: event?.title,
      groupMemberName: ticketRow?.groupMemberName ?? null,
      groupName: wallet?.groupName ?? null,
    };
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const nfcUid = String(payload.nfcUid);
  // Resolved server-side from the authenticated actor, not trusted from the
  // payload — payloadSchemas.PROVISION_CREDENTIAL has no actorName field
  // (unlike the old Server Action, which got it for free from the session
  // in its own wrapper), so this handler looks it up itself instead.
  const actor = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
  const actorName = actor?.name ?? actor?.email ?? "Unknown";

  // Session 13 — a group member's wristband, identified directly by their
  // own ticket rather than any User at all (they may have none — see
  // Ticket.groupMemberName). Skips the whole find-or-create-attendee/wallet
  // dance below entirely: the credentials just link straight to the ticket
  // and the group's already-existing shared wallet.
  if (payload.ticketId) {
    const ticket = await prisma.ticket.findUnique({
      where: { id: String(payload.ticketId) },
      select: { id: true, eventId: true, order: { select: { status: true } }, ticketGroupId: true, groupMemberName: true, code: true },
    });
    if (!ticket) {
      return { ok: false, retry: true, reason: "TICKET_NOT_SYNCED_YET" };
    }
    if (ticket.eventId !== event.id) {
      return { ok: false, reason: "TICKET_WRONG_EVENT" };
    }
    if (ticket.order.status !== "PAID") {
      return { ok: false, reason: "ORDER_NOT_PAID" };
    }
    if (!ticket.ticketGroupId) {
      return { ok: false, reason: "NOT_A_GROUP_TICKET" };
    }
    const group = await prisma.ticketGroup.findUniqueOrThrow({
      where: { id: ticket.ticketGroupId },
      include: { sharedWallet: { include: walletInclude } },
    });
    if (group.sharedWallet.event.organizationId !== organizationId) {
      return { ok: false, reason: "FORBIDDEN" };
    }
    if (group.sharedWallet.eventId !== event.id) {
      return { ok: false, reason: "GROUP_WALLET_WRONG_EVENT" };
    }

    const credentials = await prisma.$transaction(async (tx) => {
      // Same "a physical tag belongs to one person at a time" supersede
      // rule as the attendee path below — colliding on this uid, OR on the
      // shared wallet/this specific ticket we're about to (re-)link.
      await tx.credential.updateMany({
        where: {
          organizationId,
          status: "ACTIVE",
          OR: [{ nfcUid }, { walletId: group.sharedWallet.id }, { ticketId: ticket.id }],
        },
        data: { status: "SUPERSEDED", supersededAt: new Date(), supersededByUserId: userId },
      });

      const walletCredential = await tx.credential.create({
        data: {
          clientId,
          organizationId,
          nfcUid,
          walletId: group.sharedWallet.id,
          code: group.sharedWallet.code,
          createdByUserId: userId,
          createdByName: actorName,
        },
      });
      const ticketCredential = await tx.credential.create({
        data: {
          clientId,
          organizationId,
          nfcUid,
          ticketId: ticket.id,
          code: ticket.code,
          createdByUserId: userId,
          createdByName: actorName,
        },
      });
      return [walletCredential, ticketCredential];
    }, { timeout: 15000, maxWait: 10000 });

    // No attendee User/phone to notify — a group member may have no
    // account at all.
    return {
      ok: true,
      credentials: credentials.map(shapeCredential),
      wallet: shapeWallet(group.sharedWallet),
      user: null,
      eventTitle: event.title,
      groupMemberName: ticket.groupMemberName,
      groupName: group.name,
    };
  }

  const outcome = await prisma.$transaction(
    async (tx) => {
      let user;
      if (payload.userId) {
        user = await tx.user.findUniqueOrThrow({ where: { id: String(payload.userId) }, select: provisionUserSelect });
      } else {
        const email = String(payload.email);
        user = await tx.user.findUnique({ where: { email }, select: provisionUserSelect });
        if (!user) {
          // No account yet (a walk-up attendee) — create a real, functional
          // User row with a random password nobody knows. They can later
          // claim it via the existing generic "forgot password" flow (which
          // already works for any email with a User row, regardless of how
          // its hash was set) — same shape as a normal door-sale account.
          const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
          user = await tx.user.create({
            data: { name: String(payload.name), email, passwordHash },
            select: provisionUserSelect,
          });
        }
      }

      let wallet = await tx.wallet.findUnique({
        where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: user.id } },
        include: walletInclude,
      });
      if (!wallet) {
        wallet = await tx.wallet.create({
          data: {
            clientId: payload.walletClientId ? String(payload.walletClientId) : undefined,
            code: generateTicketCode(),
            eventId: event.id,
            ownerUserId: user.id,
            currency: event.currency,
          },
          include: walletInclude,
        });
      }

      // Best-effort, read-only — a Ticket only exists via a completed
      // order, never created here. Covers both the original buyer and
      // someone who received this ticket via an accepted transfer.
      const ticket = await tx.ticket.findFirst({
        where: {
          eventId: event.id,
          order: { status: { in: ["PAID", "NEEDS_REVIEW"] } },
          OR: [{ order: { userId: user.id } }, { currentHolderUserId: user.id }],
        },
      });

      // A physical tag can only meaningfully belong to one person at a time
      // — supersede anything ACTIVE that collides on this uid, OR on the
      // wallet/ticket we're about to (re-)link, before creating new rows.
      await tx.credential.updateMany({
        where: {
          organizationId,
          status: "ACTIVE",
          OR: [{ nfcUid }, { walletId: wallet.id }, ...(ticket ? [{ ticketId: ticket.id }] : [])],
        },
        data: { status: "SUPERSEDED", supersededAt: new Date(), supersededByUserId: userId },
      });

      const walletCredential = await tx.credential.create({
        data: {
          clientId,
          organizationId,
          nfcUid,
          walletId: wallet.id,
          code: wallet.code,
          createdByUserId: userId,
          createdByName: actorName,
        },
      });
      const credentials = [walletCredential];
      if (ticket) {
        const ticketCredential = await tx.credential.create({
          data: {
            clientId,
            organizationId,
            nfcUid,
            ticketId: ticket.id,
            code: ticket.code,
            createdByUserId: userId,
            createdByName: actorName,
          },
        });
        credentials.push(ticketCredential);
      }

      return { user, wallet, credentials, eventTitle: event.title };
    },
    { timeout: 15000, maxWait: 10000 }
  );

  // Optional confirmation SMS, per the Session 6 spec — no email
  // equivalent for this event. Best-effort, skipped silently when this
  // attendee has no phone on file, which is the common case: nothing in
  // the provisioning flow itself collects one (see User.phone's doc
  // comment on why AIRPAY_ONLINE checkout is the only real source).
  if (outcome.user.phone) {
    await sendNotification({
      type: "WRISTBAND_PROVISIONED",
      channel: "WHATSAPP",
      recipient: outcome.user.phone,
      subject: "Wristband active",
      body: `✅ Your Chaap wristband is active! Balance: ${formatCents(outcome.wallet.balanceCents, outcome.wallet.currency)}. Tap to pay at any vendor. Top up at any station.`,
    });
  }

  return {
    ok: true,
    credentials: outcome.credentials.map(shapeCredential),
    wallet: shapeWallet(outcome.wallet),
    user: outcome.user,
    eventTitle: outcome.eventTitle,
  };
}

// Wristband loss/damage/theft replacement — mirrors handleProvisionCredential's
// clientId-idempotency shape exactly, but identifies the attendee by their
// CURRENT tag's uid (already resolved client-side, see the replace page)
// rather than by userId/email, and never touches the User or Wallet rows:
// the same wallet/ticket just gets re-linked under a new uid, which is what
// "the balance transfers automatically" means here — there is no actual
// money movement, the wallet itself never changes, only which physical tag
// points at it.
export async function handleReplaceCredential(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.clientId);
  const eventId = String(payload.eventId);

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, organizationId: true },
  });
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  // Idempotency is scoped to the caller's organization and requested event.
  // A colliding clientId from another event is rejected instead of returning
  // or mutating another event's credential.
  const existingCredentials = await prisma.credential.findMany({
    where: { clientId, organizationId },
    include: {
      wallet: { select: { eventId: true } },
      ticket: { select: { eventId: true } },
      vendor: { select: { eventId: true } },
    },
  });
  if (existingCredentials.length > 0) {
    const belongsToEvent = (credential: (typeof existingCredentials)[number]) =>
      credential.wallet?.eventId === eventId ||
      credential.ticket?.eventId === eventId ||
      credential.vendor?.eventId === eventId;
    if (!existingCredentials.some(belongsToEvent)) {
      return { ok: false, reason: "CREDENTIAL_EVENT_MISMATCH" };
    }

    const wallet = await prisma.wallet.findUnique({
      where: { id: existingCredentials.find((c) => c.walletId)?.walletId ?? "" },
      include: walletInclude,
    });
    return {
      ok: true,
      credentials: existingCredentials.map(shapeCredential),
      wallet: wallet ? shapeWallet(wallet) : null,
      reason: String(payload.reason),
    };
  }

  const oldNfcUid = String(payload.oldNfcUid);
  const newNfcUid = String(payload.newNfcUid);
  const reason = String(payload.reason);

  const actor = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
  const actorName = actor?.name ?? actor?.email ?? "Unknown";

  const outcome = await prisma.$transaction(
    async (tx) => {
      const oldCredentials = await tx.credential.findMany({
        where: { organizationId, nfcUid: oldNfcUid, status: "ACTIVE" },
        include: {
          wallet: { select: { eventId: true } },
          ticket: { select: { eventId: true } },
          vendor: { select: { eventId: true } },
        },
      });
      if (oldCredentials.length === 0) {
        return { notFound: true as const, eventMismatch: false as const, newUidEventConflict: false as const };
      }

      const eventCredentials = oldCredentials.filter(
        (credential) =>
          credential.wallet?.eventId === eventId ||
          credential.ticket?.eventId === eventId ||
          credential.vendor?.eventId === eventId
      );
      if (eventCredentials.length === 0) {
        return { notFound: false as const, eventMismatch: true as const, newUidEventConflict: false as const };
      }

      // Never mutate an active credential belonging to another event just
      // because the same replacement UID was supplied for this event.
      const activeNewUidCredentials = await tx.credential.findMany({
        where: { organizationId, nfcUid: newNfcUid, status: "ACTIVE" },
        include: {
          wallet: { select: { eventId: true } },
          ticket: { select: { eventId: true } },
          vendor: { select: { eventId: true } },
        },
      });
      const newUidBelongsToOtherEvent = activeNewUidCredentials.some(
        (credential) =>
          credential.wallet?.eventId !== eventId &&
          credential.ticket?.eventId !== eventId &&
          credential.vendor?.eventId !== eventId
      );
      if (newUidBelongsToOtherEvent) {
        return { notFound: false as const, eventMismatch: false as const, newUidEventConflict: true as const };
      }

      const now = new Date();
      await tx.credential.updateMany({
        where: { id: { in: eventCredentials.map((c) => c.id) } },
        data: { status: "SUPERSEDED", supersededAt: now, supersededByUserId: userId, supersededReason: reason },
      });

      // Same-event collision: preserve the existing behavior, but only for
      // credential rows belonging to this event.
      const sameEventNewUidIds = activeNewUidCredentials
        .filter(
          (credential) =>
            credential.wallet?.eventId === eventId ||
            credential.ticket?.eventId === eventId ||
            credential.vendor?.eventId === eventId
        )
        .map((c) => c.id);
      if (sameEventNewUidIds.length > 0) {
        await tx.credential.updateMany({
          where: { id: { in: sameEventNewUidIds } },
          data: { status: "SUPERSEDED", supersededAt: now, supersededByUserId: userId, supersededReason: reason },
        });
      }

      const credentials = [];
      for (const old of eventCredentials) {
        const created = await tx.credential.create({
          data: {
            clientId,
            organizationId,
            nfcUid: newNfcUid,
            code: old.code,
            walletId: old.walletId,
            ticketId: old.ticketId,
            vendorId: old.vendorId,
            createdByUserId: userId,
            createdByName: actorName,
          },
        });
        credentials.push(created);
      }

      const walletId = eventCredentials.find((c) => c.walletId)?.walletId ?? null;
      const wallet = walletId ? await tx.wallet.findUnique({ where: { id: walletId }, include: walletInclude }) : null;

      return {
        notFound: false as const,
        eventMismatch: false as const,
        newUidEventConflict: false as const,
        credentials,
        wallet,
      };
    },
    { timeout: 15000, maxWait: 10000 }
  );

  if (outcome.notFound) {
    return { ok: false, reason: "CREDENTIAL_NOT_FOUND" };
  }
  if (outcome.eventMismatch) {
    return { ok: false, reason: "CREDENTIAL_EVENT_MISMATCH" };
  }
  if (outcome.newUidEventConflict) {
    return { ok: false, reason: "NEW_UID_ACTIVE_IN_OTHER_EVENT" };
  }

  return {
    ok: true,
    credentials: outcome.credentials.map(shapeCredential),
    wallet: outcome.wallet ? shapeWallet(outcome.wallet) : null,
    reason,
  };
}
export async function handleTopupWallet(userId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existingTx = await prisma.walletTransaction.findUnique({ where: { clientId }, include: walletTxInclude });
  if (existingTx) {
    return { ok: true, transaction: shapeWalletTransaction(existingTx), wallet: null };
  }

  const wallet = await resolveWallet(String(payload.walletId), payload.walletClientId);
  if (!wallet) {
    return { ok: false, retry: true, reason: "WALLET_NOT_SYNCED_YET" };
  }
  if (wallet.event.status !== "LIVE") {
    return { ok: false, reason: "EVENT_NOT_LIVE" };
  }
  if (wallet.ownerUserId !== userId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const amountCents = Number(payload.amountCents);
  const provider = getActivePaymentProvider();
  const charge = await provider.initiateCharge({
    orderClientId: clientId,
    amountCents,
    phoneNumber: payload.phoneNumber ? String(payload.phoneNumber) : undefined,
    mobileNetwork: payload.mobileNetwork ? String(payload.mobileNetwork) : undefined,
    description: `Wallet top-up — ${wallet.code}`,
  });

  const baseData = {
    clientId,
    type: "TOPUP",
    amountCents,
    currency: wallet.currency,
    providerReference: charge.reference || null,
    providerMessage: charge.message ?? null,
    phoneNumber: payload.phoneNumber ? String(payload.phoneNumber) : null,
    // Session 18 — persisted so the AirPay reconciliation report can break
    // top-up volume down by payment method; previously accepted here but
    // never saved to the row.
    mobileNetwork: payload.mobileNetwork ? String(payload.mobileNetwork) : null,
    walletId: wallet.id,
  };

  if (charge.status === "PAID") {
    // Credit the balance and log the transaction in one transaction — see
    // handleChargeWallet for why this codebase treats wallet balance
    // mutations as needing the same $transaction discipline as ticket
    // inventory (oversell guard) rather than two separate writes.
    const result = await prisma.$transaction(async (tx) => {
      const updatedWallet = await tx.wallet.update({
        where: { id: wallet.id },
        data: { balanceCents: { increment: amountCents } },
        include: walletInclude,
      });
      const transaction = await tx.walletTransaction.create({
        // airpayRef set only on confirmation (COMPLETED), never on a
        // PENDING/FAILED row below — see the schema comment on this column.
        data: { ...baseData, status: "COMPLETED", airpayRef: charge.reference || null },
        include: walletTxInclude,
      });
      return { updatedWallet, transaction };
    }, { timeout: 15000, maxWait: 10000 });

    // Best-effort, skipped silently when the attendee has no phone on
    // file — same discipline as the wristband-provisioned/low-balance
    // notifications above.
    if (result.updatedWallet.owner.phone) {
      await sendNotification({
        type: "WALLET_TOPUP_CONFIRMED",
        channel: "WHATSAPP",
        recipient: result.updatedWallet.owner.phone,
        subject: "Top-up confirmed",
        body: `💰 ${formatCents(amountCents, wallet.currency)} added to your Chaap wallet via ${payload.mobileNetwork ? String(payload.mobileNetwork) : "mobile money"}. New balance: ${formatCents(result.updatedWallet.balanceCents, result.updatedWallet.currency)}.`,
      });
    }

    return { ok: true, transaction: shapeWalletTransaction(result.transaction), wallet: shapeWallet(result.updatedWallet) };
  }

  // PENDING (awaiting buyer confirmation) or FAILED (declined) — either way
  // the balance is untouched. Both are legitimate terminal-for-now states,
  // not sync failures, so this still returns ok: true.
  const transaction = await prisma.walletTransaction.create({
    data: { ...baseData, status: charge.status === "PENDING" ? "PENDING" : "FAILED" },
    include: walletTxInclude,
  });
  return { ok: true, transaction: shapeWalletTransaction(transaction), wallet: shapeWallet(wallet) };
}

export async function handleCheckTopupStatus(payload: any) {
  const tx =
    (await prisma.walletTransaction.findUnique({
      where: { id: String(payload.walletTransactionId) },
      include: walletTxInclude,
    })) ??
    (payload.walletTransactionClientId
      ? await prisma.walletTransaction.findUnique({
          where: { clientId: String(payload.walletTransactionClientId) },
          include: walletTxInclude,
        })
      : null);

  if (!tx) {
    return { ok: false, retry: true, reason: "TRANSACTION_NOT_SYNCED_YET" };
  }
  if (tx.status !== "PENDING") {
    return { ok: true, transaction: shapeWalletTransaction(tx), wallet: null };
  }
  if (!tx.providerReference) {
    return { ok: true, transaction: shapeWalletTransaction(tx), wallet: null };
  }

  const result = await verifyAirpayOrder(tx.providerReference);
  if (result.status === "PENDING") {
    return { ok: true, transaction: shapeWalletTransaction(tx), wallet: null };
  }

  if (result.status === "PAID") {
    // Compare-and-swap on status so a racing auto-check (page mount) and a
    // manual "check status" click can't both credit the balance.
    const updated = await prisma.$transaction(async (dbTx) => {
      const res = await dbTx.walletTransaction.updateMany({
        where: { id: tx.id, status: "PENDING" },
        // airpayRef set here too — the poll-resolved confirmation path,
        // mirrored from handleTopupWallet's instant-PAID branch above.
        data: { status: "COMPLETED", providerMessage: result.message ?? null, airpayRef: result.reference || null },
      });
      if (res.count === 0) return null;
      const updatedWallet = await dbTx.wallet.update({
        where: { id: tx.walletId },
        data: { balanceCents: { increment: tx.amountCents ?? 0 } },
        include: walletInclude,
      });
      const updatedTx = await dbTx.walletTransaction.findUniqueOrThrow({
        where: { id: tx.id },
        include: walletTxInclude,
      });
      return { updatedWallet, updatedTx };
    }, { timeout: 15000, maxWait: 10000 });

    if (!updated) {
      // Already resolved by a concurrent check — fetch fresh and return it.
      const fresh = await prisma.walletTransaction.findUniqueOrThrow({ where: { id: tx.id }, include: walletTxInclude });
      return { ok: true, transaction: shapeWalletTransaction(fresh), wallet: null };
    }

    // Only just transitioned to COMPLETED by this call — mirrors
    // handleTopupWallet's instant-PAID notification above, for the
    // poll-resolved path (Airpay's real provider always returns PENDING
    // first, so most real top-ups confirm here rather than instantly).
    if (updated.updatedWallet.owner.phone) {
      await sendNotification({
        type: "WALLET_TOPUP_CONFIRMED",
        channel: "WHATSAPP",
        recipient: updated.updatedWallet.owner.phone,
        subject: "Top-up confirmed",
        body: `💰 ${formatCents(tx.amountCents ?? 0, updated.updatedWallet.currency)} added to your Chaap wallet via ${tx.mobileNetwork ?? "mobile money"}. New balance: ${formatCents(updated.updatedWallet.balanceCents, updated.updatedWallet.currency)}.`,
      });
    }

    return { ok: true, transaction: shapeWalletTransaction(updated.updatedTx), wallet: shapeWallet(updated.updatedWallet) };
  }

  // FAILED
  const updated = await prisma.walletTransaction.updateMany({
    where: { id: tx.id, status: "PENDING" },
    data: { status: "FAILED", providerMessage: result.message ?? null },
  });
  const fresh = await prisma.walletTransaction.findUniqueOrThrow({ where: { id: tx.id }, include: walletTxInclude });
  return { ok: true, transaction: shapeWalletTransaction(fresh), wallet: null, updated: updated.count > 0 };
}

export async function handleChargeWallet(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existingTx = await prisma.walletTransaction.findUnique({ where: { clientId }, include: walletTxInclude });
  if (existingTx) {
    const wallet = await prisma.wallet.findUnique({ where: { id: existingTx.walletId }, include: walletInclude });
    if (!wallet || wallet.event.organizationId !== organizationId) {
      return { ok: false, reason: "FORBIDDEN" };
    }
    return { ok: true, transaction: shapeWalletTransaction(existingTx), wallet: shapeWallet(wallet) };
  }

  const walletCode = String(payload.walletCode);
  const wallet = await prisma.wallet.findUnique({ where: { code: walletCode }, include: walletInclude });
  if (!wallet) {
    return { ok: false, retry: true, reason: "WALLET_NOT_FOUND" };
  }
  if (wallet.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (wallet.event.status !== "LIVE") {
    return { ok: false, reason: "EVENT_NOT_LIVE" };
  }

  const vendor =
    (await prisma.vendor.findUnique({ where: { id: String(payload.vendorId) } })) ??
    (payload.vendorClientId
      ? await prisma.vendor.findUnique({ where: { clientId: String(payload.vendorClientId) } })
      : null);
  if (!vendor) {
    return { ok: false, retry: true, reason: "VENDOR_NOT_SYNCED_YET" };
  }
  if (vendor.status !== "APPROVED") {
    return { ok: false, reason: "VENDOR_NOT_APPROVED" };
  }
  if (vendor.eventId !== wallet.eventId) {
    return { ok: false, reason: "VENDOR_EVENT_MISMATCH" };
  }

  const amountCents = Number(payload.amountCents);
  const item = payload.item ? String(payload.item).trim() || null : null;

  // Session 13 — attribute this charge to a specific group member, only
  // when the tap really was that member's own ticket on this exact shared
  // wallet (never trust the client's claim otherwise — a stray/forged
  // attendeeTicketId for an unrelated ticket or wallet is simply ignored).
  let spentByTicketId: string | null = null;
  let spentByMemberName: string | null = null;
  if (wallet.isGroupWallet && payload.attendeeTicketId) {
    const attendeeTicket = await prisma.ticket.findUnique({ where: { id: String(payload.attendeeTicketId) } });
    if (attendeeTicket?.ticketGroupId) {
      const group = await prisma.ticketGroup.findUnique({ where: { id: attendeeTicket.ticketGroupId } });
      if (group?.sharedWalletId === wallet.id) {
        spentByTicketId = attendeeTicket.id;
        spentByMemberName = attendeeTicket.groupMemberName;
      }
    }
  }

  // Compare-and-swap + audit log, atomically paired — same $transaction
  // discipline handleSellTickets/handleRefundOrder use for inventory, and
  // the same Neon-pooled-connection timeout every $transaction here needs.
  // The WHERE clause on the updateMany itself enforces the balance floor,
  // so at most one concurrent charge against the same wallet can succeed —
  // no separate read-then-write race window.
  const result = await prisma.$transaction(async (tx) => {
    const res = await tx.wallet.updateMany({
      where: { id: wallet.id, balanceCents: { gte: amountCents } },
      data: { balanceCents: { decrement: amountCents } },
    });

    if (res.count === 0) {
      // Declined, not a sync failure — log it (audit trail, same reasoning
      // as a FAILED top-up) and report ok:true with declined:true, matching
      // how handleSellTickets reports an oversold order as a successful
      // sync with a flag rather than a dropped/retried outbox entry.
      const declinedTx = await tx.walletTransaction.create({
        data: {
          clientId,
          type: "SALE",
          status: "FAILED",
          amountCents,
          currency: wallet.currency,
          walletId: wallet.id,
          vendorId: vendor.id,
          item,
          spentByTicketId,
          spentByMemberName,
          providerMessage: "Insufficient balance",
        },
        include: walletTxInclude,
      });
      return { declined: true as const, transaction: declinedTx, wallet: null };
    }

    const updatedWallet = await tx.wallet.findUniqueOrThrow({ where: { id: wallet.id }, include: walletInclude });
    const transaction = await tx.walletTransaction.create({
      data: {
        clientId,
        type: "SALE",
        status: "COMPLETED",
        amountCents,
        currency: wallet.currency,
        walletId: wallet.id,
        vendorId: vendor.id,
        item,
        spentByTicketId,
        spentByMemberName,
      },
      include: walletTxInclude,
    });
    return { declined: false as const, transaction, wallet: updatedWallet };
  }, { timeout: 15000, maxWait: 10000 });

  if (result.declined) {
    return {
      ok: true,
      transaction: shapeWalletTransaction(result.transaction),
      wallet: shapeWallet(wallet),
      declined: true,
      reason: "INSUFFICIENT_BALANCE",
    };
  }

  // Low-balance warning — TZS-specific threshold (this app's one real
  // currency; a USD/other-currency wallet's 2000-cent balance means
  // something completely different, so this deliberately doesn't fire for
  // those). Best-effort, skipped silently when the attendee has no phone
  // on file, same discipline as the wristband-provisioned SMS above.
  if (result.wallet.currency === "TZS" && result.wallet.balanceCents < 200000 && result.wallet.owner?.phone) {
    await sendNotification({
      type: "LOW_WALLET_BALANCE",
      channel: "WHATSAPP",
      recipient: result.wallet.owner.phone,
      subject: "Low wallet balance",
      body: `⚠️ Your Chaap balance is low (${formatCents(result.wallet.balanceCents, result.wallet.currency)}). Top up at any station to keep spending.`,
    });
  }

  return { ok: true, transaction: shapeWalletTransaction(result.transaction), wallet: shapeWallet(result.wallet) };
}

// Session 15 — split payment: charge a wallet whose balance can't cover the
// full amount by topping it up via AirPay for exactly the shortfall, then
// applying the full charge. Two WalletTransactions come out of a completed
// split: a TOPUP (the AirPay shortfall, clientId `${clientId}-topup`) and a
// SALE (the full charge, clientId `clientId`) — this is deliberate, not two
// separate ops, so both land in the exact same volume/analytics buckets a
// normal top-up and a normal sale already do (see summarizeWalletActivity/
// liveEventStats in analytics.ts) with zero new fields anywhere.
export async function handleSplitPayment(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.clientId);
  const topupClientId = `${clientId}-topup`;

  // Idempotent replay — a retried outbox entry (dropped response after the
  // server actually committed) must return the same result rather than
  // re-charging AirPay or touching the wallet a second time. Looked up by
  // the SALE row alone: every completed-or-declined attempt always creates
  // one, so its presence alone tells us this clientId was already handled.
  const existingSale = await prisma.walletTransaction.findUnique({ where: { clientId }, include: walletTxInclude });
  if (existingSale) {
    const wallet = await prisma.wallet.findUnique({ where: { id: existingSale.walletId }, include: walletInclude });
    if (!wallet || wallet.event.organizationId !== organizationId) {
      return { ok: false, reason: "FORBIDDEN" };
    }
    const existingTopup = await prisma.walletTransaction.findUnique({ where: { clientId: topupClientId }, include: walletTxInclude });
    return {
      ok: true,
      transaction: shapeWalletTransaction(existingSale),
      topupTransaction: existingTopup ? shapeWalletTransaction(existingTopup) : null,
      wallet: shapeWallet(wallet),
      declined: existingSale.status === "FAILED",
    };
  }

  const walletCode = String(payload.walletCode);
  const wallet = await prisma.wallet.findUnique({ where: { code: walletCode }, include: walletInclude });
  if (!wallet) {
    return { ok: false, retry: true, reason: "WALLET_NOT_FOUND" };
  }
  if (wallet.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (wallet.event.status !== "LIVE") {
    return { ok: false, reason: "EVENT_NOT_LIVE" };
  }

  const vendor =
    (await prisma.vendor.findUnique({ where: { id: String(payload.vendorId) } })) ??
    (payload.vendorClientId ? await prisma.vendor.findUnique({ where: { clientId: String(payload.vendorClientId) } }) : null);
  if (!vendor) {
    return { ok: false, retry: true, reason: "VENDOR_NOT_SYNCED_YET" };
  }
  if (vendor.status !== "APPROVED") {
    return { ok: false, reason: "VENDOR_NOT_APPROVED" };
  }
  if (vendor.eventId !== wallet.eventId) {
    return { ok: false, reason: "VENDOR_EVENT_MISMATCH" };
  }

  const totalAmountCents = Number(payload.totalAmountCents);
  const item = payload.item ? String(payload.item).trim() || null : null;

  // Same group-wallet attribution as handleChargeWallet — only trusted when
  // the ticket really does belong to this exact shared wallet.
  let spentByTicketId: string | null = null;
  let spentByMemberName: string | null = null;
  if (wallet.isGroupWallet && payload.attendeeTicketId) {
    const attendeeTicket = await prisma.ticket.findUnique({ where: { id: String(payload.attendeeTicketId) } });
    if (attendeeTicket?.ticketGroupId) {
      const group = await prisma.ticketGroup.findUnique({ where: { id: attendeeTicket.ticketGroupId } });
      if (group?.sharedWalletId === wallet.id) {
        spentByTicketId = attendeeTicket.id;
        spentByMemberName = attendeeTicket.groupMemberName;
      }
    }
  }

  // Re-verify balance server-side — never trust the client's shortfall math,
  // which was computed from a possibly-stale local balance (e.g. a top-up
  // made at another terminal landed since the split prompt was shown).
  const walletContributionCents = Math.min(wallet.balanceCents, totalAmountCents);
  const topUpAmountCents = totalAmountCents - walletContributionCents;

  // Balance alone covers it now — no AirPay charge needed, this is just a
  // normal sale. Same CAS-decrement-then-create shape as handleChargeWallet.
  if (topUpAmountCents <= 0) {
    const result = await prisma.$transaction(async (tx) => {
      const res = await tx.wallet.updateMany({
        where: { id: wallet.id, balanceCents: { gte: totalAmountCents } },
        data: { balanceCents: { decrement: totalAmountCents } },
      });
      if (res.count === 0) {
        const declinedTx = await tx.walletTransaction.create({
          data: {
            clientId, type: "SALE", status: "FAILED", amountCents: totalAmountCents, currency: wallet.currency,
            walletId: wallet.id, vendorId: vendor.id, item, spentByTicketId, spentByMemberName,
            providerMessage: "Insufficient balance",
          },
          include: walletTxInclude,
        });
        return { declined: true as const, transaction: declinedTx, wallet };
      }
      const updatedWallet = await tx.wallet.findUniqueOrThrow({ where: { id: wallet.id }, include: walletInclude });
      const transaction = await tx.walletTransaction.create({
        data: {
          clientId, type: "SALE", status: "COMPLETED", amountCents: totalAmountCents, currency: wallet.currency,
          walletId: wallet.id, vendorId: vendor.id, item, spentByTicketId, spentByMemberName,
        },
        include: walletTxInclude,
      });
      return { declined: false as const, transaction, wallet: updatedWallet };
    }, { timeout: 15000, maxWait: 10000 });

    return {
      ok: true,
      transaction: shapeWalletTransaction(result.transaction),
      topupTransaction: null,
      wallet: shapeWallet(result.wallet),
      declined: result.declined,
      reason: result.declined ? "INSUFFICIENT_BALANCE" : undefined,
    };
  }

  // Genuine shortfall — STK-push the attendee for exactly the difference.
  const provider = getActivePaymentProvider();
  const charge = await provider.initiateCharge({
    orderClientId: clientId,
    amountCents: topUpAmountCents,
    phoneNumber: String(payload.phoneNumber),
    mobileNetwork: payload.mobileNetwork ? String(payload.mobileNetwork) : undefined,
    description: `Split payment top-up — ${wallet.code}`,
  });

  if (charge.status !== "PAID") {
    // Not confirmed — the wallet is never touched. "PENDING" (real AirPay's
    // poll-based confirmation) is treated the same as "FAILED" here: this
    // op has no separate confirm-later step (unlike TOPUP_WALLET/
    // CHECK_TOPUP_STATUS), so an unconfirmed charge simply doesn't complete
    // — staff retry from the terminal with a fresh clientId once the
    // attendee has actually confirmed on their phone. Recorded as a FAILED
    // SALE (not silently dropped) so it shows in history and so a genuine
    // outbox retry of THIS SAME attempt is idempotent via the replay check
    // above, rather than firing a second STK push for the same charge.
    const failedTx = await prisma.walletTransaction.create({
      data: {
        clientId, type: "SALE", status: "FAILED", amountCents: totalAmountCents, currency: wallet.currency,
        walletId: wallet.id, vendorId: vendor.id, item, spentByTicketId, spentByMemberName,
        providerReference: charge.reference || null,
        providerMessage:
          charge.status === "PENDING"
            ? "AirPay top-up not confirmed — ask the attendee to check their phone and try again."
            : charge.message ?? "AirPay declined the top-up.",
      },
      include: walletTxInclude,
    });
    return {
      ok: true,
      transaction: shapeWalletTransaction(failedTx),
      topupTransaction: null,
      wallet: shapeWallet(wallet),
      declined: true,
      reason: "AIRPAY_NOT_CONFIRMED",
    };
  }

  // AirPay confirmed — credit the top-up FIRST (that's real money that just
  // left the attendee's mobile money account), then attempt the full
  // charge. Crediting before charging means that if the charge's own CAS
  // somehow fails (a concurrent charge on this same wallet landed in the
  // instant between the balance check above and this transaction), the
  // topped-up amount stays credited to the attendee's wallet rather than
  // being lost — the "refund the top-up" the spec asks for, done as a
  // wallet credit rather than an AirPay-side reversal API this codebase has
  // no way to call (payments/airpay.ts exposes initiateCharge and
  // verifyAirpayOrder only — no refund endpoint).
  const result = await prisma.$transaction(async (tx) => {
    const topupTx = await tx.walletTransaction.create({
      data: {
        clientId: topupClientId, type: "TOPUP", status: "COMPLETED", amountCents: topUpAmountCents,
        currency: wallet.currency, providerReference: charge.reference || null, providerMessage: charge.message ?? null,
        phoneNumber: String(payload.phoneNumber), walletId: wallet.id,
      },
      include: walletTxInclude,
    });
    await tx.wallet.update({ where: { id: wallet.id }, data: { balanceCents: { increment: topUpAmountCents } } });

    const chargeRes = await tx.wallet.updateMany({
      where: { id: wallet.id, balanceCents: { gte: totalAmountCents } },
      data: { balanceCents: { decrement: totalAmountCents } },
    });

    if (chargeRes.count === 0) {
      const declinedTx = await tx.walletTransaction.create({
        data: {
          clientId, type: "SALE", status: "FAILED", amountCents: totalAmountCents, currency: wallet.currency,
          walletId: wallet.id, vendorId: vendor.id, item, spentByTicketId, spentByMemberName,
          providerMessage: "Top-up completed but balance still insufficient — try charging again.",
        },
        include: walletTxInclude,
      });
      const walletAfterTopup = await tx.wallet.findUniqueOrThrow({ where: { id: wallet.id }, include: walletInclude });
      return { declined: true as const, topupTx, transaction: declinedTx, wallet: walletAfterTopup };
    }

    const finalWallet = await tx.wallet.findUniqueOrThrow({ where: { id: wallet.id }, include: walletInclude });
    const saleTx = await tx.walletTransaction.create({
      data: {
        clientId, type: "SALE", status: "COMPLETED", amountCents: totalAmountCents, currency: wallet.currency,
        walletId: wallet.id, vendorId: vendor.id, item, spentByTicketId, spentByMemberName,
      },
      include: walletTxInclude,
    });
    return { declined: false as const, topupTx, transaction: saleTx, wallet: finalWallet };
  }, { timeout: 15000, maxWait: 10000 });

  return {
    ok: true,
    transaction: shapeWalletTransaction(result.transaction),
    topupTransaction: shapeWalletTransaction(result.topupTx),
    wallet: shapeWallet(result.wallet),
    declined: result.declined,
    reason: result.declined ? "INSUFFICIENT_BALANCE_AFTER_TOPUP" : undefined,
  };
}

function shapeDirectSaleTransaction(t: any) {
  return {
    id: t.id,
    clientId: t.clientId,
    eventId: t.eventId,
    vendorUserId: t.vendorUserId,
    amountCents: t.amountCents,
    currency: t.currency,
    customerPhone: t.customerPhone,
    mobileNetwork: t.mobileNetwork,
    airpayRef: t.airpayRef ?? null,
    providerReference: t.providerReference ?? null,
    providerMessage: t.providerMessage ?? null,
    status: t.status,
    item: t.item ?? null,
    createdAt: t.createdAt.toISOString(),
    resolvedAt: t.resolvedAt ? t.resolvedAt.toISOString() : null,
  };
}

// Session 28 — vendor terminal Direct Sale: STK-push a walk-up customer with
// no wristband. Mirrors handleTopupWallet's exact initiate-then-branch
// shape (instant PAID vs. PENDING-awaiting-confirmation vs. FAILED), but
// against the standalone DirectSaleTransaction table instead of
// WalletTransaction — there's no wallet to credit either way.
export async function handleChargeDirectSale(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.directSaleTransaction.findUnique({ where: { clientId } });
  if (existing) {
    if (existing.eventId) {
      const event = await prisma.event.findUnique({ where: { id: existing.eventId }, select: { organizationId: true } });
      if (!event || event.organizationId !== organizationId) {
        return { ok: false, reason: "FORBIDDEN" };
      }
    }
    return { ok: true, transaction: shapeDirectSaleTransaction(existing) };
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (event.status !== "LIVE") {
    return { ok: false, reason: "EVENT_NOT_LIVE" };
  }

  const amountCents = Number(payload.amountCents);
  const customerPhone = String(payload.customerPhone).trim();
  const mobileNetwork = String(payload.mobileNetwork);
  const item = payload.item ? String(payload.item).trim() || null : null;

  const provider = getActivePaymentProvider();
  const charge = await provider.initiateCharge({
    orderClientId: clientId,
    amountCents,
    phoneNumber: customerPhone,
    mobileNetwork,
    description: `Direct sale — ${event.title}`,
  });

  const baseData = {
    clientId,
    eventId: event.id,
    vendorUserId: userId,
    amountCents,
    currency: event.currency,
    customerPhone,
    mobileNetwork,
    item,
    providerReference: charge.reference || null,
    providerMessage: charge.message ?? null,
  };

  if (charge.status === "PAID") {
    const transaction = await prisma.directSaleTransaction.create({
      data: { ...baseData, status: "CONFIRMED", airpayRef: charge.reference || null, resolvedAt: new Date() },
    });
    await sendDirectSaleReceipt(transaction);
    return { ok: true, transaction: shapeDirectSaleTransaction(transaction) };
  }

  // PENDING (awaiting the customer's confirmation on their phone) or FAILED
  // (declined outright, e.g. an invalid number) — the terminal's polling
  // loop (CHECK_DIRECT_SALE_STATUS) takes it from here for PENDING.
  const transaction = await prisma.directSaleTransaction.create({
    data: { ...baseData, status: charge.status === "PENDING" ? "PENDING" : "FAILED", resolvedAt: charge.status === "PENDING" ? null : new Date() },
  });
  return { ok: true, transaction: shapeDirectSaleTransaction(transaction) };
}

// Best-effort SMS receipt via Africa's Talking (src/lib/sms.ts), same
// silent-skip-if-unconfigured discipline as every other sendNotification
// call in this file — never blocks/throws the charge itself.
async function sendDirectSaleReceipt(transaction: { customerPhone: string; amountCents: number; currency: string; mobileNetwork: string }) {
  await sendNotification({
    type: "DIRECT_SALE_RECEIPT",
    channel: "SMS",
    recipient: transaction.customerPhone,
    subject: "Payment received",
    body: `Chaap: payment of ${formatCents(transaction.amountCents, transaction.currency)} received via ${transaction.mobileNetwork}. Thank you!`,
  });
}

// Polled every 5s by the terminal while a Direct Sale is PENDING. Mirrors
// handleCheckTopupStatus's CAS-on-status shape exactly, minus any wallet
// balance to credit.
export async function handleCheckDirectSaleStatus(payload: any) {
  const tx =
    (await prisma.directSaleTransaction.findUnique({ where: { id: String(payload.directSaleId) } })) ??
    (payload.directSaleClientId
      ? await prisma.directSaleTransaction.findUnique({ where: { clientId: String(payload.directSaleClientId) } })
      : null);

  if (!tx) {
    return { ok: false, retry: true, reason: "TRANSACTION_NOT_SYNCED_YET" };
  }
  if (tx.status !== "PENDING") {
    return { ok: true, transaction: shapeDirectSaleTransaction(tx) };
  }
  if (!tx.providerReference) {
    return { ok: true, transaction: shapeDirectSaleTransaction(tx) };
  }

  const result = await verifyAirpayOrder(tx.providerReference);
  if (result.status === "PENDING") {
    return { ok: true, transaction: shapeDirectSaleTransaction(tx) };
  }

  if (result.status === "PAID") {
    // Compare-and-swap so a racing auto-poll tick can't double-confirm.
    const updated = await prisma.directSaleTransaction.updateMany({
      where: { id: tx.id, status: "PENDING" },
      data: { status: "CONFIRMED", providerMessage: result.message ?? null, airpayRef: result.reference || null, resolvedAt: new Date() },
    });
    const fresh = await prisma.directSaleTransaction.findUniqueOrThrow({ where: { id: tx.id } });
    // Only just transitioned by THIS call — same "only the winner notifies"
    // discipline as handleCheckTopupStatus.
    if (updated.count > 0) {
      await sendDirectSaleReceipt(fresh);
    }
    return { ok: true, transaction: shapeDirectSaleTransaction(fresh) };
  }

  // FAILED
  await prisma.directSaleTransaction.updateMany({
    where: { id: tx.id, status: "PENDING" },
    data: { status: "FAILED", providerMessage: result.message ?? null, resolvedAt: new Date() },
  });
  const fresh = await prisma.directSaleTransaction.findUniqueOrThrow({ where: { id: tx.id } });
  return { ok: true, transaction: shapeDirectSaleTransaction(fresh) };
}

// Staff "never mind" for a still-PENDING direct sale — same dual-lookup,
// CAS-if-still-PENDING, idempotent-on-replay shape as
// handleCancelPendingOrder. No inventory/balance to release, unlike that
// order-cancellation counterpart.
export async function handleCancelDirectSale(userId: string, payload: any) {
  const tx =
    (await prisma.directSaleTransaction.findUnique({ where: { id: String(payload.directSaleId) } })) ??
    (payload.directSaleClientId
      ? await prisma.directSaleTransaction.findUnique({ where: { clientId: String(payload.directSaleClientId) } })
      : null);

  if (!tx) {
    return { ok: false, retry: true, reason: "TRANSACTION_NOT_SYNCED_YET" };
  }
  if (tx.vendorUserId !== userId) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  if (tx.status !== "PENDING") {
    return { ok: true, transaction: shapeDirectSaleTransaction(tx) };
  }

  await prisma.directSaleTransaction.updateMany({
    where: { id: tx.id, status: "PENDING" },
    data: { status: "CANCELLED", resolvedAt: new Date() },
  });
  const fresh = await prisma.directSaleTransaction.findUniqueOrThrow({ where: { id: tx.id } });
  return { ok: true, transaction: shapeDirectSaleTransaction(fresh) };
}

// Buyer-initiated cash-out of a leftover wallet balance. No real
// disbursement API exists anywhere in this codebase (not even organizer
// settlements call one — see runSettlement's SIM- reference), so this is
// deliberately a request → organizer-review → paid workflow, not an
// automated payout: the balance is reserved (CAS-decremented) immediately
// so it can't be double-spent or double-withdrawn, and the resulting
// PENDING transaction sits until an organizer approves (asserting they've
// paid the buyer out manually) or rejects (refunding the balance) it — see
// handleApproveWithdrawal/handleRejectWithdrawal below. Deliberately no
// EVENT_NOT_LIVE gate, unlike handleTopupWallet — cashing out is exactly
// what a buyer needs to do once an event has ended, or even if cancelled.
export async function handleWithdrawWallet(userId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existingTx = await prisma.walletTransaction.findUnique({ where: { clientId }, include: walletTxInclude });
  if (existingTx) {
    return { ok: true, transaction: shapeWalletTransaction(existingTx), wallet: null };
  }

  const wallet = await resolveWallet(String(payload.walletId), payload.walletClientId);
  if (!wallet) {
    return { ok: false, retry: true, reason: "WALLET_NOT_SYNCED_YET" };
  }
  if (wallet.ownerUserId !== userId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const amountCents = Number(payload.amountCents);
  const phoneNumber = String(payload.phoneNumber);
  const mobileNetwork = String(payload.mobileNetwork);

  // Same CAS discipline as handleChargeWallet — the WHERE clause on the
  // updateMany is the balance floor guard, so at most one concurrent
  // withdraw/charge against the same wallet can succeed.
  const result = await prisma.$transaction(async (tx) => {
    const res = await tx.wallet.updateMany({
      where: { id: wallet.id, balanceCents: { gte: amountCents } },
      data: { balanceCents: { decrement: amountCents } },
    });

    if (res.count === 0) {
      const declinedTx = await tx.walletTransaction.create({
        data: {
          clientId, type: "WITHDRAWAL", status: "FAILED",
          amountCents, currency: wallet.currency, walletId: wallet.id,
          phoneNumber, mobileNetwork,
          providerMessage: "Insufficient balance",
        },
        include: walletTxInclude,
      });
      return { declined: true as const, transaction: declinedTx, wallet: null };
    }

    const updatedWallet = await tx.wallet.findUniqueOrThrow({ where: { id: wallet.id }, include: walletInclude });
    const transaction = await tx.walletTransaction.create({
      data: {
        clientId, type: "WITHDRAWAL", status: "PENDING",
        amountCents, currency: wallet.currency, walletId: wallet.id,
        phoneNumber, mobileNetwork,
      },
      include: walletTxInclude,
    });
    return { declined: false as const, transaction, wallet: updatedWallet };
  }, { timeout: 15000, maxWait: 10000 });

  if (result.declined) {
    return {
      ok: true,
      transaction: shapeWalletTransaction(result.transaction),
      wallet: shapeWallet(wallet),
      declined: true,
      reason: "INSUFFICIENT_BALANCE",
    };
  }

  // Notify the org's OWNER a request is waiting — after commit, mirroring
  // createSupportTicket's pattern in support-handlers.ts.
  const owner = await prisma.organizationMembership.findFirst({
    where: { organizationId: wallet.event.organizationId, role: "OWNER" },
    include: { user: { select: { email: true, name: true } } },
  });
  if (owner) {
    await sendNotification({
      type: "WITHDRAWAL_REQUESTED",
      channel: "EMAIL",
      recipient: owner.user.email,
      subject: `New wallet withdrawal request — ${formatCents(amountCents, wallet.currency)}`,
      body: `Hi ${owner.user.name}, a buyer requested to withdraw ${formatCents(amountCents, wallet.currency)} from their wallet (${wallet.code}). Review and pay them out from your dashboard.`,
    });
  }

  return { ok: true, transaction: shapeWalletTransaction(result.transaction), wallet: shapeWallet(result.wallet) };
}

async function resolveWithdrawalTransaction(walletTransactionId: string, walletTransactionClientId?: string | null) {
  return (
    (await prisma.walletTransaction.findUnique({
      where: { id: walletTransactionId },
      include: { ...walletTxInclude, wallet: { include: walletInclude } },
    })) ??
    (walletTransactionClientId
      ? await prisma.walletTransaction.findUnique({
          where: { clientId: walletTransactionClientId },
          include: { ...walletTxInclude, wallet: { include: walletInclude } },
        })
      : null)
  );
}

// Organizer marks a pending withdrawal as paid — this is their assertion
// that they've sent the buyer the money themselves (mobile money/cash),
// outside the platform, since no automated disbursement API exists (see
// handleWithdrawWallet's header comment). No balance change here — it was
// already reserved when the withdrawal was requested.
export async function handleApproveWithdrawal(userId: string, organizationId: string, payload: any) {
  const tx = await resolveWithdrawalTransaction(String(payload.walletTransactionId), payload.walletTransactionClientId);
  if (!tx) {
    return { ok: false, retry: true, reason: "TRANSACTION_NOT_SYNCED_YET" };
  }
  if (tx.type !== "WITHDRAWAL") {
    return { ok: false, reason: "NOT_A_WITHDRAWAL" };
  }
  if ((tx as any).wallet.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  // CAS on status so a replayed/racing approve can't double-fire the
  // notification below — same discipline as handleCheckTopupStatus.
  const res = await prisma.walletTransaction.updateMany({
    where: { id: tx.id, status: "PENDING" },
    data: { status: "COMPLETED" },
  });
  const fresh = await prisma.walletTransaction.findUniqueOrThrow({ where: { id: tx.id }, include: walletTxInclude });

  if (res.count === 0) {
    // Already resolved (replay/race) — idempotent no-op.
    return { ok: true, transaction: shapeWalletTransaction(fresh) };
  }

  const walletOwner = await prisma.wallet.findUniqueOrThrow({
    where: { id: fresh.walletId },
    include: { owner: { select: { email: true, name: true } }, event: { select: { title: true } } },
  });
  await sendNotification({
    type: "WITHDRAWAL_DECIDED",
    channel: "EMAIL",
    recipient: walletOwner.owner.email,
    subject: "Your withdrawal request has been paid",
    body: `Hi ${walletOwner.owner.name}, your withdrawal of ${formatCents(fresh.amountCents ?? 0, fresh.currency)} for ${walletOwner.event.title} has been approved and paid out via ${fresh.mobileNetwork ?? "mobile money"} to ${fresh.phoneNumber}.`,
  });

  return { ok: true, transaction: shapeWalletTransaction(fresh) };
}

// Organizer declines a pending withdrawal — CAS-refunds the reserved
// balance back atomically with the status transition, so a replayed
// reject can never double-refund (the updateMany's WHERE status:"PENDING"
// is the single source of truth for "did this attempt actually win").
export async function handleRejectWithdrawal(userId: string, organizationId: string, payload: any) {
  const tx = await resolveWithdrawalTransaction(String(payload.walletTransactionId), payload.walletTransactionClientId);
  if (!tx) {
    return { ok: false, retry: true, reason: "TRANSACTION_NOT_SYNCED_YET" };
  }
  if (tx.type !== "WITHDRAWAL") {
    return { ok: false, reason: "NOT_A_WITHDRAWAL" };
  }
  if ((tx as any).wallet.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const reason = payload.reason ? String(payload.reason) : null;

  const result = await prisma.$transaction(async (dbTx) => {
    const res = await dbTx.walletTransaction.updateMany({
      where: { id: tx.id, status: "PENDING" },
      data: { status: "FAILED", providerMessage: reason },
    });
    if (res.count === 0) return null; // already resolved — backstops double-refund
    const updatedWallet = await dbTx.wallet.update({
      where: { id: tx.walletId },
      data: { balanceCents: { increment: tx.amountCents ?? 0 } },
      include: walletInclude,
    });
    const updatedTx = await dbTx.walletTransaction.findUniqueOrThrow({ where: { id: tx.id }, include: walletTxInclude });
    return { updatedWallet, updatedTx };
  }, { timeout: 15000, maxWait: 10000 });

  if (!result) {
    const fresh = await prisma.walletTransaction.findUniqueOrThrow({ where: { id: tx.id }, include: walletTxInclude });
    return { ok: true, transaction: shapeWalletTransaction(fresh), wallet: null };
  }

  const walletOwner = await prisma.wallet.findUniqueOrThrow({
    where: { id: tx.walletId },
    include: { owner: { select: { email: true, name: true } }, event: { select: { title: true } } },
  });
  await sendNotification({
    type: "WITHDRAWAL_DECIDED",
    channel: "EMAIL",
    recipient: walletOwner.owner.email,
    subject: "Your withdrawal request was declined",
    body: `Hi ${walletOwner.owner.name}, your withdrawal request for ${walletOwner.event.title} was declined${reason ? `: ${reason}.` : "."} The balance has been returned to your wallet.`,
  });

  return { ok: true, transaction: shapeWalletTransaction(result.updatedTx), wallet: shapeWallet(result.updatedWallet) };
}

export async function handleSponsorTap(userId: string, organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existingTx = await prisma.walletTransaction.findUnique({ where: { clientId }, include: walletTxInclude });
  if (existingTx) {
    const wallet = await prisma.wallet.findUnique({ where: { id: existingTx.walletId }, include: walletInclude });
    if (!wallet || wallet.event.organizationId !== organizationId) {
      return { ok: false, reason: "FORBIDDEN" };
    }
    return { ok: true, transaction: shapeWalletTransaction(existingTx) };
  }

  const walletCode = String(payload.walletCode);
  const wallet = await prisma.wallet.findUnique({ where: { code: walletCode }, include: walletInclude });
  if (!wallet) {
    return { ok: false, retry: true, reason: "WALLET_NOT_FOUND" };
  }
  if (wallet.event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const sponsor =
    (await prisma.sponsor.findUnique({ where: { id: String(payload.sponsorId) } })) ??
    (payload.sponsorClientId
      ? await prisma.sponsor.findUnique({ where: { clientId: String(payload.sponsorClientId) } })
      : null);
  if (!sponsor) {
    return { ok: false, retry: true, reason: "SPONSOR_NOT_SYNCED_YET" };
  }
  if (sponsor.eventId !== wallet.eventId) {
    return { ok: false, reason: "SPONSOR_EVENT_MISMATCH" };
  }

  // Wrapped in a transaction (unlike before campaigns existed) so the
  // redemption-cap increment and the tap row commit atomically — same
  // discipline as handleChargeWallet's balance CAS.
  const result = await prisma.$transaction(async (tx) => {
    let campaignId: string | null = null;
    let campaignRejectReason: string | null = null;

    const rawCampaignId = payload.campaignId ? String(payload.campaignId) : null;
    if (rawCampaignId || payload.campaignClientId) {
      const campaign =
        (rawCampaignId ? await tx.sponsorCampaign.findUnique({ where: { id: rawCampaignId } }) : null) ??
        (payload.campaignClientId
          ? await tx.sponsorCampaign.findUnique({ where: { clientId: String(payload.campaignClientId) } })
          : null);

      // Never blocks the tap itself — an invalid/inapplicable campaign
      // just means no redemption, same soft-fail philosophy as
      // DiscountCode in handleSellTickets.
      if (!campaign) campaignRejectReason = "CAMPAIGN_NOT_FOUND";
      else if (campaign.sponsorId !== sponsor.id) campaignRejectReason = "CAMPAIGN_SPONSOR_MISMATCH";
      else if (!campaign.active) campaignRejectReason = "CAMPAIGN_INACTIVE";
      else if (campaign.expiresAt && campaign.expiresAt < new Date()) campaignRejectReason = "CAMPAIGN_EXPIRED";
      else {
        const already = await tx.walletTransaction.findFirst({
          where: { campaignId: campaign.id, walletId: wallet.id },
        });
        if (already) {
          campaignRejectReason = "CAMPAIGN_ALREADY_REDEEMED";
        } else {
          // CAS on redemptionCount — same discipline as DiscountCode's
          // redemption in handleSellTickets, so two staff racing the last
          // redemption slot for two different attendees can't both win.
          const res = await tx.sponsorCampaign.updateMany({
            where: {
              id: campaign.id,
              active: true,
              OR: [{ maxRedemptions: null }, { redemptionCount: { lt: campaign.maxRedemptions ?? 0 } }],
            },
            data: { redemptionCount: { increment: 1 } },
          });
          if (res.count === 1) {
            campaignId = campaign.id;
          } else {
            campaignRejectReason = "CAMPAIGN_MAX_REDEEMED"; // lost the race
          }
        }
      }
    }

    const transaction = await tx.walletTransaction.create({
      data: {
        clientId,
        type: "SPONSOR_TAP",
        status: "COMPLETED",
        currency: wallet.currency,
        walletId: wallet.id,
        sponsorId: sponsor.id,
        campaignId,
        // Blank/whitespace-only collapses to null, so every downstream read
        // only ever checks truthy/falsy, never "" vs null.
        note: payload.note ? String(payload.note).trim() || null : null,
      },
      include: walletTxInclude,
    });

    return { transaction, campaignRedeemed: campaignId !== null, campaignRejectReason };
  }, { timeout: 15000, maxWait: 10000 });

  return {
    ok: true,
    transaction: shapeWalletTransaction(result.transaction),
    campaignRedeemed: result.campaignRedeemed,
    campaignRejectReason: result.campaignRejectReason,
  };
}

// ---------- Session 12: marathon chip timing ----------

function shapeChipTime(c: any, extra: { athleteName: string; bib: string; ticketTypeName: string; timingPointName: string }) {
  return {
    id: c.id,
    clientId: c.clientId,
    eventId: c.eventId,
    timingPointId: c.timingPointId,
    credentialId: c.credentialId,
    recordedAt: c.recordedAt.toISOString(),
    gunTimeOffsetSeconds: c.gunTimeOffsetSeconds,
    splitTimeSeconds: c.splitTimeSeconds,
    dnfReason: c.dnfReason,
    syncedAt: c.syncedAt ? c.syncedAt.toISOString() : null,
    athleteName: extra.athleteName,
    bib: extra.bib,
    ticketTypeName: extra.ticketTypeName,
    timingPointName: extra.timingPointName,
  };
}

// A QR/manual ticket-code scan and an NFC wristband tap both have to land
// on the exact same thing: the athlete's ACTIVE, ticket-linked Credential —
// see the RECORD_CHIP_TIME payload's own comment for why. Scoped to the
// scanning organisation on both paths, same as every other cross-tenant
// lookup in this file.
async function resolveCredentialForTiming(
  organizationId: string,
  payload: { nfcUid?: string; ticketCode?: string }
) {
  const credentialInclude = {
    ticket: {
      include: {
        ticketType: { select: { name: true } },
        order: { select: { userId: true, user: { select: { name: true } } } },
      },
    },
  } as const;

  if (payload.nfcUid) {
    return prisma.credential.findFirst({
      where: { organizationId, nfcUid: String(payload.nfcUid), status: "ACTIVE", ticketId: { not: null } },
      include: credentialInclude,
    });
  }
  if (payload.ticketCode) {
    const ticket = await prisma.ticket.findUnique({ where: { code: String(payload.ticketCode) } });
    if (!ticket) return null;
    return prisma.credential.findFirst({
      where: { organizationId, ticketId: ticket.id, status: "ACTIVE" },
      include: credentialInclude,
    });
  }
  return null;
}

export async function handleRecordChipTime(organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.chipTime.findUnique({ where: { clientId } });
  if (existing) {
    // Idempotent replay — re-shape from scratch rather than trust a stale
    // cached name, same reasoning every other handler's early-return takes.
    return recordedChipTimeResult(existing.id);
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const timingPoint =
    (await prisma.timingPoint.findUnique({ where: { id: String(payload.timingPointId) } })) ??
    (payload.timingPointClientId
      ? await prisma.timingPoint.findUnique({ where: { clientId: String(payload.timingPointClientId) } })
      : null);
  if (!timingPoint || timingPoint.eventId !== event.id) {
    return { ok: false, retry: true, reason: "TIMING_POINT_NOT_SYNCED_YET" };
  }

  const credential = await resolveCredentialForTiming(organizationId, payload);
  if (!credential) {
    return { ok: false, reason: "CREDENTIAL_NOT_FOUND" };
  }

  // One tap per athlete per point — a re-scan of the same wristband at the
  // same mat returns the existing row rather than erroring or duplicating
  // (the @@unique([credentialId, timingPointId]) constraint backs this at
  // the DB level too).
  const existingAtPoint = await prisma.chipTime.findUnique({
    where: { credentialId_timingPointId: { credentialId: credential.id, timingPointId: timingPoint.id } },
  });
  if (existingAtPoint) {
    return recordedChipTimeResult(existingAtPoint.id);
  }

  const recordedAt = new Date(payload.recordedAt);
  const gunTimeOffsetSeconds = computeGunTimeOffsetSeconds(event.gunStartAt, recordedAt);

  // "The previous timing point" is course order (sequenceOrder), not
  // creation order — the highest sequenceOrder strictly below this point's.
  const previousPoint = await prisma.timingPoint.findFirst({
    where: { eventId: event.id, sequenceOrder: { lt: timingPoint.sequenceOrder } },
    orderBy: { sequenceOrder: "desc" },
  });
  const previousChipTime = previousPoint
    ? await prisma.chipTime.findUnique({
        where: { credentialId_timingPointId: { credentialId: credential.id, timingPointId: previousPoint.id } },
      })
    : null;
  const splitTimeSeconds = computeSplitTimeSeconds(recordedAt, previousChipTime?.recordedAt ?? null);

  const created = await prisma.chipTime.create({
    data: {
      clientId,
      eventId: event.id,
      timingPointId: timingPoint.id,
      credentialId: credential.id,
      recordedAt,
      gunTimeOffsetSeconds,
      splitTimeSeconds,
      dnfReason: payload.dnfReason ? String(payload.dnfReason) : null,
      syncedAt: new Date(),
    },
  });

  return recordedChipTimeResult(created.id);

  // Re-fetches by id with the athlete-display joins — one shared shaping
  // path for the fresh-create, replay, and already-at-this-point cases
  // above, so all three return an identically-shaped ChipTime.
  async function recordedChipTimeResult(chipTimeId: string) {
    const fresh = await prisma.chipTime.findUniqueOrThrow({
      where: { id: chipTimeId },
      include: {
        timingPoint: { select: { name: true } },
        credential: {
          include: {
            ticket: {
              include: {
                ticketType: { select: { name: true } },
                order: { select: { userId: true, user: { select: { name: true } } } },
              },
            },
          },
        },
      },
    });
    const ticket = fresh.credential.ticket;
    const athleteName = ticket
      ? ticket.currentHolderUserId
        ? (await prisma.user.findUnique({ where: { id: ticket.currentHolderUserId }, select: { name: true } }))?.name ?? ticket.order.user.name
        : ticket.order.user.name
      : "Unknown athlete";
    return {
      ok: true as const,
      chipTime: shapeChipTime(fresh, {
        athleteName,
        bib: (fresh.credential.nfcUid ?? fresh.credential.id).slice(-4).toUpperCase(),
        ticketTypeName: ticket?.ticketType.name ?? "",
        timingPointName: fresh.timingPoint.name,
      }),
    };
  }
}

// ---------- Session 19: conference sessions, attendance, exhibitor leads ----------

function shapeSessionAttendance(
  a: any,
  extra: { attendeeName: string; ticketTypeName: string; eventSessionName: string }
) {
  return {
    id: a.id,
    clientId: a.clientId,
    eventId: a.eventId,
    eventSessionId: a.eventSessionId,
    eventSessionName: extra.eventSessionName,
    credentialId: a.credentialId,
    attendeeName: extra.attendeeName,
    ticketTypeName: extra.ticketTypeName,
    recordedAt: a.recordedAt.toISOString(),
    syncedAt: a.syncedAt ? a.syncedAt.toISOString() : null,
  };
}

// A session-scanner tap and a timing-mat tap resolve an attendee's
// credential the exact same way — nfcUid or ticketCode, landing on their
// ACTIVE ticket-linked Credential — so this reuses resolveCredentialForTiming
// as-is rather than duplicating it under a second name.
export async function handleRecordSessionAttendance(organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.sessionAttendance.findUnique({ where: { clientId } });
  if (existing) {
    return recordedSessionAttendanceResult(existing.id);
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const eventSession =
    (await prisma.conferenceSession.findUnique({ where: { id: String(payload.eventSessionId) } })) ??
    (payload.eventSessionClientId
      ? await prisma.conferenceSession.findUnique({ where: { clientId: String(payload.eventSessionClientId) } })
      : null);
  if (!eventSession || eventSession.eventId !== event.id) {
    return { ok: false, retry: true, reason: "SESSION_NOT_SYNCED_YET" };
  }

  const credential = await resolveCredentialForTiming(organizationId, payload);
  if (!credential) {
    return { ok: false, reason: "CREDENTIAL_NOT_FOUND" };
  }

  // One tap per attendee per session — a re-scan of the same wristband at
  // the same room door returns the existing row rather than erroring or
  // duplicating (the @@unique([credentialId, eventSessionId]) constraint
  // backs this at the DB level too), same discipline as handleRecordChipTime.
  const existingAtSession = await prisma.sessionAttendance.findUnique({
    where: { credentialId_eventSessionId: { credentialId: credential.id, eventSessionId: eventSession.id } },
  });
  if (existingAtSession) {
    return recordedSessionAttendanceResult(existingAtSession.id);
  }

  const created = await prisma.sessionAttendance.create({
    data: {
      clientId,
      eventId: event.id,
      eventSessionId: eventSession.id,
      credentialId: credential.id,
      recordedAt: new Date(payload.recordedAt),
      syncedAt: new Date(),
    },
  });

  return recordedSessionAttendanceResult(created.id);

  // Shared shaping path for the fresh-create, replay, and already-at-this-
  // session cases above — same reasoning handleRecordChipTime's own
  // recordedChipTimeResult uses.
  async function recordedSessionAttendanceResult(attendanceId: string) {
    const fresh = await prisma.sessionAttendance.findUniqueOrThrow({
      where: { id: attendanceId },
      include: {
        eventSession: { select: { name: true } },
        credential: {
          include: {
            ticket: {
              include: {
                ticketType: { select: { name: true } },
                order: { select: { userId: true, user: { select: { name: true } } } },
              },
            },
          },
        },
      },
    });
    const ticket = fresh.credential.ticket;
    const attendeeName = ticket
      ? ticket.currentHolderUserId
        ? (await prisma.user.findUnique({ where: { id: ticket.currentHolderUserId }, select: { name: true } }))?.name ?? ticket.order.user.name
        : ticket.order.user.name
      : "Unknown attendee";
    return {
      ok: true as const,
      attendance: shapeSessionAttendance(fresh, {
        attendeeName,
        ticketTypeName: ticket?.ticketType.name ?? "",
        eventSessionName: fresh.eventSession.name,
      }),
    };
  }
}

function shapeExhibitorLead(l: any, extra: { attendeeName: string }) {
  return {
    id: l.id,
    clientId: l.clientId,
    eventId: l.eventId,
    vendorId: l.vendorId,
    credentialId: l.credentialId,
    attendeeName: extra.attendeeName,
    notes: l.notes,
    capturedAt: l.capturedAt.toISOString(),
  };
}

export async function handleCaptureExhibitorLead(organizationId: string, payload: any) {
  const clientId = String(payload.clientId);

  const existing = await prisma.exhibitorLead.findUnique({ where: { clientId } });
  if (existing) {
    return capturedExhibitorLeadResult(existing.id);
  }

  const event = await resolveEventId(String(payload.eventId), payload.eventClientId);
  if (!event) {
    return { ok: false, retry: true, reason: "EVENT_NOT_SYNCED_YET" };
  }
  if (event.organizationId !== organizationId) {
    return { ok: false, reason: "FORBIDDEN" };
  }

  const vendor =
    (await prisma.vendor.findUnique({ where: { id: String(payload.vendorId) } })) ??
    (payload.vendorClientId
      ? await prisma.vendor.findUnique({ where: { clientId: String(payload.vendorClientId) } })
      : null);
  if (!vendor || vendor.eventId !== event.id) {
    return { ok: false, retry: true, reason: "VENDOR_NOT_SYNCED_YET" };
  }

  const credential = await resolveCredentialForTiming(organizationId, payload);
  if (!credential) {
    return { ok: false, reason: "CREDENTIAL_NOT_FOUND" };
  }

  const created = await prisma.exhibitorLead.create({
    data: {
      clientId,
      eventId: event.id,
      vendorId: vendor.id,
      credentialId: credential.id,
      notes: payload.notes ? String(payload.notes).trim() || null : null,
    },
  });

  return capturedExhibitorLeadResult(created.id);

  async function capturedExhibitorLeadResult(leadId: string) {
    const fresh = await prisma.exhibitorLead.findUniqueOrThrow({
      where: { id: leadId },
      include: {
        credential: {
          include: { ticket: { include: { order: { select: { user: { select: { name: true } } } } } } },
        },
      },
    });
    const attendeeName = fresh.credential.ticket?.order.user.name ?? "Unknown attendee";
    return { ok: true as const, lead: shapeExhibitorLead(fresh, { attendeeName }) };
  }
}
