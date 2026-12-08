import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/format";
import { normalizeTanzaniaPhone } from "@/lib/sms";
import {
  createTestEvent,
  createTestUser,
  createTestOrganization,
  addMembership,
  createTestRegistrationQuestion,
  createTestDiscountCode,
  createTestSponsor,
  createTestWallet,
  createTestSponsorCampaign,
  createPaidOrder,
} from "@/lib/test-fixtures";
import {
  handleSellTickets,
  handleCheckOrderPaymentStatus,
  handleCancelPendingOrder,
  handleMarkOrderPaid,
  handleCheckIn,
  handleRefundOrder,
  handleApplyVendor,
  handleAddVendor,
  handleAddSponsor,
  handleApproveVendor,
  handleRejectVendor,
  handleCheckInVendor,
  handleEditEvent,
  handleSponsorTap,
  handleAddSponsorCampaign,
  handleDeactivateSponsorCampaign,
  handleProvisionCredential,
  handleReplaceCredential,
  handleChargeWallet,
  handleSplitPayment,
  payloadSchemas,
  shapeEvent,
} from "@/lib/sync-handlers";
import { isOpAllowedForRole } from "@/lib/access-control";
import { summarizeWalletActivity, spendByVendor } from "@/lib/analytics";
import { POST as registerPOST } from "@/app/api/register/route";
import { deriveTicketSecret, currentRotatingProof } from "@/lib/ticket-rotation";

// No real Airpay credentials exist in the test environment, so
// getActivePaymentProvider() always resolves to simulatedProvider (instant
// PAID) — mocking it here exercises the PENDING/FAILED branches
// handleSellTickets has to handle for a real provider. verifyAirpayOrder is
// imported directly from @/lib/payments/airpay (not through
// getActivePaymentProvider()), so it needs its own separate mock — mocking
// only "@/lib/payments" leaves it throwing on the missing test credentials.
// vi.hoisted, not two separate `const mock* = vi.fn()` statements — Vitest
// hoists every vi.mock() factory above all imports, and with two of them in
// one file the plain "declare a mock*-prefixed const right before its
// vi.mock call" trick doesn't reliably hoist the second declaration ahead
// of its factory (ReferenceError: Cannot access before initialization).
// vi.hoisted() sidesteps that by hoisting the declarations explicitly.
const { mockInitiateCharge, mockVerifyAirpayOrder } = vi.hoisted(() => ({
  mockInitiateCharge: vi.fn(),
  mockVerifyAirpayOrder: vi.fn(),
}));
vi.mock("@/lib/payments", () => ({
  getActivePaymentProvider: () => ({
    name: "MOCK",
    isConfigured: () => true,
    initiateCharge: mockInitiateCharge,
  }),
}));
vi.mock("@/lib/payments/airpay", () => ({
  verifyAirpayOrder: mockVerifyAirpayOrder,
}));

beforeEach(() => {
  mockInitiateCharge.mockReset();
  mockInitiateCharge.mockResolvedValue({ status: "PAID", reference: "MOCK-REF" });
  mockVerifyAirpayOrder.mockReset();
});

// Neon connection-pool drain — this is the largest test file in the suite
// and several tests chain multiple heavy sequential Prisma transactions
// (e.g. two handleSellTickets calls, or handleSellTickets followed by
// handleProvisionCredential). Under vitest's parallel workers this file has
// been observed contributing to pool exhaustion that surfaces as timeouts
// elsewhere in the suite. A short pause between tests gives Neon's pooler
// room to release connections before the next test's setup starts.
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 500));
});

// Every "organizer" in these tests needs a real Organization + OWNER
// membership behind them now that Event/Vendor ownership checks compare
// organizationId, not a User id directly. Optional phone — same opt-in
// pattern as crowd-density.test.ts's own newOrganizer helper — since most
// existing callers don't need one and createTestUser itself has no phone
// field to set it through.
async function newOrganizer(phone?: string) {
  const user = await createTestUser();
  if (phone) await prisma.user.update({ where: { id: user.id }, data: { phone } });
  const organization = await createTestOrganization();
  await addMembership(organization.id, user.id, "OWNER");
  return { user, organizationId: organization.id };
}

describe("handleSellTickets", () => {
  it("creates a PAID order and increments quantitySold", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 200000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 2, codes: ["AAAAA-11111", "BBBBB-22222"] }],
    });

    expect(result.ok).toBe(true);
    expect(result.oversold).toBe(false);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");
    expect(result.order.totalCents).toBe(400000);
    expect(result.order.tickets.map((t: any) => t.code).sort()).toEqual(["AAAAA-11111", "BBBBB-22222"]);

    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(2);
  });

  it("uses the exact client-provided ticket codes rather than generating new ones", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-codes",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["MYCODE-99999"] }],
    });

    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.tickets[0].code).toBe("MYCODE-99999");
    const stored = await prisma.ticket.findUnique({ where: { code: "MYCODE-99999" } });
    expect(stored).not.toBeNull();
  });

  it("flags the order NEEDS_REVIEW when it oversells a ticket type", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 1, quantitySold: 1 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-oversell",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["OVER-00001"] }],
    });

    expect(result.ok).toBe(true);
    expect(result.oversold).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("NEEDS_REVIEW");
  });

  it("is idempotent — replaying the same clientId doesn't double-sell inventory", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const payload = {
      clientId: "client-replay",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["REPLAY-0001"] }],
    };

    const first = await handleSellTickets(buyer.id, payload);
    const second = await handleSellTickets(buyer.id, payload);

    if (!first.order) throw new Error(`unexpected failure: ${JSON.stringify(first)}`);
    if (!second.order) throw new Error(`unexpected failure: ${JSON.stringify(second)}`);
    expect(first.order.id).toBe(second.order.id);
    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(1); // not 2
  });

  it("returns retry:true when the event hasn't synced yet", async () => {
    const buyer = await createTestUser();
    const result = await handleSellTickets(buyer.id, {
      clientId: "client-no-event",
      eventId: "does-not-exist",
      items: [{ ticketTypeId: "also-fake", quantity: 1 }],
    });
    expect(result.ok).toBe(false);
    expect(result.retry).toBe(true);
  });

  it("persists registration answers and returns them on the order", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];
    const question = await createTestRegistrationQuestion(event.id, { label: "Dietary requirements?" });

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-answers",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["ANS-00001"] }],
      answers: [{ questionId: question.id, value: "Vegetarian" }],
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.answers).toEqual([
      { questionId: question.id, questionLabel: "Dietary requirements?", value: "Vegetarian" },
    ]);
    const stored = await prisma.registrationAnswer.findMany({ where: { orderId: result.order.id } });
    expect(stored).toHaveLength(1);
  });

  it("silently drops an answer referencing a different event's question", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId);
    const otherEvent = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];
    const foreignQuestion = await createTestRegistrationQuestion(otherEvent.id);

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-foreign-answer",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["ANS-00002"] }],
      answers: [{ questionId: foreignQuestion.id, value: "Should be dropped" }],
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.answers).toEqual([]);
  });

  it("rejects the sale when the event requires a waiver that wasn't accepted", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, undefined, "TZS", {}, "I agree to the terms.");
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-no-waiver",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["WAIV-00001"] }],
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("WAIVER_REQUIRED");
    const order = await prisma.order.findUnique({ where: { clientId: "client-no-waiver" } });
    expect(order).toBeNull();
    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(0);
  });

  it("accepts the sale and snapshots the waiver text once accepted", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, undefined, "TZS", {}, "I agree to the terms.");
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-waiver-ok",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["WAIV-00002"] }],
      waiverAccepted: true,
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.waiverText).toBe("I agree to the terms.");
    expect(result.order.waiverAcceptedAt).not.toBeNull();
  });
});

describe("handleSellTickets — exhibitor space booking (Session 41)", () => {
  // Builds a space + its companion staff-pass type exactly the way
  // createTestEvent's own exhibitor fixture wiring does, with an explicit
  // exhibitorZone for the shapeEvent test below.
  async function spaceEvent(staffPassesPerSpace: number, quantityTotal = 5) {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(
      organizationId,
      [{ priceCents: 500000, quantityTotal, kind: "EXHIBITOR_SPACE", exhibitorZone: "Food & Culinary Village", staffPassesPerSpace }],
      "TZS",
      {},
      null,
      { exhibitorBookingEnabled: true }
    );
    const space = event.ticketTypes[0];
    const companion = await prisma.ticketType.findUniqueOrThrow({ where: { parentSpaceTicketTypeId: space.id } });
    return { organizationId, buyer, event, space, companion };
  }

  it("auto-issues bundled staff-pass tickets and increments both ticket types' quantitySold", async () => {
    const { buyer, event, space, companion } = await spaceEvent(4);

    const result = await handleSellTickets(buyer.id, {
      clientId: "exhibitor-fanout",
      eventId: event.id,
      items: [{ ticketTypeId: space.id, quantity: 2, codes: ["SPACE-0001", "SPACE-0002"] }],
    });

    expect(result.ok).toBe(true);
    expect(result.oversold).toBe(false);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");

    const spaceTickets = result.order.tickets.filter((t: any) => t.ticketTypeId === space.id);
    const passTickets = result.order.tickets.filter((t: any) => t.ticketTypeId === companion.id);
    expect(spaceTickets).toHaveLength(2);
    expect(passTickets).toHaveLength(8); // 4 passes * 2 spaces

    const updatedSpace = await prisma.ticketType.findUniqueOrThrow({ where: { id: space.id } });
    const updatedCompanion = await prisma.ticketType.findUniqueOrThrow({ where: { id: companion.id } });
    expect(updatedSpace.quantitySold).toBe(2);
    expect(updatedCompanion.quantitySold).toBe(8);
  });

  it("flags NEEDS_REVIEW when the bundled staff passes would oversell the companion type", async () => {
    // Companion quantityTotal is quantityTotal(5) * staffPassesPerSpace(1) = 5
    // — buying 6 spaces oversells the companion even though the space type
    // itself (quantityTotal 5) is also oversold by this same purchase.
    const { buyer, event, space } = await spaceEvent(1, 5);

    const result = await handleSellTickets(buyer.id, {
      clientId: "exhibitor-oversell",
      eventId: event.id,
      items: [{ ticketTypeId: space.id, quantity: 6 }],
    });

    expect(result.ok).toBe(true);
    expect(result.oversold).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("NEEDS_REVIEW");
  });

  it("rejects a cart mixing an exhibitor space with a general ticket type", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [
      { priceCents: 500000, quantityTotal: 5, kind: "EXHIBITOR_SPACE", staffPassesPerSpace: 0 },
      { priceCents: 100000, quantityTotal: 10, kind: "GENERAL" },
    ]);
    const [space, general] = event.ticketTypes;

    const result = await handleSellTickets(buyer.id, {
      clientId: "exhibitor-mixed-cart",
      eventId: event.id,
      items: [
        { ticketTypeId: space.id, quantity: 1 },
        { ticketTypeId: general.id, quantity: 1 },
      ],
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("MIXED_CART_NOT_SUPPORTED");
    const order = await prisma.order.findUnique({ where: { clientId: "exhibitor-mixed-cart" } });
    expect(order).toBeNull();
  });

  it("rejects a booking made after the exhibitor booking cutoff has passed", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(
      organizationId,
      [{ priceCents: 500000, quantityTotal: 5, kind: "EXHIBITOR_SPACE" }],
      "TZS",
      {},
      null,
      { exhibitorBookingEnabled: true, exhibitorBookingCutoffHours: 9999 } // startsAt is only ~24h out in the fixture
    );
    const space = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "exhibitor-cutoff",
      eventId: event.id,
      items: [{ ticketTypeId: space.id, quantity: 1 }],
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("EXHIBITOR_BOOKING_CLOSED");
    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: space.id } });
    expect(updatedTt.quantitySold).toBe(0);
  });

  it("never exposes the staff-pass companion ticket type on the public shaped event", async () => {
    const { event, companion } = await spaceEvent(2);

    const fresh = await prisma.event.findUniqueOrThrow({
      where: { id: event.id },
      include: { ticketTypes: { include: { pricingTiers: true } } },
    });
    const shaped = shapeEvent(fresh, "Test Organizer");

    expect(shaped.ticketTypes.some((tt: any) => tt.id === companion.id)).toBe(false);
    expect(shaped.exhibitorBookingEnabled).toBe(true);
  });
});

describe("handleSellTickets — group checkout (Session 13)", () => {
  it("creates a TicketGroup and a shared wallet, naming and linking every ticket to a member", async () => {
    const { organizationId } = await newOrganizer();
    const lead = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 50000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(lead.id, {
      clientId: "group-order-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 3, codes: ["G1-1", "G1-2", "G1-3"] }],
      group: { name: "The Okonkwo Family", memberNames: ["Asha", "Juma", "Fatuma"] },
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    if (!result.sharedWallet) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.sharedWallet).toBeTruthy();
    expect(result.sharedWallet.ownerUserId).toBe(lead.id);
    expect(result.sharedWallet.isGroupWallet).toBe(true);
    expect(result.order.tickets.map((t: any) => t.groupMemberName).sort()).toEqual(["Asha", "Fatuma", "Juma"]);
    const groupIds = new Set(result.order.tickets.map((t: any) => t.ticketGroupId));
    expect(groupIds.size).toBe(1);

    const group = await prisma.ticketGroup.findUniqueOrThrow({ where: { sharedWalletId: result.sharedWallet.id } });
    expect(group.name).toBe("The Okonkwo Family");
    expect(group.leadUserId).toBe(lead.id);
  });

  // Neon latency headroom — two sequential handleSellTickets transactions
  // has been observed timing out at the default 60s under sustained load;
  // 120s gives it room without masking a genuine hang (see
  // vitest.global-setup.ts's own warm-up-query comment, which explains why
  // Neon's compute can add several seconds of cold-start latency to the
  // first real query against it).
  it("reuses the existing group/shared wallet when the lead buys a second batch for the same event", { timeout: 120000 }, async () => {
    const { organizationId } = await newOrganizer();
    const lead = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 50000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const first = await handleSellTickets(lead.id, {
      clientId: "group-order-2a",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["G2-1"] }],
      group: { name: "Team Alpha", memberNames: ["Amina"] },
    });
    const second = await handleSellTickets(lead.id, {
      clientId: "group-order-2b",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["G2-2"] }],
      group: { name: "Team Alpha", memberNames: ["Baraka"] },
    });

    if (!first.sharedWallet) throw new Error(`unexpected failure: ${JSON.stringify(first)}`);
    if (!second.sharedWallet) throw new Error(`unexpected failure: ${JSON.stringify(second)}`);
    expect(second.sharedWallet.id).toBe(first.sharedWallet.id);
    const groupCount = await prisma.ticketGroup.count({ where: { sharedWalletId: first.sharedWallet.id } });
    expect(groupCount).toBe(1);
    const group = await prisma.ticketGroup.findUniqueOrThrow({ where: { sharedWalletId: first.sharedWallet.id } });
    const totalMembers = await prisma.ticket.count({ where: { ticketGroupId: group.id } });
    expect(totalMembers).toBe(2);
  });
});

describe("handleSellTickets — discount codes", () => {
  it("applies a PERCENT_OFF code to the matching ticket type's line only", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];
    const code = await createTestDiscountCode(event.id, tt.id, { code: "TENOFF", type: "PERCENT_OFF", percentOff: 10 });

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-discount-percent",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 2, codes: ["DP-1", "DP-2"] }],
      discountCode: "tenoff", // lowercase — server normalizes to uppercase
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    // 2 * 100000 = 200000 list price, 10% off = 20000 discount
    expect(result.order.discountCents).toBe(20000);
    expect(result.order.totalCents).toBe(180000);
    expect(result.order.discountCode).toBe("TENOFF");
    expect(result.order.discountTicketTypeName).toBe(tt.name);
    expect(result.order.discountRejectReason).toBeNull();

    const updatedCode = await prisma.discountCode.findUniqueOrThrow({ where: { id: code.id } });
    expect(updatedCode.redemptionCount).toBe(1);
  });

  it("applies a FIXED_AMOUNT_OFF code, clamped so totalCents never goes negative", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 5000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];
    await createTestDiscountCode(event.id, tt.id, { code: "BIGOFF", type: "FIXED_AMOUNT_OFF", amountOffCents: 999999 });

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-discount-fixed",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["DF-1"] }],
      discountCode: "BIGOFF",
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.discountCents).toBe(5000); // clamped to the line total
    expect(result.order.totalCents).toBe(0);
  });

  it("soft-fails when the code targets a ticket type not present in the order — sale still completes at full price", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [
      { priceCents: 100000, quantityTotal: 10 },
      { priceCents: 200000, quantityTotal: 10 },
    ]);
    const [general, vip] = event.ticketTypes;
    await createTestDiscountCode(event.id, vip.id, { code: "VIPONLY" });

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-discount-wrong-type",
      eventId: event.id,
      items: [{ ticketTypeId: general.id, quantity: 1, codes: ["DW-1"] }],
      discountCode: "VIPONLY",
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.discountCents).toBe(0);
    expect(result.order.totalCents).toBe(100000);
    expect(result.order.discountRejectReason).toBe("DISCOUNT_NOT_APPLICABLE");
  });

  it("soft-fails an unknown code", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-discount-unknown",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["DU-1"] }],
      discountCode: "NOPE",
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.totalCents).toBe(100000);
    expect(result.order.discountRejectReason).toBe("DISCOUNT_NOT_FOUND");
  });

  it("soft-fails an inactive code", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];
    await createTestDiscountCode(event.id, tt.id, { code: "OFFCODE", active: false });

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-discount-inactive",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["DI-1"] }],
      discountCode: "OFFCODE",
    });

    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.discountRejectReason).toBe("DISCOUNT_INACTIVE");
    expect(result.order.totalCents).toBe(100000);
  });

  it("soft-fails an expired code", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];
    await createTestDiscountCode(event.id, tt.id, { code: "EXPIRED", expiresAt: new Date(Date.now() - 1000) });

    const result = await handleSellTickets(buyer.id, {
      clientId: "client-discount-expired",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["DE-1"] }],
      discountCode: "EXPIRED",
    });

    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.discountRejectReason).toBe("DISCOUNT_EXPIRED");
    expect(result.order.totalCents).toBe(100000);
  });

  // Skipped in CI/against the shared Neon test database: two concurrent
  // handleSellTickets calls each open their own $transaction, and against a
  // remote, latency-variable, connection-pooled Postgres endpoint the two
  // transactions don't reliably interleave the way the race assertion below
  // needs — this has been observed failing with "Transaction already
  // closed" even in full isolation, immediately after a fresh schema push,
  // with no other load on the database. (This is a separate issue from the
  // Neon cold-start latency that vitest.global-setup.ts's warm-up query
  // mitigates — that comment doesn't cover transaction interleaving, only
  // the first-query delay.)
  // The CAS logic itself (DiscountCode.redemptionCount guarded by an
  // updateMany WHERE clause) is real production code, not test-only — run
  // this test manually against a local Postgres instance (low, consistent
  // latency) before merging any change to the discount-code redemption
  // path, to get a trustworthy signal on the actual race condition.
  it.skip("soft-fails once maxRedemptions is reached, and a concurrent race lets exactly one buyer win the last slot", async () => {
    const { organizationId } = await newOrganizer();
    const buyerA = await createTestUser();
    const buyerB = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];
    await createTestDiscountCode(event.id, tt.id, { code: "LIMITED", maxRedemptions: 1 });

    const [resultA, resultB] = await Promise.all([
      handleSellTickets(buyerA.id, {
        clientId: "client-discount-race-a",
        eventId: event.id,
        items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["DR-A"] }],
        discountCode: "LIMITED",
      }),
      handleSellTickets(buyerB.id, {
        clientId: "client-discount-race-b",
        eventId: event.id,
        items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["DR-B"] }],
        discountCode: "LIMITED",
      }),
    ]);

    const outcomes = [resultA, resultB].map((r) => {
      if (!r.order) throw new Error(`unexpected failure: ${JSON.stringify(r)}`);
      return {
        discounted: r.order.discountCents > 0,
        reason: r.order.discountRejectReason,
      };
    });
    expect(outcomes.filter((o) => o.discounted)).toHaveLength(1);
    expect(outcomes.filter((o) => o.reason === "DISCOUNT_MAX_REDEEMED")).toHaveLength(1);

    // A third attempt after both above always sees it exhausted.
    const third = await handleSellTickets(buyerA.id, {
      clientId: "client-discount-race-c",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["DR-C"] }],
      discountCode: "LIMITED",
    });
    if (!third.order) throw new Error(`unexpected failure: ${JSON.stringify(third)}`);
    expect(third.order.discountRejectReason).toBe("DISCOUNT_MAX_REDEEMED");
  });
});

describe("handleSellTickets — Airpay payment", () => {
  it("holds the order PENDING when the charge is PENDING, defers the confirmation email, still reserves inventory", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: "AP-PENDING-1" });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "airpay-pending",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["AP-PEND-0001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
      mobileNetwork: "MPESA",
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PENDING");
    expect(result.order.paymentMethod).toBe("AIRPAY_ONLINE");
    expect(result.order.providerReference).toBe("AP-PENDING-1");

    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(1);
    expect(await prisma.notificationLog.count({ where: { type: "ORDER_CONFIRMATION", recipient: buyer.email } })).toBe(0);
  });

  it("marks the order PAID immediately when the charge resolves PAID synchronously", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PAID", reference: "AP-PAID-1" });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "airpay-paid",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["AP-PAID-0001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });

    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");
    expect(await prisma.notificationLog.count({ where: { type: "ORDER_CONFIRMATION", recipient: buyer.email } })).toBe(1);
  });

  // User.phone is now unique (it also doubles as the phone-OTP sign-in key
  // — see auth.ts/phone-otp.ts). This opportunistic capture has no
  // uniqueness check of its own; the charge itself must never fail just
  // because the typed mobile-money number already belongs to someone else.
  it("completes the charge even when the checkout phone number already belongs to a different account", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PAID", reference: "AP-PHONE-COLLISION-1" });
    const { organizationId } = await newOrganizer();
    // A number unlikely to collide with the many other tests in this file
    // that hardcode "0712345678" as their AIRPAY_ONLINE phoneNumber — those
    // are fine (the P2002 guard under test here protects them too), but
    // reusing it HERE as the pre-claimed collision phone would make this
    // test itself racy against test order/history in the shared test DB.
    const collisionPhone = `07${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    const otherBuyer = await createTestUser();
    await prisma.user.update({
      where: { id: otherBuyer.id },
      data: { phone: normalizeTanzaniaPhone(collisionPhone) },
    });

    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "airpay-phone-collision",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["AP-COLLIDE-0001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: collisionPhone,
    });

    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");
    const freshBuyer = await prisma.user.findUnique({ where: { id: buyer.id } });
    expect(freshBuyer?.phone).toBeNull(); // write was skipped, not failed over
  });

  it("creates a PAYMENT_FAILED order with no tickets/items when the charge is declined outright", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "FAILED", reference: "AP-DECLINE-1", message: "Invalid phone number" });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "airpay-failed",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["AP-FAIL-0001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAYMENT_FAILED");
    expect(result.order.providerMessage).toBe("Invalid phone number");
    expect(result.order.tickets).toEqual([]);
    expect(result.order.items).toEqual([]);

    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(0);
    expect(await prisma.ticket.findUnique({ where: { code: "AP-FAIL-0001" } })).toBeNull();
    expect(await prisma.notificationLog.count({ where: { type: "ORDER_PAYMENT_FAILED", recipient: buyer.email } })).toBe(1);
  });

  it("rejects AIRPAY_ONLINE without a phoneNumber at the schema level", () => {
    const parsed = payloadSchemas.SELL_TICKETS.safeParse({
      clientId: "no-phone",
      eventId: "evt-1",
      items: [{ ticketTypeId: "tt-1", quantity: 1 }],
      paymentMethod: "AIRPAY_ONLINE",
    });
    expect(parsed.success).toBe(false);
  });

  it("oversold wins as NEEDS_REVIEW even when the charge is PENDING", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: "AP-OVERSOLD-1" });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 1, quantitySold: 1 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "airpay-oversold",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["AP-OVER-0001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });

    expect(result.oversold).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("NEEDS_REVIEW");
  });

  it("a retry after PAYMENT_FAILED creates a fresh PENDING order without conflicting with the failed attempt's (non-)reservation", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    // First attempt: declined outright — per the existing "creates a
    // PAYMENT_FAILED order with no tickets/items" behavior, this reserves
    // nothing at all.
    mockInitiateCharge.mockResolvedValue({ status: "FAILED", reference: "AP-RETRY-DECLINE", message: "Insufficient funds" });
    const failed = await handleSellTickets(buyer.id, {
      clientId: "airpay-retry-attempt-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["AP-RETRY-0001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!failed.order) throw new Error(`unexpected failure: ${JSON.stringify(failed)}`);
    expect(failed.order.status).toBe("PAYMENT_FAILED");

    // Retry — a genuinely new clientId (a new "Pay" tap), same ticket type.
    // Must not be blocked or conflated with the failed attempt, and must
    // reserve inventory exactly once (not doubled from the first attempt,
    // which reserved nothing to begin with).
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: "AP-RETRY-PENDING" });
    const retried = await handleSellTickets(buyer.id, {
      clientId: "airpay-retry-attempt-2",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["AP-RETRY-0002"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });

    if (!retried.order) throw new Error(`unexpected failure: ${JSON.stringify(retried)}`);
    expect(retried.order.status).toBe("PENDING");
    expect(retried.order.id).not.toBe(failed.order.id);
    expect(retried.order.providerReference).toBe("AP-RETRY-PENDING");

    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(1); // only the retry reserved a seat

    expect(await prisma.ticket.findUnique({ where: { code: "AP-RETRY-0001" } })).toBeNull(); // failed attempt issued nothing
    expect(await prisma.ticket.findUnique({ where: { code: "AP-RETRY-0002" } })).not.toBeNull();
  });

  // Order.buyerPhone — persisted per-order (unlike User.phone, which a later
  // order could overwrite) so src/lib/purchase-velocity.ts can look across
  // orders. See Order.buyerPhone's schema comment.
  it("persists the checkout phone number on the order itself", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PAID", reference: "AP-BUYERPHONE-1" });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "buyerphone-paid",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["BP-PAID-0001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });

    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    const saved = await prisma.order.findUniqueOrThrow({ where: { id: result.order.id } });
    expect(saved.buyerPhone).toBe(normalizeTanzaniaPhone("0712345678"));
  });

  it("persists the checkout phone number even on a FAILED charge's order", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "FAILED", reference: "", message: "Declined" });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "buyerphone-failed",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["BP-FAIL-0001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0798765432",
    });

    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAYMENT_FAILED");
    const saved = await prisma.order.findUniqueOrThrow({ where: { id: result.order.id } });
    expect(saved.buyerPhone).toBe(normalizeTanzaniaPhone("0798765432"));
  });

  it("leaves buyerPhone null for an order with no checkout phone (no paymentMethod)", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 0, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "buyerphone-none",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["BP-NONE-0001"] }],
    });

    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    const saved = await prisma.order.findUniqueOrThrow({ where: { id: result.order.id } });
    expect(saved.buyerPhone).toBeNull();
  });
});

// Free ticket checkout (price = TZS 0) — the client omits paymentMethod
// entirely for a free cart (see EventDetailClient.tsx's isFreeOrder), which
// hits the same "no charge attempt" path this suite already covers for a
// legacy/unspecified paymentMethod. These tests instead pin down the
// behaviour explicitly for the free-ticket case, including the defensive
// AIRPAY_ONLINE-with-nothing-to-charge guard in handleSellTickets itself.
describe("handleSellTickets — free tickets", () => {
  it("creates a PAID order instantly for a free ticket type, without ever calling the payment provider", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 0, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "free-ticket-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 2, codes: ["FREE-00001", "FREE-00002"] }],
      // No paymentMethod/phoneNumber/mobileNetwork — exactly what the
      // client sends for a free order.
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");
    expect(result.order.totalCents).toBe(0);
    expect(result.order.paymentMethod).toBeNull();
    expect(mockInitiateCharge).not.toHaveBeenCalled();

    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(2);
    expect(await prisma.notificationLog.count({ where: { type: "ORDER_CONFIRMATION", recipient: buyer.email } })).toBe(1);
  });

  it("still goes through the real payment flow for a paid ticket (unaffected by the free-order path)", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: "AP-STILL-PAID-1" });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 150000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "paid-ticket-still-pays",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["PAID-00001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
      mobileNetwork: "MPESA",
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PENDING");
    expect(result.order.paymentMethod).toBe("AIRPAY_ONLINE");
    expect(result.order.providerReference).toBe("AP-STILL-PAID-1");
    expect(mockInitiateCharge).toHaveBeenCalledTimes(1);
    expect(mockInitiateCharge).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 150000, phoneNumber: "0712345678", mobileNetwork: "MPESA" })
    );
  });

  it("defensively skips AirPay even if a stale client sends AIRPAY_ONLINE for an all-free cart", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 0, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "free-ticket-stale-client",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["FREE-STALE-0001"] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");
    expect(mockInitiateCharge).not.toHaveBeenCalled();
  });

  // Bug report: free ticket orders completed on screen but the buyer never
  // got a confirmation email. The "sends a PAID order instantly" test above
  // already pins notificationLog.count === 1 for that case; these two cover
  // the other two things the report asked to confirm — an offline/cash
  // ticket (paymentMethod OFFLINE_DEFERRED, no AirPay involved at all) gets
  // the same confirmation, and the recipient resolves to the real email a
  // buyer registered with through the new attendee/organiser signup split.
  it("also sends the order confirmation for an offline/cash (OFFLINE_DEFERRED) ticket", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 0, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "cash-ticket-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["CASH-00001"] }],
      paymentMethod: "OFFLINE_DEFERRED",
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");
    expect(result.order.paymentMethod).toBe("OFFLINE_DEFERRED");
    expect(mockInitiateCharge).not.toHaveBeenCalled();
    expect(await prisma.notificationLog.count({ where: { type: "ORDER_CONFIRMATION", recipient: buyer.email } })).toBe(1);
  });

  it("resolves the confirmation recipient to the exact email a buyer registered with via the attendee signup flow", async () => {
    const { organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId, [{ priceCents: 0, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const email = `attendee-free-ticket-${Date.now()}@example.com`;
    const registerRes = await registerPOST(
      new Request("http://localhost/api/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": `10.0.2.${Date.now() % 250}` },
        body: JSON.stringify({ name: "Asha Buyer", email, password: "password123", accountType: "ATTENDEE" }),
      })
    );
    expect(registerRes.status).toBe(201);
    const { user: registeredUser } = await registerRes.json();

    const result = await handleSellTickets(registeredUser.id, {
      clientId: "free-ticket-attendee-signup",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["FREE-ATTENDEE-0001"] }],
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");
    const log = await prisma.notificationLog.findFirst({
      where: { type: "ORDER_CONFIRMATION", recipient: email },
    });
    expect(log).not.toBeNull();
  });
});

describe("handleSellTickets — ticket type sold out WhatsApp", () => {
  it("sends the organiser a WhatsApp when the last ticket of a type sells", async () => {
    const phone = "0712300001";
    const { organizationId } = await newOrganizer(phone);
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 1 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "sold-out-last-ticket",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["SOLDOUT-00001"] }],
    });

    expect(result.ok).toBe(true);
    const logs = await prisma.notificationLog.findMany({ where: { type: "TICKET_TYPE_SOLD_OUT", recipient: phone } });
    expect(logs).toHaveLength(1);
    expect(logs[0].body).toContain(tt.name);
    expect(logs[0].body).toContain(event.title);
  });

  it("does not send twice for the same ticket type, even across a second genuine sell-out (idempotent)", async () => {
    const phone = "0712300002";
    const { user: organizer, organizationId } = await newOrganizer(phone);
    const buyerA = await createTestUser();
    const buyerB = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 1 }]);
    const tt = event.ticketTypes[0];

    const first = await handleSellTickets(buyerA.id, {
      clientId: "sold-out-idempotent-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["SOLDOUT-IDEM-0001"] }],
    });
    expect(first.ok).toBe(true);
    expect(await prisma.notificationLog.count({ where: { type: "TICKET_TYPE_SOLD_OUT", recipient: phone } })).toBe(1);

    // Organiser raises capacity — exactly the fix the first WhatsApp
    // suggested — and it genuinely sells out a second time. "Only send once
    // per ticket type per event" means this must still not re-fire, not
    // merely that overselling an already-exhausted type doesn't.
    await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      ticketTypes: [{ id: tt.id, name: tt.name, priceCents: tt.priceCents, quantityTotal: 2 }],
    });
    const second = await handleSellTickets(buyerB.id, {
      clientId: "sold-out-idempotent-2",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["SOLDOUT-IDEM-0002"] }],
    });
    expect(second.ok).toBe(true);
    expect(second.oversold).toBe(false);
    expect(await prisma.notificationLog.count({ where: { type: "TICKET_TYPE_SOLD_OUT", recipient: phone } })).toBe(1);
  });

  it("does not send while the ticket type still has capacity remaining", async () => {
    const phone = "0712300003";
    const { organizationId } = await newOrganizer(phone);
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 5 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "sold-out-not-yet",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 2, codes: ["NOTYET-00001", "NOTYET-00002"] }],
    });

    expect(result.ok).toBe(true);
    expect(await prisma.notificationLog.count({ where: { type: "TICKET_TYPE_SOLD_OUT", recipient: phone } })).toBe(0);
  });

  it("skips the WhatsApp silently when the org owner has no phone on file", async () => {
    const { organizationId } = await newOrganizer(); // no phone
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 1 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "sold-out-no-phone",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["NOPHONE-00001"] }],
    });

    expect(result.ok).toBe(true);
    // Scoped by this ticket type's own id (embedded in `subject`), not just
    // `type` alone — other tests in this file create their own
    // TICKET_TYPE_SOLD_OUT rows against the same shared test database.
    expect(
      await prisma.notificationLog.count({ where: { type: "TICKET_TYPE_SOLD_OUT", subject: `Ticket type sold out — ${tt.id}` } })
    ).toBe(0);
  });
});

describe("handleCheckOrderPaymentStatus", () => {
  async function pendingOrder() {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: `AP-REF-${Date.now()}-${Math.random()}` });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `check-status-${Date.now()}-${Math.random()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`CS-${Date.now()}-${Math.random()}`] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    return { buyer, event, tt, orderId: sale.order.id as string };
  }

  it("flips a PENDING order to PAID and sends the deferred confirmation", async () => {
    const { buyer, orderId } = await pendingOrder();
    mockVerifyAirpayOrder.mockResolvedValue({ status: "PAID", reference: "irrelevant" });

    const result = await handleCheckOrderPaymentStatus({ orderId });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");
    expect(result.ticketTypeUpdates).toEqual([]);
    expect(await prisma.notificationLog.count({ where: { type: "ORDER_CONFIRMATION", recipient: buyer.email } })).toBe(1);
  });

  it("flips a PENDING order to PAYMENT_FAILED and releases exactly the reserved inventory", async () => {
    const { buyer, tt, orderId } = await pendingOrder();
    mockVerifyAirpayOrder.mockResolvedValue({ status: "FAILED", reference: "irrelevant", message: "Insufficient funds" });

    const result = await handleCheckOrderPaymentStatus({ orderId });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAYMENT_FAILED");
    expect(result.order.providerMessage).toBe("Insufficient funds");
    expect(result.ticketTypeUpdates).toEqual([{ id: tt.id, quantitySold: 0 }]);
    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(0);
    expect(await prisma.notificationLog.count({ where: { type: "ORDER_PAYMENT_FAILED", recipient: buyer.email } })).toBe(1);
  });

  it("flips a PENDING exhibitor space booking to PAYMENT_FAILED and releases the bundled staff passes too", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: `AP-EXH-${Date.now()}-${Math.random()}` });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(
      organizationId,
      [{ priceCents: 500000, quantityTotal: 5, kind: "EXHIBITOR_SPACE", staffPassesPerSpace: 2 }]
    );
    const space = event.ticketTypes[0];
    const companion = await prisma.ticketType.findUniqueOrThrow({ where: { parentSpaceTicketTypeId: space.id } });
    const sale = await handleSellTickets(buyer.id, {
      clientId: `exhibitor-pending-${Date.now()}`,
      eventId: event.id,
      items: [{ ticketTypeId: space.id, quantity: 1 }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    mockVerifyAirpayOrder.mockResolvedValue({ status: "FAILED", reference: "irrelevant" });

    const result = await handleCheckOrderPaymentStatus({ orderId: sale.order.id });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAYMENT_FAILED");
    const updatedSpace = await prisma.ticketType.findUniqueOrThrow({ where: { id: space.id } });
    const updatedCompanion = await prisma.ticketType.findUniqueOrThrow({ where: { id: companion.id } });
    expect(updatedSpace.quantitySold).toBe(0);
    expect(updatedCompanion.quantitySold).toBe(0);
  });

  it("is idempotent — a second FAILED check on an already-resolved order does not double-release inventory", async () => {
    const { tt, orderId } = await pendingOrder();
    mockVerifyAirpayOrder.mockResolvedValue({ status: "FAILED", reference: "irrelevant" });

    await handleCheckOrderPaymentStatus({ orderId });
    await handleCheckOrderPaymentStatus({ orderId });

    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    // Started at 0 sold, one ticket reserved it to 1, a single release must
    // bring it back to exactly 0 — not -1 from a double release. Mirrors
    // handleRejectWithdrawal's own double-refund guard test.
    expect(updatedTt.quantitySold).toBe(0);
    expect(mockVerifyAirpayOrder).toHaveBeenCalledTimes(1);
  });

  it("does not call verifyAirpayOrder for an order that's already terminal", async () => {
    const { orderId } = await pendingOrder();
    mockVerifyAirpayOrder.mockResolvedValue({ status: "PAID", reference: "irrelevant" });
    await handleCheckOrderPaymentStatus({ orderId }); // resolves to PAID

    mockVerifyAirpayOrder.mockClear();
    const result = await handleCheckOrderPaymentStatus({ orderId });

    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");
    expect(mockVerifyAirpayOrder).not.toHaveBeenCalled();
  });

  it("does not send a delay notice for an order still PENDING under 60s", async () => {
    const { buyer, orderId } = await pendingOrder();
    // A phone unique to this test, not a shared literal: NotificationLog has
    // no orderId column, so a count scoped by `recipient` alone would also
    // match rows a different test (or an earlier suite run against this
    // same persistent test database) left behind for the same number.
    const phone = `0713${Date.now().toString().slice(-6)}`;
    await prisma.user.update({ where: { id: buyer.id }, data: { phone } });
    mockVerifyAirpayOrder.mockResolvedValue({ status: "PENDING", reference: "irrelevant" });

    await handleCheckOrderPaymentStatus({ orderId });

    expect(await prisma.notificationLog.count({ where: { type: "PAYMENT_DELAYED", recipient: phone } })).toBe(0);
  });

  it("sends a one-time WhatsApp delay notice once a PENDING order has been waiting over 60s", async () => {
    const { buyer, orderId } = await pendingOrder();
    const phone = `0714${Date.now().toString().slice(-6)}`;
    await prisma.user.update({ where: { id: buyer.id }, data: { phone } });
    await prisma.order.update({ where: { id: orderId }, data: { createdAt: new Date(Date.now() - 70_000) } });
    mockVerifyAirpayOrder.mockResolvedValue({ status: "PENDING", reference: "irrelevant" });

    const result = await handleCheckOrderPaymentStatus({ orderId });
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PENDING");
    const logs = await prisma.notificationLog.findMany({ where: { type: "PAYMENT_DELAYED", recipient: phone } });
    expect(logs).toHaveLength(1);
    expect(logs[0].body).toContain("do NOT pay again");

    // A second poll on the still-PENDING order must not resend it.
    await handleCheckOrderPaymentStatus({ orderId });
    expect(await prisma.notificationLog.count({ where: { type: "PAYMENT_DELAYED", recipient: phone } })).toBe(1);
  });
});

describe("handleCancelPendingOrder", () => {
  async function pendingOrder() {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: `AP-CANCEL-${Date.now()}-${Math.random()}` });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `cancel-${Date.now()}-${Math.random()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`CANCEL-${Date.now()}-${Math.random()}`] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    return { buyer, tt, orderId: sale.order.id as string };
  }

  it("cancels a PENDING order and releases the reserved inventory", async () => {
    const { buyer, tt, orderId } = await pendingOrder();

    const result: any = await handleCancelPendingOrder(buyer.id, { orderId });

    expect(result.ok).toBe(true);
    expect(result.order.status).toBe("CANCELLED");
    expect(result.ticketTypeUpdates).toEqual([{ id: tt.id, quantitySold: 0 }]);
    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(0);
  });

  it("refuses to cancel an order belonging to a different buyer", async () => {
    const { orderId } = await pendingOrder();
    const someoneElse = await createTestUser();

    const result: any = await handleCancelPendingOrder(someoneElse.id, { orderId });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("FORBIDDEN");
  });

  it("is idempotent — cancelling an already-cancelled order does not double-release inventory", async () => {
    const { buyer, tt, orderId } = await pendingOrder();

    await handleCancelPendingOrder(buyer.id, { orderId });
    const second: any = await handleCancelPendingOrder(buyer.id, { orderId });

    expect(second.ok).toBe(true);
    expect(second.order.status).toBe("CANCELLED");
    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(0); // not -1 from a double release
  });
});

describe("handleMarkOrderPaid", () => {
  async function pendingOrder() {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: `AP-MARKPAID-${Date.now()}-${Math.random()}` });
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `markpaid-${Date.now()}-${Math.random()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`MARKPAID-${Date.now()}-${Math.random()}`] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    return { organizer, organizationId, buyer, tt, orderId: sale.order.id as string };
  }

  it("marks a PENDING order PAID and sends the deferred confirmation, without touching inventory", async () => {
    const { organizer, organizationId, buyer, tt, orderId } = await pendingOrder();
    const before = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });

    const result: any = await handleMarkOrderPaid(organizer.id, organizationId, { orderId });

    expect(result.ok).toBe(true);
    expect(result.order.status).toBe("PAID");
    const after = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(after.quantitySold).toBe(before.quantitySold); // already reserved at checkout
    expect(await prisma.notificationLog.count({ where: { type: "ORDER_CONFIRMATION", recipient: buyer.email } })).toBe(1);
  });

  it("refuses to mark an order paid for a different organization", async () => {
    const { orderId } = await pendingOrder();
    const { user: someoneElse, organizationId: otherOrgId } = await newOrganizer();

    const result: any = await handleMarkOrderPaid(someoneElse.id, otherOrgId, { orderId });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("FORBIDDEN");
  });

  it("is idempotent — marking an already-PAID order paid again does not re-send the confirmation", async () => {
    const { organizer, organizationId, buyer, orderId } = await pendingOrder();

    await handleMarkOrderPaid(organizer.id, organizationId, { orderId });
    const second: any = await handleMarkOrderPaid(organizer.id, organizationId, { orderId });

    expect(second.ok).toBe(true);
    expect(second.order.status).toBe("PAID");
    expect(await prisma.notificationLog.count({ where: { type: "ORDER_CONFIRMATION", recipient: buyer.email } })).toBe(1);
  });
});

describe("TICKET_CREDIT — ticket-bundled wallet credit", () => {
  it("credits the buyer's event wallet for an instant-PAID purchase, creating the wallet if needed", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 200000, quantityTotal: 10, includedCreditCents: 15000 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "credit-instant-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["CREDIT-00001"] }],
    });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");

    const wallet = await prisma.wallet.findUniqueOrThrow({
      where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: buyer.id } },
    });
    expect(wallet.balanceCents).toBe(15000);
    const txs = await prisma.walletTransaction.findMany({ where: { walletId: wallet.id, type: "TICKET_CREDIT" } });
    expect(txs).toHaveLength(1);
    expect(txs[0].amountCents).toBe(15000);
    expect(txs[0].sourceOrderId).toBe(result.order.id);
  });

  it("creates no wallet at all for an ordinary ticket type with no bundled credit", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 200000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "credit-none-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["CREDIT-00002"] }],
    });

    expect(result.ok).toBe(true);
    const wallet = await prisma.wallet.findUnique({
      where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: buyer.id } },
    });
    expect(wallet).toBeNull();
  });

  it("credits only once a PENDING order resolves PAID via handleCheckOrderPaymentStatus, not at order creation", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: `AP-CREDIT-${Date.now()}-${Math.random()}` });
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10, includedCreditCents: 5000 }]);
    const tt = event.ticketTypes[0];

    const sale = await handleSellTickets(buyer.id, {
      clientId: `credit-pending-${Date.now()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`CREDIT-PEND-${Date.now()}`] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    expect(sale.order.status).toBe("PENDING");

    const walletBeforeConfirm = await prisma.wallet.findUnique({
      where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: buyer.id } },
    });
    expect(walletBeforeConfirm).toBeNull();

    mockVerifyAirpayOrder.mockResolvedValue({ status: "PAID", reference: "irrelevant" });
    const result = await handleCheckOrderPaymentStatus({ orderId: sale.order.id });
    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("PAID");

    const wallet = await prisma.wallet.findUniqueOrThrow({
      where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: buyer.id } },
    });
    expect(wallet.balanceCents).toBe(5000);
    const txs = await prisma.walletTransaction.findMany({ where: { walletId: wallet.id, type: "TICKET_CREDIT" } });
    expect(txs).toHaveLength(1);
  });

  it("credits only once a PENDING order is marked paid via handleMarkOrderPaid, not at order creation", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: `AP-CREDIT-MARK-${Date.now()}-${Math.random()}` });
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 10, includedCreditCents: 7000 }]);
    const tt = event.ticketTypes[0];

    const sale = await handleSellTickets(buyer.id, {
      clientId: `credit-markpaid-${Date.now()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`CREDIT-MARK-${Date.now()}`] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    expect(sale.order.status).toBe("PENDING");

    const result: any = await handleMarkOrderPaid(organizer.id, organizationId, { orderId: sale.order.id });
    expect(result.ok).toBe(true);
    expect(result.order.status).toBe("PAID");

    const wallet = await prisma.wallet.findUniqueOrThrow({
      where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: buyer.id } },
    });
    expect(wallet.balanceCents).toBe(7000);
    const txs = await prisma.walletTransaction.findMany({ where: { walletId: wallet.id, type: "TICKET_CREDIT" } });
    expect(txs).toHaveLength(1);

    // Idempotent — marking an already-PAID order paid again must not
    // double-credit (mirrors handleMarkOrderPaid's own idempotency test).
    await handleMarkOrderPaid(organizer.id, organizationId, { orderId: sale.order.id });
    const walletAfter = await prisma.wallet.findUniqueOrThrow({ where: { id: wallet.id } });
    expect(walletAfter.balanceCents).toBe(7000);
  });

  it("credits a group checkout's shared wallet, not a second one", async () => {
    const { organizationId } = await newOrganizer();
    const lead = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 50000, quantityTotal: 10, includedCreditCents: 2000 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(lead.id, {
      clientId: "credit-group-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 3, codes: ["CG-1", "CG-2", "CG-3"] }],
      group: { name: "The Credit Family", memberNames: ["Asha", "Juma", "Fatuma"] },
    });

    expect(result.ok).toBe(true);
    if (!result.sharedWallet) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);

    const walletCount = await prisma.wallet.count({ where: { eventId: event.id, ownerUserId: lead.id } });
    expect(walletCount).toBe(1);
    const wallet = await prisma.wallet.findUniqueOrThrow({ where: { id: result.sharedWallet.id } });
    expect(wallet.balanceCents).toBe(6000); // 2000 * 3
  });

  it("multiplies bundled credit by quantity in a single transaction row, not N", async () => {
    const { organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 200000, quantityTotal: 10, includedCreditCents: 15000 }]);
    const tt = event.ticketTypes[0];

    const result = await handleSellTickets(buyer.id, {
      clientId: "credit-qty-1",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 4, codes: ["CQ-1", "CQ-2", "CQ-3", "CQ-4"] }],
    });

    expect(result.ok).toBe(true);
    const wallet = await prisma.wallet.findUniqueOrThrow({
      where: { eventId_ownerUserId: { eventId: event.id, ownerUserId: buyer.id } },
    });
    expect(wallet.balanceCents).toBe(60000); // 15000 * 4
    const txs = await prisma.walletTransaction.findMany({ where: { walletId: wallet.id, type: "TICKET_CREDIT" } });
    expect(txs).toHaveLength(1);
    expect(txs[0].amountCents).toBe(60000);
  });
});

describe("handleEditEvent — discount codes", () => {
  it("creates a discount code referencing a ticket type by its real id", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      discountCodes: [{ clientId: "dc-1", code: "SAVE10", type: "PERCENT_OFF", ticketTypeId: tt.id, percentOff: 10 }],
    });

    expect(result.ok).toBe(true);
    const stored = await prisma.discountCode.findMany({ where: { eventId: event.id } });
    expect(stored).toHaveLength(1);
    expect(stored[0].code).toBe("SAVE10");
    expect(stored[0].ticketTypeId).toBe(tt.id);
  });

  it("resolves a discountCode's ticketTypeId when it references a brand-new ticket type's clientId in the same save", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      ticketTypes: [{ clientId: "tt-new", name: "VIP", priceCents: 500000, quantityTotal: 5 }],
      discountCodes: [{ clientId: "dc-new", code: "VIPCODE", type: "PERCENT_OFF", ticketTypeId: "tt-new", percentOff: 15 }],
    });

    expect(result.ok).toBe(true);
    const newTt = await prisma.ticketType.findUniqueOrThrow({ where: { clientId: "tt-new" } });
    const stored = await prisma.discountCode.findUniqueOrThrow({ where: { eventId_code: { eventId: event.id, code: "VIPCODE" } } });
    expect(stored.ticketTypeId).toBe(newTt.id);
  });

  it("rejects a duplicate (eventId, code) pair", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];
    await createTestDiscountCode(event.id, tt.id, { code: "DUPE" });

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      discountCodes: [{ clientId: "dc-dupe", code: "DUPE", type: "PERCENT_OFF", ticketTypeId: tt.id, percentOff: 5 }],
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("DISCOUNT_CODE_TAKEN");
  });

  it("rejects mismatched type/amount fields", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      discountCodes: [{ clientId: "dc-bad", code: "BADCODE", type: "PERCENT_OFF", ticketTypeId: tt.id, amountOffCents: 500 }],
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("INVALID_DISCOUNT_CODE");
  });

  it("never deletes a discount code omitted from a later payload", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];
    const code = await createTestDiscountCode(event.id, tt.id, { code: "KEEPME" });

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      discountCodes: [],
    });

    expect(result.ok).toBe(true);
    const stillThere = await prisma.discountCode.findUnique({ where: { id: code.id } });
    expect(stillThere).not.toBeNull();
  });
});

describe("handleEditEvent", () => {
  it("persists rotatingQrEnabled", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    expect(event.rotatingQrEnabled).toBe(false);

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      rotatingQrEnabled: true,
    });
    expect(result.ok).toBe(true);

    const updated = await prisma.event.findUniqueOrThrow({ where: { id: event.id } });
    expect(updated.rotatingQrEnabled).toBe(true);
  });

  it("creating an EXHIBITOR_SPACE ticket type auto-creates its staff-pass companion, sized by quantityTotal * staffPassesPerSpace", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      exhibitorBookingEnabled: true,
      ticketTypes: [
        { clientId: "space-1", name: "Premium Booth", kind: "EXHIBITOR_SPACE", exhibitorZone: "Food Village", priceCents: 500000, quantityTotal: 5, staffPassesPerSpace: 3 },
      ],
    });

    expect(result.ok).toBe(true);
    const space = await prisma.ticketType.findUniqueOrThrow({ where: { clientId: "space-1" } });
    const companion = await prisma.ticketType.findUnique({ where: { parentSpaceTicketTypeId: space.id } });
    expect(companion).not.toBeNull();
    expect(companion!.kind).toBe("EXHIBITOR_STAFF_PASS");
    expect(companion!.quantityTotal).toBe(15); // 5 * 3
    expect(companion!.priceCents).toBe(0);

    const updatedEvent = await prisma.event.findUniqueOrThrow({ where: { id: event.id } });
    expect(updatedEvent.exhibitorBookingEnabled).toBe(true);
  });

  it("keeps an EXHIBITOR_SPACE's companion quantityTotal in sync when the space's own quantity changes", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId, [
      { name: "Premium Booth", kind: "EXHIBITOR_SPACE", priceCents: 500000, quantityTotal: 5, staffPassesPerSpace: 2 },
    ]);
    const space = event.ticketTypes[0];

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      ticketTypes: [
        { id: space.id, clientId: space.clientId ?? space.id, name: space.name, kind: "EXHIBITOR_SPACE", priceCents: space.priceCents, quantityTotal: 8, staffPassesPerSpace: 2 },
      ],
    });

    expect(result.ok).toBe(true);
    const companion = await prisma.ticketType.findUniqueOrThrow({ where: { parentSpaceTicketTypeId: space.id } });
    expect(companion.quantityTotal).toBe(16); // 8 * 2
  });

  it("refuses to shrink a space's staff-pass companion below passes already sold", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId, [
      { name: "Premium Booth", kind: "EXHIBITOR_SPACE", priceCents: 500000, quantityTotal: 5, staffPassesPerSpace: 2 },
    ]);
    const space = event.ticketTypes[0];
    const buyer = await createTestUser();
    await handleSellTickets(buyer.id, {
      clientId: "presell-exhibitor-space",
      eventId: event.id,
      items: [{ ticketTypeId: space.id, quantity: 3 }], // sells 6 of the 10 bundled passes
    });

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      ticketTypes: [
        { id: space.id, clientId: space.clientId ?? space.id, name: space.name, kind: "EXHIBITOR_SPACE", priceCents: space.priceCents, quantityTotal: 4, staffPassesPerSpace: 1 }, // 4*1=4 < 6 already sold
      ],
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("QUANTITY_BELOW_SOLD");
  });

  it("creates a registration question with no id, then updates the same row on replay with the now-known id", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const first = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      registrationQuestions: [{ clientId: "q-client-1", label: "T-shirt size?", type: "SELECT", options: "S,M,L" }],
    });
    expect(first.ok).toBe(true);
    if (!first.event) throw new Error(`unexpected failure: ${JSON.stringify(first)}`);
    expect(first.event.registrationQuestions).toHaveLength(1);
    const created = first.event.registrationQuestions[0];
    expect(created.label).toBe("T-shirt size?");

    const second = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      registrationQuestions: [{ id: created.id, clientId: "q-client-1", label: "T-shirt size (updated)?", type: "SELECT", options: "S,M,L,XL" }],
    });
    expect(second.ok).toBe(true);
    if (!second.event) throw new Error(`unexpected failure: ${JSON.stringify(second)}`);
    expect(second.event.registrationQuestions).toHaveLength(1);
    expect(second.event.registrationQuestions[0].id).toBe(created.id);
    expect(second.event.registrationQuestions[0].label).toBe("T-shirt size (updated)?");
  });

  it("never deletes a question omitted from a later payload", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const question = await createTestRegistrationQuestion(event.id, { label: "Keep me" });

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      registrationQuestions: [],
    });

    expect(result.ok).toBe(true);
    const stillThere = await prisma.registrationQuestion.findUnique({ where: { id: question.id } });
    expect(stillThere).not.toBeNull();
  });

  it("creates a survey question with no id, then updates the same row on replay with the now-known id (never appears in shapeEvent — organizer-only, verified via direct query)", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const first = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      surveyQuestions: [{ clientId: "sq-client-1", label: "How was it?", type: "TEXT" }],
    });
    expect(first.ok).toBe(true);
    expect((first.event as any).surveyQuestions).toBeUndefined();
    const stored = await prisma.surveyQuestion.findMany({ where: { eventId: event.id } });
    expect(stored).toHaveLength(1);
    expect(stored[0].label).toBe("How was it?");

    const second = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      surveyQuestions: [{ id: stored[0].id, clientId: "sq-client-1", label: "How was the event overall?", type: "TEXT" }],
    });
    expect(second.ok).toBe(true);
    const restored = await prisma.surveyQuestion.findMany({ where: { eventId: event.id } });
    expect(restored).toHaveLength(1);
    expect(restored[0].id).toBe(stored[0].id);
    expect(restored[0].label).toBe("How was the event overall?");
  });

  it("never deletes a survey question omitted from a later payload", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const question = await prisma.surveyQuestion.create({ data: { eventId: event.id, label: "Keep me", type: "TEXT" } });

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      surveyQuestions: [],
    });

    expect(result.ok).toBe(true);
    const stillThere = await prisma.surveyQuestion.findUnique({ where: { id: question.id } });
    expect(stillThere).not.toBeNull();
  });

  it("sets and clears waiverText", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const withWaiver = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      waiverText: "Please sign here.",
    });
    if (!withWaiver.event) throw new Error(`unexpected failure: ${JSON.stringify(withWaiver)}`);
    expect(withWaiver.event.waiverText).toBe("Please sign here.");

    const cleared = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      waiverText: null,
    });
    if (!cleared.event) throw new Error(`unexpected failure: ${JSON.stringify(cleared)}`);
    expect(cleared.event.waiverText).toBeNull();
  });

  // Session 14 — the ticket type edit form's VIP fast-track toggle.
  it("sets and later clears isFastTrack on an existing ticket type", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId, [{ priceCents: 200000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const flagged = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      ticketTypes: [{ id: tt.id, clientId: tt.clientId ?? tt.id, name: tt.name, priceCents: tt.priceCents, quantityTotal: tt.quantityTotal, isFastTrack: true }],
    });
    expect(flagged.ok).toBe(true);
    if (!flagged.event) throw new Error(`unexpected failure: ${JSON.stringify(flagged)}`);
    expect(flagged.event.ticketTypes[0].isFastTrack).toBe(true);

    const unflagged = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      ticketTypes: [{ id: tt.id, clientId: tt.clientId ?? tt.id, name: tt.name, priceCents: tt.priceCents, quantityTotal: tt.quantityTotal, isFastTrack: false }],
    });
    if (!unflagged.event) throw new Error(`unexpected failure: ${JSON.stringify(unflagged)}`);
    expect(unflagged.event.ticketTypes[0].isFastTrack).toBe(false);
  });

  // Session 14 — FOOTBALL added to the eventType string-convention enum.
  it("accepts FOOTBALL as an eventType", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const result = await handleEditEvent(organizer.id, organizationId, {
      eventId: event.id,
      eventType: "FOOTBALL",
    });
    expect(result.ok).toBe(true);
    if (!result.event) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.event.eventType).toBe("FOOTBALL");
  });
});

describe("handleCheckIn", () => {
  async function soldTicket() {
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `checkin-${Date.now()}-${Math.random()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`CHK-${Date.now()}-${Math.random()}`] }],
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    return { code: sale.order.tickets[0].code as string, organizer, organizationId };
  }

  it("checks a valid ticket in", async () => {
    const { code, organizer, organizationId } = await soldTicket();
    const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: code });
    expect(result.ok).toBe(true);
    if (!result.ticket) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.ticket.checkedIn).toBe(true);
  });

  it("reports already-checked-in without erroring on replay", async () => {
    const { code, organizer, organizationId } = await soldTicket();
    await handleCheckIn(organizer.id, organizationId, { ticketCode: code });
    const second = await handleCheckIn(organizer.id, organizationId, { ticketCode: code });
    expect(second.ok).toBe(true);
    expect(second.alreadyCheckedIn).toBe(true);
  });

  it("returns retry:true for an unknown code", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: "NOPE-00000" });
    expect(result.ok).toBe(false);
    expect(result.retry).toBe(true);
    expect(result.reason).toBe("TICKET_NOT_FOUND");
  });

  it("rejects check-in for a ticket belonging to a different organization", async () => {
    const { code } = await soldTicket();
    const { user: someoneElse, organizationId: someoneElseOrgId } = await newOrganizer();
    const result = await handleCheckIn(someoneElse.id, someoneElseOrgId, { ticketCode: code });
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("FORBIDDEN");
  });

  it("still allows check-in for a NEEDS_REVIEW (oversold) order — unrelated, pre-existing behavior", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 1, quantitySold: 1 }]);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `checkin-review-${Date.now()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`CHKREV-${Date.now()}`] }],
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    expect(sale.order.status).toBe("NEEDS_REVIEW");

    const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: sale.order.tickets[0].code });
    expect(result.ok).toBe(true);
  });

  it("rejects check-in for a ticket on a still-PENDING order", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: "AP-CHECKIN-PENDING" });
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `checkin-pending-${Date.now()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`CHKPEND-${Date.now()}`] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);

    const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: sale.order.tickets[0].code });
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("PAYMENT_PENDING");
  });

  it("rejects check-in for a ticket on a PAYMENT_FAILED order", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: "AP-CHECKIN-FAIL" });
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `checkin-failed-${Date.now()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`CHKFAIL-${Date.now()}`] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    mockVerifyAirpayOrder.mockResolvedValue({ status: "FAILED", reference: "irrelevant" });
    await handleCheckOrderPaymentStatus({ orderId: sale.order.id });

    const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: sale.order.tickets[0].code });
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("PAYMENT_FAILED");
  });

  it("rejects check-in for a ticket on a REFUNDED order", async () => {
    const { code, organizer, organizationId } = await soldTicket();
    const order = await prisma.ticket.findUniqueOrThrow({ where: { code }, select: { orderId: true } });
    await handleRefundOrder(organizer.id, organizationId, { orderId: order.orderId });

    const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: code });
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("ORDER_REFUNDED");
  });

  // Session 14 — VIP fast-track signal. handleCheckIn only ever surfaces
  // the raw isFastTrack flag; the name-based "VIP" OR is a client-side
  // pure-function concern (see src/lib/ticket-types.test.ts).
  it("surfaces isFastTrack: true on the check-in response for a fast-track-flagged ticket type", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 300000, quantityTotal: 10, isFastTrack: true }]);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `checkin-vip-${Date.now()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`CHKVIP-${Date.now()}`] }],
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);

    const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: sale.order.tickets[0].code });
    expect(result.ok).toBe(true);
    if (!result.ticket) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.ticket.isFastTrack).toBe(true);
  });

  it("surfaces isFastTrack: false on the check-in response for a standard ticket type", async () => {
    const { code, organizer, organizationId } = await soldTicket();
    const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: code });
    expect(result.ok).toBe(true);
    if (!result.ticket) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.ticket.isFastTrack).toBe(false);
  });

  it("logs a duplicate scan attempt on re-scan, with the scanning user and event", async () => {
    const { code, organizer, organizationId } = await soldTicket();
    await handleCheckIn(organizer.id, organizationId, { ticketCode: code });
    await handleCheckIn(organizer.id, organizationId, { ticketCode: code });

    const ticket = await prisma.ticket.findUniqueOrThrow({ where: { code } });
    const attempts = await prisma.ticketScanAttempt.findMany({ where: { ticketId: ticket.id } });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ scannedByUserId: organizer.id, eventId: ticket.eventId });
  });

  it("never logs a duplicate attempt for the FIRST (successful) check-in", async () => {
    const { code, organizer, organizationId } = await soldTicket();
    await handleCheckIn(organizer.id, organizationId, { ticketCode: code });

    const ticket = await prisma.ticket.findUniqueOrThrow({ where: { code } });
    const attempts = await prisma.ticketScanAttempt.findMany({ where: { ticketId: ticket.id } });
    expect(attempts).toHaveLength(0);
  });

  it("still returns the normal alreadyCheckedIn response even if logging the attempt fails", async () => {
    const { code, organizer, organizationId } = await soldTicket();
    await handleCheckIn(organizer.id, organizationId, { ticketCode: code });

    const spy = vi.spyOn(prisma.ticketScanAttempt, "create").mockRejectedValueOnce(new Error("db hiccup"));
    const second = await handleCheckIn(organizer.id, organizationId, { ticketCode: code });
    expect(second.ok).toBe(true);
    expect(second.alreadyCheckedIn).toBe(true);
    spy.mockRestore();
  });

  describe("rotating QR proof", () => {
    async function soldTicketWithRotation() {
      const result = await soldTicket();
      await prisma.event.update({
        where: { id: (await prisma.ticket.findUniqueOrThrow({ where: { code: result.code } })).eventId },
        data: { rotatingQrEnabled: true },
      });
      return result;
    }

    it("checks in normally with a valid code:proof", async () => {
      const { code, organizer, organizationId } = await soldTicketWithRotation();
      const ticket = await prisma.ticket.findUniqueOrThrow({ where: { code } });
      const secret = await deriveTicketSecret(ticket.id);
      const proof = await currentRotatingProof(secret);

      const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: `${code}:${proof}` });
      expect(result.ok).toBe(true);
      if (!result.ticket) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
      expect(result.ticket.checkedIn).toBe(true);
    });

    it("rejects a stale/wrong proof with STALE_QR, without checking the ticket in", async () => {
      const { code, organizer, organizationId } = await soldTicketWithRotation();
      const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: `${code}:wrongproof` });
      expect(result.ok).toBe(false);
      expect((result as any).reason).toBe("STALE_QR");

      const ticket = await prisma.ticket.findUniqueOrThrow({ where: { code } });
      expect(ticket.checkedIn).toBe(false);
    });

    it("still checks in normally on a bare code with no proof, even when rotation is enabled — regression guard for manual/email entry", async () => {
      const { code, organizer, organizationId } = await soldTicketWithRotation();
      const result = await handleCheckIn(organizer.id, organizationId, { ticketCode: code });
      expect(result.ok).toBe(true);
      if (!result.ticket) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
      expect(result.ticket.checkedIn).toBe(true);
    });
  });
});

describe("handleRefundOrder", () => {
  async function paidOrder() {
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 150000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `refund-${Date.now()}-${Math.random()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`RFD-${Date.now()}-${Math.random()}`] }],
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);
    return { organizer, organizationId, buyer, event, tt, orderId: sale.order.id as string };
  }

  it("marks the order REFUNDED and gives the ticket type its inventory back", async () => {
    const { organizer, organizationId, tt, orderId } = await paidOrder();

    const result = await handleRefundOrder(organizer.id, organizationId, { orderId });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("REFUNDED");
    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(0);
  });

  it("refunding an exhibitor space booking also releases its bundled staff passes' inventory", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(
      organizationId,
      [{ priceCents: 500000, quantityTotal: 5, kind: "EXHIBITOR_SPACE", staffPassesPerSpace: 3 }]
    );
    const space = event.ticketTypes[0];
    const companion = await prisma.ticketType.findUniqueOrThrow({ where: { parentSpaceTicketTypeId: space.id } });
    const sale = await handleSellTickets(buyer.id, {
      clientId: "refund-exhibitor-space",
      eventId: event.id,
      items: [{ ticketTypeId: space.id, quantity: 1 }],
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);

    const result = await handleRefundOrder(organizer.id, organizationId, { orderId: sale.order.id });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("REFUNDED");
    const updatedSpace = await prisma.ticketType.findUniqueOrThrow({ where: { id: space.id } });
    const updatedCompanion = await prisma.ticketType.findUniqueOrThrow({ where: { id: companion.id } });
    expect(updatedSpace.quantitySold).toBe(0);
    expect(updatedCompanion.quantitySold).toBe(0);
  });

  it("same-org staff can refund an order, not just the org's owner", async () => {
    const { organizationId, orderId, tt } = await paidOrder();
    const staff = await createTestUser();
    await addMembership(organizationId, staff.id, "STAFF");

    const result = await handleRefundOrder(staff.id, organizationId, { orderId });

    expect(result.ok).toBe(true);
    if (!result.order) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.order.status).toBe("REFUNDED");
    const updatedTt = await prisma.ticketType.findUniqueOrThrow({ where: { id: tt.id } });
    expect(updatedTt.quantitySold).toBe(0);
  });

  it("refuses to refund an order from a different organization", async () => {
    const { orderId } = await paidOrder();
    const { user: someoneElse, organizationId: someoneElseOrgId } = await newOrganizer();

    const result = await handleRefundOrder(someoneElse.id, someoneElseOrgId, { orderId });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("FORBIDDEN");
  });

  it("blocks refunding an order that's already been settled", async () => {
    const { organizer, organizationId, orderId } = await paidOrder();

    const account = await prisma.mobileMoneyAccount.create({
      data: { provider: "MPESA_TZ", phoneNumber: "255700000000", accountName: "Test", organizationId },
    });
    const settlement = await prisma.settlement.create({
      data: {
        organizationId,
        mobileMoneyAccountId: account.id,
        periodStart: new Date(),
        periodEnd: new Date(),
        grossCents: 150000,
        platformFeeCents: 12000,
        netCents: 138000,
      },
    });
    await prisma.settlementItem.create({
      data: { settlementId: settlement.id, orderId, amountCents: 150000 },
    });

    const result = await handleRefundOrder(organizer.id, organizationId, { orderId });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("ALREADY_SETTLED");
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.status).toBe("PAID"); // unchanged
  });

  it("is idempotent — refunding an already-refunded order just returns it", async () => {
    const { organizer, organizationId, orderId } = await paidOrder();
    await handleRefundOrder(organizer.id, organizationId, { orderId });
    const second = await handleRefundOrder(organizer.id, organizationId, { orderId });
    expect(second.ok).toBe(true);
    if (!second.order) throw new Error(`unexpected failure: ${JSON.stringify(second)}`);
    expect(second.order.status).toBe("REFUNDED");
  });

  it("refuses to refund a still-PENDING order — nothing was ever paid", async () => {
    mockInitiateCharge.mockResolvedValue({ status: "PENDING", reference: "AP-REFUND-PENDING" });
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const event = await createTestEvent(organizationId);
    const tt = event.ticketTypes[0];
    const sale = await handleSellTickets(buyer.id, {
      clientId: `refund-pending-${Date.now()}`,
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`RFDPEND-${Date.now()}`] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    if (!sale.order) throw new Error(`unexpected failure: ${JSON.stringify(sale)}`);

    const result = await handleRefundOrder(organizer.id, organizationId, { orderId: sale.order.id });
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("ORDER_NOT_PAID");
  });
});

describe("handleApplyVendor", () => {
  it("creates a PENDING vendor application", async () => {
    const { organizationId } = await newOrganizer();
    const applicant = await createTestUser();
    const event = await createTestEvent(organizationId, undefined, "TZS", { vendorApplicationsOpen: true });

    const result = await handleApplyVendor(applicant.id, {
      clientId: "vendor-client-1",
      eventId: event.id,
      name: "Mama Nia's Kitchen",
      category: "Food",
      contactEmail: "mamania@test.local",
      contactPhone: "0712345678",
    });

    expect(result.ok).toBe(true);
    if (!result.vendor) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.vendor.status).toBe("PENDING");
    expect(result.vendor.ownerUserId).toBe(applicant.id);
  });

  it("derives feeStatus from the event's stall fee, ignoring any client-sent value", async () => {
    const { organizationId } = await newOrganizer();
    const applicant = await createTestUser();
    const event = await createTestEvent(organizationId, undefined, "TZS", {
      vendorApplicationsOpen: true,
      vendorStallFeeCents: 5000,
    });

    const result = await handleApplyVendor(applicant.id, {
      clientId: "vendor-client-fee",
      eventId: event.id,
      name: "Kilimanjaro Crafts",
      category: "Merchandise",
      contactEmail: "crafts@test.local",
      contactPhone: "0712345679",
      // A malicious/buggy client sending its own fee status must not win.
      feeStatus: "NONE",
      stallFeeCents: 0,
    } as any);

    expect(result.ok).toBe(true);
    if (!result.vendor) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.vendor.feeStatus).toBe("PAID");
    expect(result.vendor.stallFeeCents).toBe(5000);
  });

  it("returns APPLICATIONS_CLOSED when the event isn't accepting vendors", async () => {
    const { organizationId } = await newOrganizer();
    const applicant = await createTestUser();
    const event = await createTestEvent(organizationId); // vendorApplicationsOpen defaults false

    const result = await handleApplyVendor(applicant.id, {
      clientId: "vendor-client-closed",
      eventId: event.id,
      name: "Late Applicant",
      category: "Other",
      contactEmail: "late@test.local",
      contactPhone: "0712345680",
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("APPLICATIONS_CLOSED");
  });

  it("is idempotent — replaying the same clientId doesn't create a duplicate vendor", async () => {
    const { organizationId } = await newOrganizer();
    const applicant = await createTestUser();
    const event = await createTestEvent(organizationId, undefined, "TZS", { vendorApplicationsOpen: true });
    const payload = {
      clientId: "vendor-client-replay",
      eventId: event.id,
      name: "Replay Vendor",
      category: "Food",
      contactEmail: "replay@test.local",
      contactPhone: "0712345681",
    };

    const first = await handleApplyVendor(applicant.id, payload);
    const second = await handleApplyVendor(applicant.id, payload);
    if (!first.vendor) throw new Error(`unexpected failure: ${JSON.stringify(first)}`);
    if (!second.vendor) throw new Error(`unexpected failure: ${JSON.stringify(second)}`);
    expect(first.vendor.id).toBe(second.vendor.id);
    expect(await prisma.vendor.count({ where: { clientId: "vendor-client-replay" } })).toBe(1);
  });

  it("returns retry:true when the event hasn't synced yet", async () => {
    const applicant = await createTestUser();
    const result = await handleApplyVendor(applicant.id, {
      clientId: "vendor-client-unsynced",
      eventId: "local:not-a-real-event",
      name: "Too Early",
      category: "Food",
      contactEmail: "early@test.local",
      contactPhone: "0712345682",
    });
    expect(result.ok).toBe(false);
    expect((result as any).retry).toBe(true);
  });
});

describe("handleAddVendor", () => {
  it("creates an APPROVED vendor directly with the given badge code", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const result = await handleAddVendor(organizer.id, organizationId, {
      clientId: "vendor-manual-1",
      eventId: event.id,
      name: "Walk-up Grill",
      category: "Food",
      badgeCode: "VENDR-00001",
    });

    expect(result.ok).toBe(true);
    if (!result.vendor) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.vendor.status).toBe("APPROVED");
    expect(result.vendor.badgeCode).toBe("VENDR-00001");
  });

  it("same-org staff can add a vendor, not just the org's owner", async () => {
    const { organizationId } = await newOrganizer();
    const staff = await createTestUser();
    await addMembership(organizationId, staff.id, "STAFF");
    const event = await createTestEvent(organizationId);

    const result = await handleAddVendor(staff.id, organizationId, {
      clientId: "vendor-manual-staff",
      eventId: event.id,
      name: "Staff-added Stall",
      category: "Food",
      badgeCode: "VENDR-STAFF-1",
    });

    expect(result.ok).toBe(true);
    if (!result.vendor) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.vendor.status).toBe("APPROVED");
  });

  it("refuses to add a vendor to an event owned by a different organization", async () => {
    const { organizationId } = await newOrganizer();
    const { user: someoneElse, organizationId: someoneElseOrgId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const result = await handleAddVendor(someoneElse.id, someoneElseOrgId, {
      clientId: "vendor-manual-forbidden",
      eventId: event.id,
      name: "Interloper",
      category: "Other",
      badgeCode: "VENDR-00002",
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("FORBIDDEN");
  });

  it("is idempotent — replaying the same clientId doesn't create a duplicate", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const payload = {
      clientId: "vendor-manual-replay",
      eventId: event.id,
      name: "Replay Stall",
      category: "Food",
      badgeCode: "VENDR-00003",
    };

    await handleAddVendor(organizer.id, organizationId, payload);
    await handleAddVendor(organizer.id, organizationId, payload);
    expect(await prisma.vendor.count({ where: { clientId: "vendor-manual-replay" } })).toBe(1);
  });
});

describe("handleAddSponsor", () => {
  it("creates a sponsor directly with the given tier", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const result = await handleAddSponsor(organizer.id, organizationId, {
      clientId: "sponsor-1",
      eventId: event.id,
      name: "Red Bull",
      tier: "Gold",
      feeCents: 500000,
    });

    expect(result.ok).toBe(true);
    if (!result.sponsor) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.sponsor.name).toBe("Red Bull");
    expect(result.sponsor.tier).toBe("Gold");
    expect(result.sponsor.feeCents).toBe(500000);
  });

  it("refuses to add a sponsor to an event owned by a different organization", async () => {
    const { organizationId } = await newOrganizer();
    const { user: someoneElse, organizationId: someoneElseOrgId } = await newOrganizer();
    const event = await createTestEvent(organizationId);

    const result = await handleAddSponsor(someoneElse.id, someoneElseOrgId, {
      clientId: "sponsor-forbidden",
      eventId: event.id,
      name: "Interloper",
      tier: "Bronze",
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("FORBIDDEN");
  });

  it("is idempotent — replaying the same clientId doesn't create a duplicate", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const payload = {
      clientId: "sponsor-replay",
      eventId: event.id,
      name: "Replay Sponsor",
      tier: "Silver",
    };

    await handleAddSponsor(organizer.id, organizationId, payload);
    await handleAddSponsor(organizer.id, organizationId, payload);
    expect(await prisma.sponsor.count({ where: { clientId: "sponsor-replay" } })).toBe(1);
  });
});

describe("handleSponsorTap", () => {
  async function sponsorAndWallet() {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendee = await createTestUser();
    const event = await createTestEvent(organizationId);
    const sponsor = await createTestSponsor(event.id, { name: "Acme Corp" });
    const wallet = await createTestWallet(event.id, attendee.id);
    return { organizer, organizationId, attendee, event, sponsor, wallet };
  }

  it("persists a non-empty note", async () => {
    const { organizer, organizationId, sponsor, wallet } = await sponsorAndWallet();

    const result = await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-with-note",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      note: "  interested in the Series A demo  ",
    });

    expect(result.ok).toBe(true);
    expect((result as any).transaction.note).toBe("interested in the Series A demo");
    const stored = await prisma.walletTransaction.findUniqueOrThrow({ where: { clientId: "tap-with-note" } });
    expect(stored.note).toBe("interested in the Series A demo");
  });

  it("collapses an omitted, blank, or whitespace-only note to null", async () => {
    const { organizer, organizationId, sponsor, wallet } = await sponsorAndWallet();

    const omitted = await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-omitted",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
    });
    expect((omitted as any).transaction.note).toBeNull();

    const blank = await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-blank",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      note: "   ",
    });
    expect((blank as any).transaction.note).toBeNull();
    const stored = await prisma.walletTransaction.findUniqueOrThrow({ where: { clientId: "tap-blank" } });
    expect(stored.note).toBeNull(); // never an empty string
  });

  it("is idempotent — replaying the same clientId doesn't duplicate the row or drop the note", async () => {
    const { organizer, organizationId, sponsor, wallet } = await sponsorAndWallet();
    // Unique per run, not a bare literal — this exact literal ("tap-replay")
    // used to collide with an identically-named clientId in a completely
    // different file (wallet-handlers.test.ts), which also has its own
    // handleSponsorTap idempotent-replay test. Since WalletTransaction.clientId
    // is globally unique and the two tests run in the same shared DB within
    // one `npm test` invocation, whichever file's test ran second would find
    // the first file's row (a different organization) and hit the
    // cross-org-mismatch FORBIDDEN branch instead of actually exercising
    // idempotent replay — surfacing here as `second.transaction` being
    // undefined. Neither test's assertion was a raw-count check sensitive
    // enough to catch it except this one's `.transaction.note` check. Fixed
    // by making the clientId collision-proof instead of chasing file load
    // order.
    const clientId = `tap-replay-${Date.now()}-${Math.random()}`;
    const payload = {
      clientId,
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      note: "call back next week",
    };

    await handleSponsorTap(organizer.id, organizationId, payload);
    const second = await handleSponsorTap(organizer.id, organizationId, payload);

    expect(await prisma.walletTransaction.count({ where: { clientId } })).toBe(1);
    expect((second as any).transaction.note).toBe("call back next week");
  });

  it("payloadSchemas.SPONSOR_TAP rejects a note over 500 chars", () => {
    const parsed = payloadSchemas.SPONSOR_TAP.safeParse({
      clientId: "x",
      walletCode: "CODE",
      sponsorId: "sponsor-1",
      eventId: "event-1",
      note: "a".repeat(501),
    });
    expect(parsed.success).toBe(false);
  });

  it("payloadSchemas.SPONSOR_TAP accepts a payload with no note key at all", () => {
    // Back-compat: an already-offline-queued tap from before this field
    // existed has no `note` key at all and must still parse.
    const parsed = payloadSchemas.SPONSOR_TAP.safeParse({
      clientId: "x",
      walletCode: "CODE",
      sponsorId: "sponsor-1",
      eventId: "event-1",
    });
    expect(parsed.success).toBe(true);
  });

  it("redemption succeeds and increments the campaign's redemptionCount", async () => {
    const { organizer, organizationId, sponsor, wallet } = await sponsorAndWallet();
    const campaign = await createTestSponsorCampaign(sponsor.id, { name: "Free Sample" });

    const result = await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-redeem",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      campaignId: campaign.id,
    });

    expect(result.ok).toBe(true);
    expect((result as any).campaignRedeemed).toBe(true);
    expect((result as any).campaignRejectReason).toBeNull();
    expect((result as any).transaction.campaignId).toBe(campaign.id);
    const stored = await prisma.sponsorCampaign.findUniqueOrThrow({ where: { id: campaign.id } });
    expect(stored.redemptionCount).toBe(1);
  });

  it("soft-fails for an unknown, inactive, or expired campaign — tap still recorded", async () => {
    const { organizer, organizationId, sponsor, wallet } = await sponsorAndWallet();
    const inactive = await createTestSponsorCampaign(sponsor.id, { active: false });
    const expired = await createTestSponsorCampaign(sponsor.id, { expiresAt: new Date(Date.now() - 1000) });

    const unknown = await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-unknown-campaign",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      campaignId: "does-not-exist",
    });
    expect(unknown.ok).toBe(true);
    expect((unknown as any).campaignRedeemed).toBe(false);
    expect((unknown as any).campaignRejectReason).toBe("CAMPAIGN_NOT_FOUND");

    const inactiveResult = await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-inactive-campaign",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      campaignId: inactive.id,
    });
    expect((inactiveResult as any).campaignRejectReason).toBe("CAMPAIGN_INACTIVE");

    const expiredResult = await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-expired-campaign",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      campaignId: expired.id,
    });
    expect((expiredResult as any).campaignRejectReason).toBe("CAMPAIGN_EXPIRED");

    // All three still recorded a tap despite the campaign soft-failing.
    expect(await prisma.walletTransaction.count({ where: { clientId: { in: ["tap-unknown-campaign", "tap-inactive-campaign", "tap-expired-campaign"] } } })).toBe(3);
  });

  it("soft-fails once a campaign's max redemptions is reached", async () => {
    const { organizer, organizationId, sponsor, wallet } = await sponsorAndWallet();
    const campaign = await createTestSponsorCampaign(sponsor.id, { maxRedemptions: 1 });

    await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-maxed-1",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      campaignId: campaign.id,
    });

    const otherAttendee = await createTestUser();
    const otherWallet = await createTestWallet(wallet.eventId, otherAttendee.id);
    const second = await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-maxed-2",
      walletCode: otherWallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      campaignId: campaign.id,
    });

    expect((second as any).campaignRedeemed).toBe(false);
    expect((second as any).campaignRejectReason).toBe("CAMPAIGN_MAX_REDEEMED");
  });

  it("soft-fails when the same wallet redeems the same campaign twice", async () => {
    const { organizer, organizationId, sponsor, wallet } = await sponsorAndWallet();
    const campaign = await createTestSponsorCampaign(sponsor.id);

    await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-first-redemption",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      campaignId: campaign.id,
    });

    const second = await handleSponsorTap(organizer.id, organizationId, {
      clientId: "tap-second-redemption",
      walletCode: wallet.code,
      sponsorId: sponsor.id,
      eventId: wallet.eventId,
      campaignId: campaign.id,
    });

    expect(second.ok).toBe(true); // tap still recorded
    expect((second as any).campaignRedeemed).toBe(false);
    expect((second as any).campaignRejectReason).toBe("CAMPAIGN_ALREADY_REDEEMED");
    expect(await prisma.walletTransaction.count({ where: { clientId: "tap-second-redemption" } })).toBe(1);
    const stored = await prisma.sponsorCampaign.findUniqueOrThrow({ where: { id: campaign.id } });
    expect(stored.redemptionCount).toBe(1); // not incremented twice
  });

  it("a concurrency race on the last redemption slot lets exactly one attendee win", async () => {
    const { organizer, organizationId, sponsor, wallet } = await sponsorAndWallet();
    const campaign = await createTestSponsorCampaign(sponsor.id, { maxRedemptions: 1 });
    const otherAttendee = await createTestUser();
    const otherWallet = await createTestWallet(wallet.eventId, otherAttendee.id);

    const [a, b] = await Promise.all([
      handleSponsorTap(organizer.id, organizationId, {
        clientId: "tap-race-a",
        walletCode: wallet.code,
        sponsorId: sponsor.id,
        eventId: wallet.eventId,
        campaignId: campaign.id,
      }),
      handleSponsorTap(organizer.id, organizationId, {
        clientId: "tap-race-b",
        walletCode: otherWallet.code,
        sponsorId: sponsor.id,
        eventId: wallet.eventId,
        campaignId: campaign.id,
      }),
    ]);

    const outcomes = [a, b].map((r) => (r as any).campaignRedeemed);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const stored = await prisma.sponsorCampaign.findUniqueOrThrow({ where: { id: campaign.id } });
    expect(stored.redemptionCount).toBe(1);
  });
});

describe("handleAddSponsorCampaign", () => {
  it("creates a campaign directly with an uppercased, trimmed code", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const sponsor = await createTestSponsor(event.id);

    const result = await handleAddSponsorCampaign(organizer.id, organizationId, {
      clientId: "campaign-1",
      sponsorId: sponsor.id,
      name: "Free Sample",
      code: " free ",
      maxRedemptions: 100,
    });

    expect(result.ok).toBe(true);
    expect((result as any).campaign.code).toBe("FREE");
    expect((result as any).campaign.name).toBe("Free Sample");
  });

  it("refuses to add a campaign to a sponsor owned by a different organization", async () => {
    const { organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const sponsor = await createTestSponsor(event.id);
    const { user: someoneElse, organizationId: someoneElseOrgId } = await newOrganizer();

    const result = await handleAddSponsorCampaign(someoneElse.id, someoneElseOrgId, {
      clientId: "campaign-forbidden",
      sponsorId: sponsor.id,
      name: "Interloper",
      code: "NOPE",
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("FORBIDDEN");
  });

  it("is idempotent — replaying the same clientId doesn't create a duplicate", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const sponsor = await createTestSponsor(event.id);
    const payload = { clientId: "campaign-replay", sponsorId: sponsor.id, name: "Replay Campaign", code: "REPLAY" };

    await handleAddSponsorCampaign(organizer.id, organizationId, payload);
    await handleAddSponsorCampaign(organizer.id, organizationId, payload);
    expect(await prisma.sponsorCampaign.count({ where: { clientId: "campaign-replay" } })).toBe(1);
  });

  it("rejects a duplicate (sponsorId, code) pair", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const sponsor = await createTestSponsor(event.id);
    await createTestSponsorCampaign(sponsor.id, { code: "DUPE" });

    const result = await handleAddSponsorCampaign(organizer.id, organizationId, {
      clientId: "campaign-dupe",
      sponsorId: sponsor.id,
      name: "Another",
      code: "DUPE",
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("CAMPAIGN_CODE_TAKEN");
  });
});

describe("handleDeactivateSponsorCampaign", () => {
  it("sets active to false", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const sponsor = await createTestSponsor(event.id);
    const campaign = await createTestSponsorCampaign(sponsor.id);

    const result = await handleDeactivateSponsorCampaign(organizer.id, organizationId, {
      clientId: "deactivate-1",
      campaignId: campaign.id,
    });

    expect(result.ok).toBe(true);
    expect((result as any).campaign.active).toBe(false);
  });

  it("is cross-org guarded", async () => {
    const { organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const sponsor = await createTestSponsor(event.id);
    const campaign = await createTestSponsorCampaign(sponsor.id);
    const { organizationId: otherOrgId } = await newOrganizer();

    const result = await handleDeactivateSponsorCampaign("irrelevant", otherOrgId, {
      clientId: "deactivate-forbidden",
      campaignId: campaign.id,
    });

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("FORBIDDEN");
  });

  it("is idempotent on an already-inactive campaign", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const sponsor = await createTestSponsor(event.id);
    const campaign = await createTestSponsorCampaign(sponsor.id, { active: false });

    const result = await handleDeactivateSponsorCampaign(organizer.id, organizationId, {
      clientId: "deactivate-idempotent",
      campaignId: campaign.id,
    });

    expect(result.ok).toBe(true);
    expect((result as any).campaign.active).toBe(false);
  });
});

describe("handleApproveVendor / handleRejectVendor", () => {
  async function pendingVendor(vendorStallFeeCents = 0) {
    const { user: organizer, organizationId } = await newOrganizer();
    const applicant = await createTestUser();
    const event = await createTestEvent(organizationId, undefined, "TZS", {
      vendorApplicationsOpen: true,
      vendorStallFeeCents,
    });
    const applied = await handleApplyVendor(applicant.id, {
      clientId: `vendor-pending-${event.id}`,
      eventId: event.id,
      name: "Pending Vendor",
      category: "Food",
      contactEmail: "pending@test.local",
      contactPhone: "0712345683",
    });
    if (!applied.vendor) throw new Error(`unexpected failure: ${JSON.stringify(applied)}`);
    return { organizer, organizationId, applicant, event, vendorId: applied.vendor.id };
  }

  it("approves a pending vendor and assigns booth + badge", async () => {
    const { organizer, organizationId, vendorId } = await pendingVendor();
    const result = await handleApproveVendor(organizer.id, organizationId, {
      vendorId,
      boothNumber: "A12",
      badgeCode: "VENDR-APPROVE-1",
    });
    expect(result.ok).toBe(true);
    if (!result.vendor) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.vendor.status).toBe("APPROVED");
    expect(result.vendor.boothNumber).toBe("A12");
    expect(result.vendor.badgeCode).toBe("VENDR-APPROVE-1");
  });

  it("refuses to approve a vendor on an event owned by a different organization", async () => {
    const { vendorId } = await pendingVendor();
    const { user: someoneElse, organizationId: someoneElseOrgId } = await newOrganizer();
    const result = await handleApproveVendor(someoneElse.id, someoneElseOrgId, { vendorId, badgeCode: "VENDR-X" });
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("FORBIDDEN");
  });

  it("is idempotent — approving an already-approved vendor just returns it", async () => {
    const { organizer, organizationId, vendorId } = await pendingVendor();
    await handleApproveVendor(organizer.id, organizationId, { vendorId, badgeCode: "VENDR-IDEM-1" });
    const second = await handleApproveVendor(organizer.id, organizationId, { vendorId, badgeCode: "VENDR-IDEM-2" });
    expect(second.ok).toBe(true);
    if (!second.vendor) throw new Error(`unexpected failure: ${JSON.stringify(second)}`);
    expect(second.vendor.status).toBe("APPROVED");
    // second call's badge code is ignored — already-approved vendors keep theirs
    expect(second.vendor.badgeCode).toBe("VENDR-IDEM-1");
  });

  it("rejects a pending vendor", async () => {
    const { organizer, organizationId, vendorId } = await pendingVendor();
    const result = await handleRejectVendor(organizer.id, organizationId, { vendorId });
    expect(result.ok).toBe(true);
    if (!result.vendor) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.vendor.status).toBe("REJECTED");
  });

  it("refunds a paid fee symbolically on rejection — feeStatus becomes REFUNDED", async () => {
    const { organizer, organizationId, vendorId } = await pendingVendor(5000);
    const result = await handleRejectVendor(organizer.id, organizationId, { vendorId });
    expect(result.ok).toBe(true);
    if (!result.vendor) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.vendor.feeStatus).toBe("REFUNDED");
  });

  it("refuses to reject a vendor on an event owned by a different organization", async () => {
    const { vendorId } = await pendingVendor();
    const { user: someoneElse, organizationId: someoneElseOrgId } = await newOrganizer();
    const result = await handleRejectVendor(someoneElse.id, someoneElseOrgId, { vendorId });
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("FORBIDDEN");
  });
});

describe("handleCheckInVendor", () => {
  async function approvedVendor() {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const added = await handleAddVendor(organizer.id, organizationId, {
      clientId: `vendor-checkin-${event.id}`,
      eventId: event.id,
      name: "Gate Test Vendor",
      category: "Food",
      badgeCode: `VENDR-CHECKIN-${event.id}`,
    });
    if (!added.vendor) throw new Error(`unexpected failure: ${JSON.stringify(added)}`);
    return { organizer, organizationId, event, badgeCode: added.vendor.badgeCode as string };
  }

  it("checks an approved vendor's badge in", async () => {
    const { badgeCode, organizer, organizationId } = await approvedVendor();
    const result = await handleCheckInVendor(organizer.id, organizationId, { badgeCode });
    expect(result.ok).toBe(true);
    if (!result.vendor) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
    expect(result.vendor.checkedIn).toBe(true);
  });

  it("reports already-checked-in without erroring on replay", async () => {
    const { badgeCode, organizer, organizationId } = await approvedVendor();
    await handleCheckInVendor(organizer.id, organizationId, { badgeCode });
    const second = await handleCheckInVendor(organizer.id, organizationId, { badgeCode });
    expect(second.ok).toBe(true);
    expect((second as any).alreadyCheckedIn).toBe(true);
  });

  it("returns NOT_APPROVED for a badge whose vendor was rejected after approval", async () => {
    // A badge only exists once a vendor is approved — the realistic path to
    // NOT_APPROVED is an organizer reverting that decision afterward, not a
    // badge that was never issued (that's VENDOR_NOT_FOUND instead).
    const { organizer, organizationId, vendorId } = await (async () => {
      const { user: organizer, organizationId } = await newOrganizer();
      const event = await createTestEvent(organizationId);
      const added = await handleAddVendor(organizer.id, organizationId, {
        clientId: `vendor-torevoke-${event.id}`,
        eventId: event.id,
        name: "Revoked Vendor",
        category: "Food",
        badgeCode: `VENDR-REVOKE-${event.id}`,
      });
      if (!added.vendor) throw new Error(`unexpected failure: ${JSON.stringify(added)}`);
      return { organizer, organizationId, vendorId: added.vendor.id, badgeCode: added.vendor.badgeCode };
    })();
    const rejected = await handleRejectVendor(organizer.id, organizationId, { vendorId });
    if (!rejected.vendor) throw new Error(`unexpected failure: ${JSON.stringify(rejected)}`);

    const result = await handleCheckInVendor(organizer.id, organizationId, { badgeCode: rejected.vendor.badgeCode });
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("NOT_APPROVED");
  });

  it("returns retry:true for an unknown badge code", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const result = await handleCheckInVendor(organizer.id, organizationId, { badgeCode: "VENDR-UNKNOWN" });
    expect(result.ok).toBe(false);
    expect((result as any).retry).toBe(true);
  });

  it("rejects badge check-in for a vendor belonging to a different organization", async () => {
    const { badgeCode } = await approvedVendor();
    const { user: someoneElse, organizationId: someoneElseOrgId } = await newOrganizer();
    const result = await handleCheckInVendor(someoneElse.id, someoneElseOrgId, { badgeCode });
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("FORBIDDEN");
  });
});

describe("handleProvisionCredential", () => {
  function uniqueUid() {
    return `04:${Date.now().toString(16)}:${Math.random().toString(16).slice(2, 10)}`;
  }
  function uniqueClientId() {
    return `provision-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  it("links both the wallet and an existing PAID ticket, sharing the same nfcUid", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const { event } = await createPaidOrder(organizationId, buyer.id, 100000);
    const uid = uniqueUid();

    const result: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uid,
      userId: buyer.id,
    });

    expect(result.ok).toBe(true);
    expect(result.wallet.ownerUserId).toBe(buyer.id);
    expect(result.credentials.map((c: any) => c.walletId).filter(Boolean)).toHaveLength(1);
    expect(result.credentials.map((c: any) => c.ticketId).filter(Boolean)).toHaveLength(1);

    const rows = await prisma.credential.findMany({ where: { nfcUid: uid, status: "ACTIVE" } });
    expect(rows).toHaveLength(2);
  });

  it("succeeds wallet-only when the attendee has no PAID/NEEDS_REVIEW ticket for this event", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendee = await createTestUser();
    const event = await createTestEvent(organizationId);
    const uid = uniqueUid();

    const result: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uid,
      email: attendee.email,
      name: attendee.name,
    });

    expect(result.ok).toBe(true);
    expect(result.wallet.ownerUserId).toBe(attendee.id);
    expect(result.credentials).toHaveLength(1);
    expect(result.credentials[0].walletId).toBe(result.wallet.id);

    const rows = await prisma.credential.findMany({ where: { nfcUid: uid, status: "ACTIVE" } });
    expect(rows).toHaveLength(1);
  });

  it("links the ticket's current transfer-holder, not the original buyer", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const originalBuyer = await createTestUser();
    const holder = await createTestUser();
    const { event, order } = await createPaidOrder(organizationId, originalBuyer.id, 100000);
    if (!order) throw new Error("order not found");
    await prisma.ticket.update({ where: { id: order.tickets[0].id }, data: { currentHolderUserId: holder.id } });
    const uid = uniqueUid();

    const result: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uid,
      userId: holder.id,
    });

    expect(result.ok).toBe(true);
    expect(result.wallet.ownerUserId).toBe(holder.id);
    expect(result.credentials.some((c: any) => c.ticketId === order.tickets[0].id)).toBe(true);
  });

  it("creates a real User with a working password hash for a brand-new email", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const email = `walkup-${Date.now()}@test.local`;

    const result: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uniqueUid(),
      email,
      name: "Walk-up Attendee",
    });

    expect(result.ok).toBe(true);
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: result.user.id } });
    expect(stored.passwordHash).toBeTruthy();
    expect(stored.passwordHash).not.toBe(email);
  });

  it("reuses an existing User by email rather than creating a duplicate", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const existing = await createTestUser();
    const event = await createTestEvent(organizationId);

    const result: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uniqueUid(),
      email: existing.email,
      name: "Ignored",
    });

    expect(result.ok).toBe(true);
    expect(result.user.id).toBe(existing.id);
    expect(await prisma.user.count({ where: { email: existing.email } })).toBe(1);
  });

  it("re-provisioning a NEW tag for the same attendee supersedes their old credential(s)", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendee = await createTestUser();
    const event = await createTestEvent(organizationId);

    const first: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uniqueUid(),
      userId: attendee.id,
    });
    const second: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uniqueUid(),
      userId: attendee.id,
    });

    expect(first.wallet.id).toBe(second.wallet.id); // same wallet, one per user per event
    const history = await prisma.credential.findMany({ where: { walletId: first.wallet.id }, orderBy: { createdAt: "asc" } });
    expect(history).toHaveLength(2);
    expect(history[0].status).toBe("SUPERSEDED");
    expect(history[0].supersededAt).not.toBeNull();
    expect(history[1].status).toBe("ACTIVE");
  });

  it("cross-attendee tag reuse: re-provisioning a uid previously bound to A, now for B, supersedes A's row(s) too", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendeeA = await createTestUser();
    const attendeeB = await createTestUser();
    const event = await createTestEvent(organizationId);
    const uid = uniqueUid();

    await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uid,
      userId: attendeeA.id,
    });
    const forB: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uid,
      userId: attendeeB.id,
    });

    const activeForUid = await prisma.credential.findMany({ where: { nfcUid: uid, status: "ACTIVE" } });
    expect(activeForUid).toHaveLength(1);
    expect(activeForUid[0].walletId).toBe(forB.wallet.id);
  });

  it("returns FORBIDDEN when the event belongs to a different organization", async () => {
    const { organizationId: organizationIdA } = await newOrganizer();
    const { user: organizerB, organizationId: organizationIdB } = await newOrganizer();
    const attendee = await createTestUser();
    const event = await createTestEvent(organizationIdA);

    const result: any = await handleProvisionCredential(organizerB.id, organizationIdB, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uniqueUid(),
      userId: attendee.id,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("FORBIDDEN");
  });

  // The one behavior an outbox op needs that the old Server Action never
  // did: a dropped-response retry must not supersede-then-recreate a second
  // time — see handleProvisionCredential's clientId short-circuit.
  it("replaying the same clientId returns the identical credential rows without a second supersede", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendee = await createTestUser();
    const { event } = await createPaidOrder(organizationId, attendee.id, 100000);
    const clientId = uniqueClientId();
    const payload = { clientId, eventId: event.id, nfcUid: uniqueUid(), userId: attendee.id };

    const first: any = await handleProvisionCredential(organizer.id, organizationId, payload);
    const second: any = await handleProvisionCredential(organizer.id, organizationId, payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.credentials.map((c: any) => c.id).sort()).toEqual(first.credentials.map((c: any) => c.id).sort());
    expect(second.credentials.every((c: any) => c.status === "ACTIVE")).toBe(true);

    const rows = await prisma.credential.findMany({ where: { clientId } });
    expect(rows).toHaveLength(2); // wallet-linked + ticket-linked, none superseded on replay
    expect(rows.every((r) => r.status === "ACTIVE")).toBe(true);
  });

  // Neon latency headroom, same reasoning as the group-checkout test above —
  // handleSellTickets followed by handleProvisionCredential, each its own
  // sequential transaction.
  it("Session 13: provisions a group member via ticketId, linking to the group's shared wallet without creating a User", { timeout: 120000 }, async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const lead = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 50000, quantityTotal: 10 }]);
    const tt = event.ticketTypes[0];

    const sale: any = await handleSellTickets(lead.id, {
      clientId: "group-provision-order",
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: ["GP-1"] }],
      group: { name: "The Provisioners", memberNames: ["Neo"] },
    });
    const ticketId = sale.order.tickets[0].id;
    const usersBefore = await prisma.user.count();

    const result: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uniqueUid(),
      ticketId,
    });

    expect(result.ok).toBe(true);
    expect(result.user).toBeNull();
    expect(result.groupMemberName).toBe("Neo");
    expect(result.groupName).toBe("The Provisioners");
    expect(result.wallet.id).toBe(sale.sharedWallet.id);
    expect(await prisma.user.count()).toBe(usersBefore); // no User created for the member

    const rows = await prisma.credential.findMany({ where: { organizationId, status: "ACTIVE", nfcUid: result.credentials[0].nfcUid } });
    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.walletId === sale.sharedWallet.id)).toBe(true);
    expect(rows.some((r) => r.ticketId === ticketId)).toBe(true);
  });

  it("Session 13: rejects a ticketId that isn't part of any group", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const buyer = await createTestUser();
    const { event, order } = await createPaidOrder(organizationId, buyer.id, 100000);
    if (!order) throw new Error("order not found");

    const result: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uniqueUid(),
      ticketId: order.tickets[0].id,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("NOT_A_GROUP_TICKET");
  });
});

describe("handleProvisionCredential — security hardening", () => {
  function uniqueUid() {
    return `04:${Date.now().toString(16)}:${Math.random().toString(16).slice(2, 10)}`;
  }
  function uniqueClientId() {
    return `provision-hardening-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  it("rejects a group ticket from a different event even when both events belong to the same organization", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const lead = await createTestUser();
    const eventA = await createTestEvent(organizationId);
    const eventB = await createTestEvent(organizationId);
    const tt = eventA.ticketTypes[0];

    const sale: any = await handleSellTickets(lead.id, {
      clientId: uniqueClientId(),
      eventId: eventA.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`GROUP-A-${Date.now()}`] }],
      group: { name: "Wrong Event Group", memberNames: ["Member A"] },
    });

    const result: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: eventB.id,
      nfcUid: uniqueUid(),
      ticketId: sale.order.tickets[0].id,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("TICKET_WRONG_EVENT");
    expect(await prisma.credential.count({ where: { ticketId: sale.order.tickets[0].id } })).toBe(0);
  });

  it("rejects an unpaid group ticket", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const lead = await createTestUser();
    const event = await createTestEvent(organizationId, [{ priceCents: 100000, quantityTotal: 1, quantitySold: 1 }]);
    const tt = event.ticketTypes[0];

    const sale: any = await handleSellTickets(lead.id, {
      clientId: uniqueClientId(),
      eventId: event.id,
      items: [{ ticketTypeId: tt.id, quantity: 1, codes: [`GROUP-UNPAID-${Date.now()}`] }],
      group: { name: "Unpaid Group", memberNames: ["Member A"] },
    });

    expect(sale.order.status).toBe("NEEDS_REVIEW");

    const result: any = await handleProvisionCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      nfcUid: uniqueUid(),
      ticketId: sale.order.tickets[0].id,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("ORDER_NOT_PAID");
    expect(await prisma.credential.count({ where: { ticketId: sale.order.tickets[0].id } })).toBe(0);
  });

  it("does not accept a replayed provisioning clientId from another organization", async () => {
    const { user: organizerA, organizationId: organizationIdA } = await newOrganizer();
    const { user: organizerB, organizationId: organizationIdB } = await newOrganizer();
    const attendee = await createTestUser();
    const eventA = await createTestEvent(organizationIdA);
    const eventB = await createTestEvent(organizationIdB);
    const clientId = uniqueClientId();

    const first: any = await handleProvisionCredential(organizerA.id, organizationIdA, {
      clientId,
      eventId: eventA.id,
      nfcUid: uniqueUid(),
      userId: attendee.id,
    });
    expect(first.ok).toBe(true);

    const second: any = await handleProvisionCredential(organizerB.id, organizationIdB, {
      clientId,
      eventId: eventB.id,
      nfcUid: uniqueUid(),
      userId: attendee.id,
    });

    expect(second.ok).toBe(true);
    expect(second.credentials.map((x: any) => x.id)).not.toEqual(first.credentials.map((x: any) => x.id));
  });
});

describe("handleReplaceCredential", () => {
  function uniqueUid() {
    return `04:${Date.now().toString(16)}:${Math.random().toString(16).slice(2, 10)}`;
  }
  function uniqueClientId() {
    return `replace-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  it("rejects replacement when the old UID belongs to a different event", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendee = await createTestUser();
    const eventA = await createTestEvent(organizationId);
    const eventB = await createTestEvent(organizationId);
    const walletA = await createTestWallet(eventA.id, attendee.id);
    const oldUid = uniqueUid();
    const newUid = uniqueUid();

    await prisma.credential.create({
      data: {
        organizationId,
        nfcUid: oldUid,
        walletId: walletA.id,
        code: walletA.code,
        createdByUserId: organizer.id,
        createdByName: "Organizer",
      },
    });

    const result: any = await handleReplaceCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: eventB.id,
      oldNfcUid: oldUid,
      newNfcUid: newUid,
      reason: "LOST",
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("CREDENTIAL_EVENT_MISMATCH");

    const oldRow = await prisma.credential.findFirstOrThrow({ where: { nfcUid: oldUid } });
    expect(oldRow.status).toBe("ACTIVE");
    expect(await prisma.credential.findFirst({ where: { nfcUid: newUid } })).toBeNull();
  });

  it("does not supersede an ACTIVE replacement UID belonging to another event", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendeeA = await createTestUser();
    const attendeeB = await createTestUser();
    const eventA = await createTestEvent(organizationId);
    const eventB = await createTestEvent(organizationId);
    const walletA = await createTestWallet(eventA.id, attendeeA.id);
    const walletB = await createTestWallet(eventB.id, attendeeB.id);
    const oldUid = uniqueUid();
    const newUid = uniqueUid();

    await prisma.credential.create({
      data: {
        organizationId,
        nfcUid: oldUid,
        walletId: walletA.id,
        code: walletA.code,
        createdByUserId: organizer.id,
        createdByName: "Organizer",
      },
    });
    await prisma.credential.create({
      data: {
        organizationId,
        nfcUid: newUid,
        walletId: walletB.id,
        code: walletB.code,
        createdByUserId: organizer.id,
        createdByName: "Organizer",
      },
    });

    const result: any = await handleReplaceCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: eventA.id,
      oldNfcUid: oldUid,
      newNfcUid: newUid,
      reason: "DAMAGED",
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("NEW_UID_ACTIVE_IN_OTHER_EVENT");

    const oldRow = await prisma.credential.findFirstOrThrow({ where: { nfcUid: oldUid } });
    const newRow = await prisma.credential.findFirstOrThrow({ where: { nfcUid: newUid } });
    expect(oldRow.status).toBe("ACTIVE");
    expect(newRow.status).toBe("ACTIVE");
  });

  it("scopes replacement replay idempotency to the event", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendee = await createTestUser();
    const eventA = await createTestEvent(organizationId);
    const eventB = await createTestEvent(organizationId);
    const walletA = await createTestWallet(eventA.id, attendee.id);
    const oldUid = uniqueUid();
    const newUid = uniqueUid();
    const clientId = uniqueClientId();

    await prisma.credential.create({
      data: {
        clientId: "seed-replace",
        organizationId,
        nfcUid: oldUid,
        walletId: walletA.id,
        code: walletA.code,
        createdByUserId: organizer.id,
        createdByName: "Organizer",
      },
    });

    const first: any = await handleReplaceCredential(organizer.id, organizationId, {
      clientId,
      eventId: eventA.id,
      oldNfcUid: oldUid,
      newNfcUid: newUid,
      reason: "STOLEN",
    });
    expect(first.ok).toBe(true);

    const replayWrongEvent: any = await handleReplaceCredential(organizer.id, organizationId, {
      clientId,
      eventId: eventB.id,
      oldNfcUid: oldUid,
      newNfcUid: uniqueUid(),
      reason: "STOLEN",
    });
    expect(replayWrongEvent.ok).toBe(false);
    expect(replayWrongEvent.reason).toBe("CREDENTIAL_EVENT_MISMATCH");
  });

  // Directly seeds an ACTIVE wallet-linked Credential, bypassing
  // handleProvisionCredential entirely — keeps these tests isolated from
  // that handler's own behavior, same as how other handler test files in
  // this project set up fixtures directly via prisma rather than always
  // chaining through another handler.
  async function activeWristband(organizationId: string, walletId: string, code: string, actorId: string) {
    const uid = uniqueUid();
    await prisma.credential.create({
      data: { organizationId, nfcUid: uid, walletId, code, createdByUserId: actorId, createdByName: "Organizer" },
    });
    return uid;
  }

  it("supersedes the old credential (with the reason logged) and creates a new ACTIVE one sharing the same wallet", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendee = await createTestUser();
    const event = await createTestEvent(organizationId);
    const wallet = await createTestWallet(event.id, attendee.id, { balanceCents: 50000 });
    const oldUid = await activeWristband(organizationId, wallet.id, wallet.code, organizer.id);
    const newUid = uniqueUid();

    const result: any = await handleReplaceCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      oldNfcUid: oldUid,
      newNfcUid: newUid,
      reason: "LOST",
    });

    expect(result.ok).toBe(true);
    expect(result.credentials).toHaveLength(1);
    expect(result.credentials[0].nfcUid).toBe(newUid);
    expect(result.credentials[0].walletId).toBe(wallet.id);
    expect(result.credentials[0].status).toBe("ACTIVE");
    // "Balance transferred" is the SAME wallet re-linked under a new uid —
    // no money moves, no new WalletTransaction, the balance is just still
    // there because it was never anywhere else.
    expect(result.wallet.balanceCents).toBe(50000);

    const oldRow = await prisma.credential.findFirst({ where: { nfcUid: oldUid } });
    expect(oldRow?.status).toBe("SUPERSEDED");
    expect(oldRow?.supersededReason).toBe("LOST");
    expect(oldRow?.supersededAt).not.toBeNull();
    expect(oldRow?.supersededByUserId).toBe(organizer.id);

    const newRow = await prisma.credential.findFirst({ where: { nfcUid: newUid, status: "ACTIVE" } });
    expect(newRow?.walletId).toBe(wallet.id);
  });

  it("replaying the same clientId returns the identical credential without a second supersede", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendee = await createTestUser();
    const event = await createTestEvent(organizationId);
    const wallet = await createTestWallet(event.id, attendee.id);
    const oldUid = await activeWristband(organizationId, wallet.id, wallet.code, organizer.id);
    const newUid = uniqueUid();
    const payload = {
      clientId: uniqueClientId(),
      eventId: event.id,
      oldNfcUid: oldUid,
      newNfcUid: newUid,
      reason: "DAMAGED",
    };

    const first: any = await handleReplaceCredential(organizer.id, organizationId, payload);
    const second: any = await handleReplaceCredential(organizer.id, organizationId, payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.credentials.map((c: any) => c.id)).toEqual(first.credentials.map((c: any) => c.id));

    const activeForNewUid = await prisma.credential.findMany({ where: { nfcUid: newUid, status: "ACTIVE" } });
    expect(activeForNewUid).toHaveLength(1); // replay didn't create a duplicate

    const oldRow = await prisma.credential.findFirst({ where: { nfcUid: oldUid } });
    expect(oldRow?.status).toBe("SUPERSEDED"); // still superseded exactly once
  });

  it("errors cleanly (does not throw) when the old uid has already been superseded by an earlier replacement", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const attendee = await createTestUser();
    const event = await createTestEvent(organizationId);
    const wallet = await createTestWallet(event.id, attendee.id);
    const uid1 = await activeWristband(organizationId, wallet.id, wallet.code, organizer.id);
    const uid2 = uniqueUid();

    const first: any = await handleReplaceCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      oldNfcUid: uid1,
      newNfcUid: uid2,
      reason: "LOST",
    });
    expect(first.ok).toBe(true);

    // A second, genuinely different replacement attempt against the SAME
    // now-superseded uid1 — e.g. two staff members handling the same lost-
    // wristband report at once. Must not throw, and must not touch uid2's
    // now-current credential.
    const second: any = await handleReplaceCredential(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      oldNfcUid: uid1,
      newNfcUid: uniqueUid(),
      reason: "LOST",
    });
    expect(second.ok).toBe(false);
    expect(second.reason).toBe("CREDENTIAL_NOT_FOUND");

    const stillActive = await prisma.credential.findFirst({ where: { nfcUid: uid2, status: "ACTIVE" } });
    expect(stillActive).toBeTruthy();
  });

  // Real enforcement for every outbox op's role gating lives in the
  // access-control allowlist, not inside the handler itself — same as
  // PROVISION_CREDENTIAL, which has no in-handler role check either.
  it("is blocked for GATE_CREW at the access-control allowlist", () => {
    expect(isOpAllowedForRole("GATE_CREW", "REPLACE_CREDENTIAL")).toBe(false);
    expect(isOpAllowedForRole("OWNER", "REPLACE_CREDENTIAL")).toBe(true);
    expect(isOpAllowedForRole("STAFF", "REPLACE_CREDENTIAL")).toBe(true);
  });
});

describe("handleChargeWallet — low wallet balance SMS", () => {
  // No dedicated AT_API_KEY/AT_USERNAME in the test environment, so
  // sendNotification takes its "not configured" branch and just writes a
  // NotificationLog row with status "LOGGED" — checking that row is exactly
  // how every other notification-triggering test in this file already
  // verifies a notification fired, without needing to mock the SMS provider.
  // Phone is set already-normalized (+255...), matching what real code
  // actually persists (see normalizeTanzaniaPhone in handleSellTickets) —
  // and unique per test so it can never collide with another test's own
  // NotificationLog rows in this shared, never-cleaned-up test database.
  async function approvedVendorWithWallet(balanceCents: number) {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const attendee = await createTestUser();
    const phone = `+255${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 1000)}`;
    await prisma.user.update({ where: { id: attendee.id }, data: { phone } });
    const wallet = await createTestWallet(event.id, attendee.id, { balanceCents, currency: "TZS" });
    const added = await handleAddVendor(organizer.id, organizationId, {
      clientId: `low-balance-vendor-${event.id}`,
      eventId: event.id,
      name: "Snack Stand",
      category: "Food",
      badgeCode: `LOWBAL-${event.id}`,
    });
    if (!added.vendor) throw new Error(`unexpected failure: ${JSON.stringify(added)}`);
    return { organizer, organizationId, event, wallet, vendorId: added.vendor.id as string, phone };
  }

  it("sends a low-balance SMS when a charge leaves the wallet below TZS 2,000", async () => {
    const { organizer, organizationId, event, wallet, vendorId, phone } = await approvedVendorWithWallet(250000); // TZS 2,500

    const result: any = await handleChargeWallet(organizer.id, organizationId, {
      clientId: `charge-low-${Date.now()}`,
      walletCode: wallet.code,
      vendorId,
      eventId: event.id,
      amountCents: 100000, // leaves 150000 = TZS 1,500, below the 200000 threshold
    });

    expect(result.ok).toBe(true);
    expect(result.declined).toBeFalsy();
    const logs = await prisma.notificationLog.findMany({ where: { type: "LOW_WALLET_BALANCE", recipient: phone } });
    expect(logs).toHaveLength(1);
    // Built via formatCents rather than a hardcoded literal — Node's Intl
    // currency formatting inserts a U+00A0 non-breaking space after "TZS",
    // not a plain space, which a typed-out literal would silently miss.
    expect(logs[0].body).toBe(`⚠️ Your Chaap balance is low (${formatCents(150000, "TZS")}). Top up at any station to keep spending.`);
  });

  it("does not send a low-balance SMS when the remaining balance stays at or above TZS 2,000", async () => {
    const { organizer, organizationId, event, wallet, vendorId, phone } = await approvedVendorWithWallet(500000); // TZS 5,000

    const result: any = await handleChargeWallet(organizer.id, organizationId, {
      clientId: `charge-ok-${Date.now()}`,
      walletCode: wallet.code,
      vendorId,
      eventId: event.id,
      amountCents: 100000, // leaves 400000 = TZS 4,000, still above the threshold
    });

    expect(result.ok).toBe(true);
    const logs = await prisma.notificationLog.findMany({ where: { type: "LOW_WALLET_BALANCE", recipient: phone } });
    expect(logs).toHaveLength(0);
  });

  it("does not send a low-balance SMS when the attendee has no phone on file", async () => {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const attendee = await createTestUser(); // no phone set
    const wallet = await createTestWallet(event.id, attendee.id, { balanceCents: 250000, currency: "TZS" });
    const added = await handleAddVendor(organizer.id, organizationId, {
      clientId: `low-balance-nophone-${event.id}`,
      eventId: event.id,
      name: "Snack Stand",
      category: "Food",
      badgeCode: `LOWBALNP-${event.id}`,
    });
    if (!added.vendor) throw new Error(`unexpected failure: ${JSON.stringify(added)}`);

    // Delta rather than an absolute count — this NotificationLog table is
    // shared across every test in this file (and every past run against
    // this same test database) and never cleaned up, so an absolute
    // toHaveLength(0) would be broken by any unrelated historical row.
    const before = await prisma.notificationLog.count({ where: { type: "LOW_WALLET_BALANCE" } });

    const result: any = await handleChargeWallet(organizer.id, organizationId, {
      clientId: `charge-nophone-${Date.now()}`,
      walletCode: wallet.code,
      vendorId: added.vendor.id,
      eventId: event.id,
      amountCents: 100000,
    });

    expect(result.ok).toBe(true);
    const after = await prisma.notificationLog.count({ where: { type: "LOW_WALLET_BALANCE" } });
    expect(after).toBe(before);
  });
});

describe("handleSplitPayment", () => {
  function uniqueClientId() {
    return `split-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  async function setup(balanceCents: number) {
    const { user: organizer, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const attendee = await createTestUser();
    const wallet = await createTestWallet(event.id, attendee.id, { balanceCents, currency: "TZS" });
    const added = await handleAddVendor(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      eventId: event.id,
      name: "Grill Stand",
      category: "Food",
      badgeCode: `SPLIT-${uniqueClientId()}`,
    });
    if (!added.vendor) throw new Error(`unexpected failure: ${JSON.stringify(added)}`);
    return { organizer, organizationId, event, wallet, vendorId: added.vendor.id as string };
  }

  it("succeeds with correct debit — tops up the shortfall via AirPay, then charges the full amount", async () => {
    const { organizer, organizationId, event, wallet, vendorId } = await setup(30000); // TZS 300 balance

    const result: any = await handleSplitPayment(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      walletCode: wallet.code,
      vendorId,
      eventId: event.id,
      totalAmountCents: 100000, // TZS 1,000 due
      walletContributionCents: 30000,
      topUpAmountCents: 70000, // TZS 700 shortfall
      phoneNumber: "255712345678",
      mobileNetwork: "MPESA",
      item: "Grilled maize",
    });

    expect(result.ok).toBe(true);
    expect(result.declined).toBeFalsy();
    expect(result.transaction.type).toBe("SALE");
    expect(result.transaction.status).toBe("COMPLETED");
    expect(result.transaction.amountCents).toBe(100000);
    expect(result.transaction.vendorId).toBe(vendorId);
    expect(result.topupTransaction.type).toBe("TOPUP");
    expect(result.topupTransaction.status).toBe("COMPLETED");
    expect(result.topupTransaction.amountCents).toBe(70000);
    expect(result.wallet.balanceCents).toBe(0); // 30000 + 70000 - 100000

    const fresh = await prisma.wallet.findUniqueOrThrow({ where: { id: wallet.id } });
    expect(fresh.balanceCents).toBe(0);
  });

  it("leaves the wallet untouched when AirPay declines the top-up", async () => {
    const { organizer, organizationId, event, wallet, vendorId } = await setup(30000);

    mockInitiateCharge.mockResolvedValue({ status: "FAILED", reference: "", message: "Declined by network." });

    const result: any = await handleSplitPayment(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      walletCode: wallet.code,
      vendorId,
      eventId: event.id,
      totalAmountCents: 100000,
      walletContributionCents: 30000,
      topUpAmountCents: 70000,
      phoneNumber: "255712345678",
    });

    expect(result.ok).toBe(true);
    expect(result.declined).toBe(true);
    expect(result.reason).toBe("AIRPAY_NOT_CONFIRMED");
    expect(result.transaction.status).toBe("FAILED");
    expect(result.topupTransaction).toBeNull();

    const fresh = await prisma.wallet.findUniqueOrThrow({ where: { id: wallet.id } });
    expect(fresh.balanceCents).toBe(30000); // completely untouched

    const topupRows = await prisma.walletTransaction.findMany({ where: { walletId: wallet.id, type: "TOPUP" } });
    expect(topupRows).toHaveLength(0);
  });

  // The "device is offline" branch of split payment lives entirely on the
  // client (the wallet terminal page never even calls this handler without
  // connectivity — see resolveOfflineChargeMessage in wallet-charge.ts,
  // tested directly in wallet-charge.test.ts) — nothing to exercise here.

  it("is idempotent on replay — a repeated clientId returns the same rows, not duplicates", async () => {
    const { organizer, organizationId, event, wallet, vendorId } = await setup(30000);
    const payload = {
      clientId: uniqueClientId(),
      walletCode: wallet.code,
      vendorId,
      eventId: event.id,
      totalAmountCents: 100000,
      walletContributionCents: 30000,
      topUpAmountCents: 70000,
      phoneNumber: "255712345678",
    };

    const first: any = await handleSplitPayment(organizer.id, organizationId, payload);
    const second: any = await handleSplitPayment(organizer.id, organizationId, payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.transaction.id).toBe(first.transaction.id);
    expect(second.topupTransaction.id).toBe(first.topupTransaction.id);
    expect(second.wallet.balanceCents).toBe(first.wallet.balanceCents);

    const saleRows = await prisma.walletTransaction.findMany({ where: { walletId: wallet.id, type: "SALE" } });
    const topupRows = await prisma.walletTransaction.findMany({ where: { walletId: wallet.id, type: "TOPUP" } });
    expect(saleRows).toHaveLength(1);
    expect(topupRows).toHaveLength(1);

    const fresh = await prisma.wallet.findUniqueOrThrow({ where: { id: wallet.id } });
    expect(fresh.balanceCents).toBe(0); // charged only once, not twice
  });

  it("appears in both top-up volume and vendor sales analytics", async () => {
    const { organizer, organizationId, event, wallet, vendorId } = await setup(30000);

    await handleSplitPayment(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      walletCode: wallet.code,
      vendorId,
      eventId: event.id,
      totalAmountCents: 100000,
      walletContributionCents: 30000,
      topUpAmountCents: 70000,
      phoneNumber: "255712345678",
    });

    const txs = await prisma.walletTransaction.findMany({ where: { walletId: wallet.id }, include: { vendor: true } });
    const activity = summarizeWalletActivity(txs);
    expect(activity.topupVolumeByCurrency.TZS).toBe(70000); // just the AirPay portion
    expect(activity.spendVolumeByCurrency.TZS).toBe(100000); // the full charge

    const byVendor = spendByVendor(txs);
    expect(byVendor.TZS.find((v) => v.label === "Grill Stand")?.value).toBe(100000);
  });

  it("balance alone covering it (no shortfall) charges without any AirPay top-up", async () => {
    const { organizer, organizationId, event, wallet, vendorId } = await setup(200000); // already enough

    const result: any = await handleSplitPayment(organizer.id, organizationId, {
      clientId: uniqueClientId(),
      walletCode: wallet.code,
      vendorId,
      eventId: event.id,
      totalAmountCents: 100000,
      walletContributionCents: 100000,
      topUpAmountCents: 1, // stale client math — server re-verifies and finds no shortfall
      phoneNumber: "255712345678",
    });

    expect(result.ok).toBe(true);
    expect(result.declined).toBeFalsy();
    expect(result.topupTransaction).toBeNull();
    expect(result.wallet.balanceCents).toBe(100000);
    expect(mockInitiateCharge).not.toHaveBeenCalled();
  });

  it("is blocked for GATE_CREW at the access-control allowlist", () => {
    expect(isOpAllowedForRole("GATE_CREW", "SPLIT_PAYMENT")).toBe(false);
    expect(isOpAllowedForRole("OWNER", "SPLIT_PAYMENT")).toBe(true);
    expect(isOpAllowedForRole("STAFF", "SPLIT_PAYMENT")).toBe(true);
  });
});
