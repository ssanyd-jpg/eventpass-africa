import { describe, expect, it, afterEach } from "vitest";
import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { createTestEvent, createTestOrganization, createTestUser, createPaidOrder } from "@/lib/test-fixtures";
import { handleSellTickets } from "@/lib/sync-handlers";
import { normalizeTanzaniaPhone } from "@/lib/sms";
import {
  requestTicketRecoveryCode,
  verifyAndConsumeRecoveryCode,
  issueRecoverySession,
  resolveRecoverySession,
  endRecoverySession,
  resendOrderConfirmation,
  RECOVERY_CODE_MAX_ATTEMPTS,
} from "@/lib/ticket-recovery";

afterEach(async () => {
  // Same Neon connection-pool drain as phone-otp.test.ts/ticket-pool.test.ts.
  await new Promise((resolve) => setTimeout(resolve, 500));
});

function testPhone() {
  return `07${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
}

function testEmail() {
  return `recovery-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}@test.local`;
}

// createTestUser's overrides don't include phone (it's not part of its
// Partial<{name,email,role}> shape) — set it separately, same pattern
// phone-otp.test.ts uses for its own "existing phone-only account" fixture.
async function createTestUserWithPhone(phone: string) {
  const user = await createTestUser();
  return prisma.user.update({ where: { id: user.id }, data: { phone } });
}

async function codeFromNotificationLog(recipient: string): Promise<string> {
  const log = await prisma.notificationLog.findFirst({
    where: { type: "TICKET_RECOVERY_CODE", recipient },
    orderBy: { createdAt: "desc" },
  });
  const match = log?.body.match(/\d{6}/);
  if (!match) throw new Error(`No 6-digit code found in NotificationLog for ${recipient}: ${log?.body}`);
  return match[0];
}

describe("requestTicketRecoveryCode", () => {
  it("sends a code when the identifier's User has at least one order", async () => {
    const org = await createTestOrganization();
    const buyer = await createTestUserWithPhone(normalizeTanzaniaPhone(testPhone()));
    await createPaidOrder(org.id, buyer.id, 10000);

    const result = await requestTicketRecoveryCode(buyer.phone!);
    expect(result).toEqual({ ok: true });

    const row = await prisma.ticketRecoveryCode.findFirst({ where: { identifier: buyer.phone! } });
    expect(row).toBeTruthy();
    expect(row!.channel).toBe("SMS");
    const code = await codeFromNotificationLog(buyer.phone!);
    expect(row!.codeHash).not.toBe(code);
    expect(row!.codeHash).toHaveLength(64);
  });

  it("sends an EMAIL-channel code for an email identifier", async () => {
    const org = await createTestOrganization();
    const email = testEmail();
    const buyer = await createTestUser({ email });
    await createPaidOrder(org.id, buyer.id, 10000);

    const result = await requestTicketRecoveryCode(email);
    expect(result).toEqual({ ok: true });

    const row = await prisma.ticketRecoveryCode.findFirst({ where: { identifier: email } });
    expect(row?.channel).toBe("EMAIL");
    expect(await prisma.notificationLog.count({ where: { type: "TICKET_RECOVERY_CODE", recipient: email } })).toBe(1);
  });

  it("still returns {ok:true} but sends nothing for a User with zero orders", async () => {
    const buyer = await createTestUserWithPhone(normalizeTanzaniaPhone(testPhone()));

    const result = await requestTicketRecoveryCode(buyer.phone!);
    expect(result).toEqual({ ok: true });
    expect(await prisma.ticketRecoveryCode.count({ where: { identifier: buyer.phone! } })).toBe(0);
    expect(await prisma.notificationLog.count({ where: { recipient: buyer.phone! } })).toBe(0);
  });

  it("still returns {ok:true} but sends nothing for an identifier with no matching User at all", async () => {
    const phone = normalizeTanzaniaPhone(testPhone());
    const result = await requestTicketRecoveryCode(phone);
    expect(result).toEqual({ ok: true });
    expect(await prisma.ticketRecoveryCode.count({ where: { identifier: phone } })).toBe(0);
  });

  it("enforces a resend cooldown", async () => {
    const org = await createTestOrganization();
    const buyer = await createTestUserWithPhone(normalizeTanzaniaPhone(testPhone()));
    await createPaidOrder(org.id, buyer.id, 10000);

    const first = await requestTicketRecoveryCode(buyer.phone!);
    expect(first).toEqual({ ok: true });
    const second = await requestTicketRecoveryCode(buyer.phone!);
    expect(second).toEqual({ ok: false, reason: "COOLDOWN" });

    // Filtered by type — createPaidOrder's own checkout already sent this
    // same phone an unrelated ORDER_CONFIRMATION WhatsApp message.
    expect(
      await prisma.notificationLog.count({ where: { type: "TICKET_RECOVERY_CODE", recipient: buyer.phone! } })
    ).toBe(1);
  });
});

describe("verifyAndConsumeRecoveryCode", () => {
  async function setUp() {
    const org = await createTestOrganization();
    const buyer = await createTestUserWithPhone(normalizeTanzaniaPhone(testPhone()));
    await createPaidOrder(org.id, buyer.id, 10000);
    await requestTicketRecoveryCode(buyer.phone!);
    const code = await codeFromNotificationLog(buyer.phone!);
    return { buyer, code };
  }

  it("accepts the right code and resolves the matching User", async () => {
    const { buyer, code } = await setUp();
    const result = await verifyAndConsumeRecoveryCode(buyer.phone!, code);
    expect(result).toEqual({ ok: true, user: { id: buyer.id } });
  });

  it("rejects a wrong code and increments attempts", async () => {
    const { buyer } = await setUp();
    const result = await verifyAndConsumeRecoveryCode(buyer.phone!, "000000");
    expect(result).toEqual({ ok: false, reason: "INVALID" });

    const row = await prisma.ticketRecoveryCode.findFirst({ where: { identifier: buyer.phone! } });
    expect(row!.attempts).toBe(1);
  });

  it("locks out after RECOVERY_CODE_MAX_ATTEMPTS wrong guesses, even with the right code next", async () => {
    const { buyer, code } = await setUp();
    for (let i = 0; i < RECOVERY_CODE_MAX_ATTEMPTS; i++) {
      await verifyAndConsumeRecoveryCode(buyer.phone!, "000000");
    }
    const result = await verifyAndConsumeRecoveryCode(buyer.phone!, code);
    expect(result).toEqual({ ok: false, reason: "TOO_MANY_ATTEMPTS" });
  });

  it("rejects an expired code", async () => {
    const { buyer, code } = await setUp();
    await prisma.ticketRecoveryCode.updateMany({
      where: { identifier: buyer.phone! },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const result = await verifyAndConsumeRecoveryCode(buyer.phone!, code);
    expect(result).toEqual({ ok: false, reason: "EXPIRED" });
  });

  it("never lets the same code verify twice, reporting ALREADY_USED", async () => {
    const { buyer, code } = await setUp();
    const first = await verifyAndConsumeRecoveryCode(buyer.phone!, code);
    expect(first.ok).toBe(true);
    const second = await verifyAndConsumeRecoveryCode(buyer.phone!, code);
    expect(second).toEqual({ ok: false, reason: "ALREADY_USED" });
  });

  it("rejects when no code was ever requested for this identifier", async () => {
    const result = await verifyAndConsumeRecoveryCode(normalizeTanzaniaPhone(testPhone()), "123456");
    expect(result).toEqual({ ok: false, reason: "INVALID" });
  });
});

describe("issueRecoverySession / resolveRecoverySession", () => {
  it("round-trips a token to the correct userId", async () => {
    const buyer = await createTestUser();
    const token = await issueRecoverySession(buyer.id);
    const resolved = await resolveRecoverySession(token);
    expect(resolved).toEqual({ userId: buyer.id });
  });

  it("resolving does not consume the session — it can be read repeatedly", async () => {
    const buyer = await createTestUser();
    const token = await issueRecoverySession(buyer.id);
    await resolveRecoverySession(token);
    const resolvedAgain = await resolveRecoverySession(token);
    expect(resolvedAgain).toEqual({ userId: buyer.id });
  });

  it("returns null for an expired session", async () => {
    const buyer = await createTestUser();
    const token = await issueRecoverySession(buyer.id);
    const hash = createHash("sha256").update(token).digest("hex");
    await prisma.ticketRecoverySession.updateMany({
      where: { tokenHash: hash },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await resolveRecoverySession(token)).toBeNull();
  });

  it("returns null for a garbage token", async () => {
    expect(await resolveRecoverySession("not-a-real-token")).toBeNull();
  });

  it("endRecoverySession makes the token stop resolving", async () => {
    const buyer = await createTestUser();
    const token = await issueRecoverySession(buyer.id);
    await endRecoverySession(token);
    expect(await resolveRecoverySession(token)).toBeNull();
  });
});

describe("resendOrderConfirmation", () => {
  it("sends ORDER_CONFIRMATION for a general ticket order", async () => {
    const org = await createTestOrganization();
    const buyer = await createTestUser({ email: testEmail() });
    const { order } = await createPaidOrder(org.id, buyer.id, 10000);

    await resendOrderConfirmation(order!.id);

    const log = await prisma.notificationLog.findFirst({
      where: { type: "ORDER_CONFIRMATION", channel: "EMAIL", recipient: buyer.email },
      orderBy: { createdAt: "desc" },
    });
    expect(log).toBeTruthy();
  });

  it("sends EXHIBITOR_BOOKING_CONFIRMATION for an exhibitor-space order", async () => {
    const org = await createTestOrganization();
    const buyer = await createTestUser({ email: testEmail() });
    const event = await createTestEvent(org.id, [
      { priceCents: 500000, quantityTotal: 5, kind: "EXHIBITOR_SPACE", exhibitorZone: "Food Court" },
    ]);
    const space = event.ticketTypes[0];
    const sellResult = await handleSellTickets(buyer.id, {
      clientId: `test-order-${Date.now()}`,
      eventId: event.id,
      items: [{ ticketTypeId: space.id, quantity: 1, codes: [`test-code-${Date.now()}`] }],
    });
    expect(sellResult.ok).toBe(true);

    await resendOrderConfirmation(sellResult.order!.id);

    const log = await prisma.notificationLog.findFirst({
      where: { type: "EXHIBITOR_BOOKING_CONFIRMATION", channel: "EMAIL", recipient: buyer.email },
      orderBy: { createdAt: "desc" },
    });
    expect(log).toBeTruthy();
  });
});
