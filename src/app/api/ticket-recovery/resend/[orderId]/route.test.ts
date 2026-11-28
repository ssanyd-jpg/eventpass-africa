import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { createTestOrganization, createTestUser, createPaidOrder } from "@/lib/test-fixtures";
import { issueRecoverySession, RECOVERY_COOKIE_NAME } from "@/lib/ticket-recovery";
import { POST } from "./route";

function requestWithCookie(token?: string) {
  return new Request("http://localhost/api/ticket-recovery/resend/x", {
    method: "POST",
    headers: token ? { cookie: `${RECOVERY_COOKIE_NAME}=${token}` } : {},
  });
}

describe("POST /api/ticket-recovery/resend/[orderId]", () => {
  it("401s with no session cookie", async () => {
    const res = await POST(requestWithCookie(), { params: Promise.resolve({ orderId: "whatever" }) });
    expect(res.status).toBe(401);
  });

  it("403s when the order belongs to a different buyer — never sends anything", async () => {
    const org = await createTestOrganization();
    const owner = await createTestUser({ email: `resend-owner-${Date.now()}@test.local` });
    const attacker = await createTestUser({ email: `resend-attacker-${Date.now()}@test.local` });
    const { order } = await createPaidOrder(org.id, owner.id, 10000);

    const attackerToken = await issueRecoverySession(attacker.id);
    const beforeCount = await prisma.notificationLog.count();
    const res = await POST(requestWithCookie(attackerToken), { params: Promise.resolve({ orderId: order!.id }) });

    expect(res.status).toBe(403);
    expect(await prisma.notificationLog.count()).toBe(beforeCount);
  });

  it("succeeds and sends a confirmation for the order's real owner", async () => {
    const org = await createTestOrganization();
    const buyer = await createTestUser({ email: `resend-owner2-${Date.now()}@test.local` });
    const { order } = await createPaidOrder(org.id, buyer.id, 10000);

    // createPaidOrder's own checkout already sent one ORDER_CONFIRMATION
    // email — assert the resend adds exactly one more, not an absolute count.
    const beforeCount = await prisma.notificationLog.count({
      where: { type: "ORDER_CONFIRMATION", channel: "EMAIL", recipient: buyer.email },
    });

    const token = await issueRecoverySession(buyer.id);
    const res = await POST(requestWithCookie(token), { params: Promise.resolve({ orderId: order!.id }) });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(
      await prisma.notificationLog.count({ where: { type: "ORDER_CONFIRMATION", channel: "EMAIL", recipient: buyer.email } })
    ).toBe(beforeCount + 1);
  });

  it("rate-limits repeated resends on the same order", async () => {
    const org = await createTestOrganization();
    const buyer = await createTestUser({ email: `resend-rl-${Date.now()}@test.local` });
    const { order } = await createPaidOrder(org.id, buyer.id, 10000);
    const token = await issueRecoverySession(buyer.id);

    for (let i = 0; i < 3; i++) {
      const res = await POST(requestWithCookie(token), { params: Promise.resolve({ orderId: order!.id }) });
      expect(res.status).toBe(200);
    }
    const fourth = await POST(requestWithCookie(token), { params: Promise.resolve({ orderId: order!.id }) });
    expect(fourth.status).toBe(429);
  });
});
