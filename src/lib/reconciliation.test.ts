import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import {
  createTestUser,
  createTestOrganization,
  addMembership,
  createTestEvent,
  createTestVendor,
  createTestWallet,
} from "@/lib/test-fixtures";
import { handleSellTickets, handleChargeWallet } from "@/lib/sync-handlers";
import {
  computeVariance,
  classifyVariance,
  getReconciliationData,
  getOperatorFloat,
  saveFloatDeclarationCore,
  buildReconciliationCsvSections,
  MINOR_VARIANCE_THRESHOLD_CENTS,
} from "@/lib/reconciliation";

// handleSellTickets' AIRPAY_ONLINE path charges through
// getActivePaymentProvider() — mocked here for the same reason
// sync-handlers.test.ts/wallet-handlers.test.ts mock it: without this, a
// real AIRPAY_* credential set in .env makes isConfigured() resolve the
// real airpayProvider instead of the simulator this file's own comment
// below assumes, and the test attempts an actual network call to Airpay's
// production OAuth endpoint.
const { mockInitiateCharge } = vi.hoisted(() => ({ mockInitiateCharge: vi.fn() }));
vi.mock("@/lib/payments", () => ({
  getActivePaymentProvider: () => ({
    name: "MOCK",
    isConfigured: () => true,
    initiateCharge: mockInitiateCharge,
  }),
}));

beforeEach(() => {
  mockInitiateCharge.mockReset();
  mockInitiateCharge.mockResolvedValue({ status: "PAID", reference: "MOCK-REF" });
});

let seq = 0;
const uid = (p: string) => `${p}-${Date.now()}-${++seq}`;

// Neon connection-pool drain — several tests in this file chain multiple
// heavy sequential Prisma transactions (cashSale/handleSellTickets/
// handleChargeWallet each open their own), and under vitest's parallel
// workers this file has been observed contributing to pool exhaustion that
// surfaces as timeouts elsewhere in the suite. A short pause between tests
// gives Neon's pooler room to release connections before the next test's
// setup starts.
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 500));
});

async function newOrganizer() {
  const user = await createTestUser();
  const organization = await createTestOrganization();
  await addMembership(organization.id, user.id, "OWNER");
  return { user, organizationId: organization.id };
}

// A cash (OFFLINE_DEFERRED) door sale recorded by `operatorId` — one ticket
// at the event's default 200000-cent price.
async function cashSale(operatorId: string, event: { id: string; ticketTypes: { id: string }[] }) {
  return handleSellTickets(operatorId, {
    clientId: uid("cash-order"),
    eventId: event.id,
    items: [{ ticketTypeId: event.ticketTypes[0].id, quantity: 1, codes: [uid("code")] }],
    paymentMethod: "OFFLINE_DEFERRED",
  });
}

describe("computeVariance / classifyVariance", () => {
  it("is BALANCED only at exactly zero variance", () => {
    expect(computeVariance(100_000, 100_000)).toBe(0);
    expect(classifyVariance(0)).toBe("BALANCED");
  });

  it("is MINOR_VARIANCE for a non-zero variance under the TZS 5,000 threshold, either direction", () => {
    expect(classifyVariance(computeVariance(600_000, 550_000))).toBe("MINOR_VARIANCE"); // +50,000 short
    expect(classifyVariance(computeVariance(100_000, 150_000))).toBe("MINOR_VARIANCE"); // -50,000 over
    expect(classifyVariance(MINOR_VARIANCE_THRESHOLD_CENTS - 1)).toBe("MINOR_VARIANCE");
  });

  it("is INVESTIGATE at or over the threshold", () => {
    expect(classifyVariance(MINOR_VARIANCE_THRESHOLD_CENTS)).toBe("INVESTIGATE");
    expect(classifyVariance(computeVariance(1_000_000, 400_000))).toBe("INVESTIGATE"); // +600,000 short
    expect(classifyVariance(-MINOR_VARIANCE_THRESHOLD_CENTS)).toBe("INVESTIGATE");
  });
});

describe("saveFloatDeclarationCore", () => {
  it("saves a declaration with the recomputed system total, variance and status", async () => {
    const { user: organiser, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const operator = await createTestUser({ name: "Cash Op" });
    await cashSale(operator.id, event);
    await cashSale(operator.id, event); // system total = 400,000

    const result = await saveFloatDeclarationCore({
      eventId: event.id,
      operatorId: operator.id,
      declaredAmountCents: 398_000,
      declaredByUserId: organiser.id,
    });
    expect(result.systemTotalCents).toBe(400_000);
    expect(result.varianceCents).toBe(2_000);
    expect(result.status).toBe("MINOR_VARIANCE");

    const row = await prisma.floatDeclaration.findUniqueOrThrow({
      where: { eventId_operatorId: { eventId: event.id, operatorId: operator.id } },
    });
    expect(row.declaredAmountCents).toBe(398_000);
    expect(row.varianceCents).toBe(2_000);
    expect(row.status).toBe("MINOR_VARIANCE");
    expect(row.declaredByUserId).toBe(organiser.id);
  });

  it("is idempotent — re-declaring updates the same row rather than creating a second", async () => {
    const { user: organiser, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const operator = await createTestUser();
    await cashSale(operator.id, event); // system total = 200,000

    await saveFloatDeclarationCore({ eventId: event.id, operatorId: operator.id, declaredAmountCents: 100_000, declaredByUserId: organiser.id });
    const second = await saveFloatDeclarationCore({ eventId: event.id, operatorId: operator.id, declaredAmountCents: 200_000, declaredByUserId: organiser.id });

    expect(second.varianceCents).toBe(0);
    expect(second.status).toBe("BALANCED");
    const rows = await prisma.floatDeclaration.findMany({ where: { eventId: event.id, operatorId: operator.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].declaredAmountCents).toBe(200_000);
  });
});

describe("getReconciliationData", () => {
  // Neon cold-start/latency headroom — this test chains a cash sale, a
  // digital sale, a wallet creation and a wallet charge, each its own
  // sequential Prisma transaction, which has been observed timing out at
  // the default 60s under sustained load; 120s gives it room without
  // masking a genuine hang (see vitest.global-setup.ts's own warm-up-query
  // comment, which explains why Neon's compute can add several seconds of
  // cold-start latency to the first real query against it).
  it("summarises revenue by payment method, wallet balance, vendor sales, ticket-bundled credit and breakage", { timeout: 120000 }, async () => {
    const { user: buyer, organizationId } = await newOrganizer();
    // A second ticket type bundling wallet credit, bought by a third user —
    // kept off ticketTypes[0] (which cashSale/the digital sale below use)
    // and off buyer.id specifically, so the auto-created credit wallet below
    // never collides with the createTestWallet call further down for buyer.
    const event = await createTestEvent(organizationId, [
      { priceCents: 200000, quantityTotal: 10 },
      { priceCents: 50000, quantityTotal: 10, includedCreditCents: 5000 },
    ]);
    const operator = await createTestUser();
    const creditBuyer = await createTestUser();

    await cashSale(operator.id, event); // OFFLINE_DEFERRED, 200,000
    // A digital (AIRPAY_ONLINE) sale — mocked provider above resolves it PAID.
    await handleSellTickets(buyer.id, {
      clientId: uid("digital-order"),
      eventId: event.id,
      items: [{ ticketTypeId: event.ticketTypes[0].id, quantity: 1, codes: [uid("code")] }],
      paymentMethod: "AIRPAY_ONLINE",
      phoneNumber: "0712345678",
    });
    // Instant-PAID purchase of the credit-bundled ticket type, by a separate
    // buyer — issues 5,000 of ticket-bundled credit into its own new wallet.
    await handleSellTickets(creditBuyer.id, {
      clientId: uid("credit-order"),
      eventId: event.id,
      items: [{ ticketTypeId: event.ticketTypes[1].id, quantity: 1, codes: [uid("code")] }],
    });

    const wallet = await createTestWallet(event.id, buyer.id, { balanceCents: 30_000 });
    const vendor = await createTestVendor(event.id);
    await handleChargeWallet(buyer.id, organizationId, {
      clientId: uid("charge"),
      walletCode: wallet.code,
      vendorId: vendor.id,
      eventId: event.id,
      amountCents: 12_000,
    });

    const data = await getReconciliationData(event.id);
    expect(data).not.toBeNull();
    expect(data!.summary.cashTicketRevenueCents).toBe(200_000);
    expect(data!.summary.digitalTicketRevenueCents).toBe(200_000);
    // Cash (200,000) + digital (200,000) + the credit-bundled purchase (50,000).
    expect(data!.summary.totalTicketRevenueCents).toBe(450_000);
    // buyer's wallet started at 30,000, charged 12,000 → 18,000 unspent, plus
    // creditBuyer's auto-created wallet holding its untouched 5,000 credit.
    expect(data!.summary.unspentWalletBalanceCents).toBe(23_000);
    expect(data!.summary.vendorSalesCents).toBe(12_000);
    // The one instant-PAID purchase of the credit-bundled ticket type.
    expect(data!.summary.ticketCreditIssuedCents).toBe(5_000);
    // wallet was just touched, so nothing is >90 days stale
    expect(data!.summary.netBreakageCents).toBe(0);
  });

  it("flags every cash operator with no FloatDeclaration as unreconciled, and clears them as they are declared", async () => {
    const { user: organiser, organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId);
    const opA = await createTestUser({ name: "Op A" });
    const opB = await createTestUser({ name: "Op B" });
    await cashSale(opA.id, event);
    await cashSale(opB.id, event);

    const before = await getReconciliationData(event.id);
    expect(before!.operators).toHaveLength(2);
    expect(before!.unreconciledOperatorCount).toBe(2);

    await saveFloatDeclarationCore({ eventId: event.id, operatorId: opA.id, declaredAmountCents: 200_000, declaredByUserId: organiser.id });

    const after = await getReconciliationData(event.id);
    expect(after!.unreconciledOperatorCount).toBe(1);
    expect(after!.operators.find((o) => o.operatorId === opA.id)!.declaration).not.toBeNull();
    expect(after!.operators.find((o) => o.operatorId === opB.id)!.declaration).toBeNull();
  });
});

describe("getOperatorFloat", () => {
  // Neon latency headroom, same reasoning as the getReconciliationData test
  // above — three sequential cashSale calls, each its own transaction.
  it("reflects only the requested operator's own cash orders, never another operator's on the same event", { timeout: 120000 }, async () => {
    const { organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId, [{ priceCents: 200_000, quantityTotal: 20 }]);
    const opA = await createTestUser({ name: "Op A" });
    const opB = await createTestUser({ name: "Op B" });
    await cashSale(opA.id, event);
    await cashSale(opA.id, event);
    await cashSale(opB.id, event);

    const floatA = await getOperatorFloat(event.id, opA.id);
    expect(floatA!.cashTransactionCount).toBe(2);
    expect(floatA!.systemTotalCents).toBe(400_000);
    expect(floatA!.averageCents).toBe(200_000);

    const floatB = await getOperatorFloat(event.id, opB.id);
    expect(floatB!.cashTransactionCount).toBe(1);
    expect(floatB!.systemTotalCents).toBe(200_000);
  });
});

describe("buildReconciliationCsvSections", () => {
  it("returns a summary section and a per-operator section with one row per operator", async () => {
    const { organizationId } = await newOrganizer();
    const event = await createTestEvent(organizationId, [{ priceCents: 200_000, quantityTotal: 20 }]);
    const opA = await createTestUser({ name: "Op A" });
    const opB = await createTestUser({ name: "Op B" });
    await cashSale(opA.id, event);
    await cashSale(opB.id, event);

    const data = await getReconciliationData(event.id);
    const sections = buildReconciliationCsvSections(data!);

    expect(sections).toHaveLength(2);
    expect(sections[0].headers).toEqual(["Metric", "Amount (Major Units)", "Amount (Formatted)"]);
    expect(sections[0].rows).toHaveLength(6); // the 6 summary metrics
    expect(sections[1].headers).toEqual([
      "Operator",
      "Operator ID",
      "Cash transactions",
      "System total (Major Units)",
      "Average top-up (Major Units)",
      "Declared float (Major Units)",
      "Variance (Major Units)",
      "Status",
    ]);
    expect(sections[1].rows).toHaveLength(2); // one per operator
  });
});
