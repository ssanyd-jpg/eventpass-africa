import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { createTestOrganization, createTestUser, createPaidOrder } from "@/lib/test-fixtures";
import { POST } from "./route";

let ipCounter = 0;
function requestFor(identifier: string) {
  ipCounter += 1;
  return new Request("http://localhost/api/ticket-recovery/request", {
    method: "POST",
    headers: { "x-forwarded-for": `10.0.1.${ipCounter}` },
    body: JSON.stringify({ identifier }),
  });
}

describe("POST /api/ticket-recovery/request — anti-enumeration", () => {
  it("returns the identical {ok:true} shape whether or not the identifier has any orders", async () => {
    const org = await createTestOrganization();
    const buyer = await createTestUser({ email: `recovery-route-${Date.now()}@test.local` });
    await createPaidOrder(org.id, buyer.id, 10000);

    const realMatch = await POST(requestFor(buyer.email));
    const noMatch = await POST(requestFor(`no-such-user-${Date.now()}@test.local`));

    expect(realMatch.status).toBe(200);
    expect(noMatch.status).toBe(200);
    expect(await realMatch.json()).toEqual({ ok: true });
    expect(await noMatch.json()).toEqual({ ok: true });

    // ...but only the real match actually sent anything.
    expect(await prisma.notificationLog.count({ where: { type: "TICKET_RECOVERY_CODE", recipient: buyer.email } })).toBe(1);
  });

  it("per-identifier rate limit: stops sending after 3 requests/hour while the response stays generic", async () => {
    const org = await createTestOrganization();
    const buyer = await createTestUser({ email: `recovery-rl-${Date.now()}@test.local` });
    await createPaidOrder(org.id, buyer.id, 10000);

    // Each call needs its own code (requestTicketRecoveryCode's own 60s
    // cooldown would otherwise suppress the 2nd/3rd sends before the rate
    // limit is even reached) — consume the prior code first.
    for (let i = 0; i < 3; i++) {
      const res = await POST(requestFor(buyer.email));
      expect(res.status).toBe(200);
      const log = await prisma.notificationLog.findFirst({
        where: { type: "TICKET_RECOVERY_CODE", recipient: buyer.email },
        orderBy: { createdAt: "desc" },
      });
      const code = log?.body.match(/\d{6}/)?.[0];
      if (code) {
        await prisma.ticketRecoveryCode.updateMany({
          where: { identifier: buyer.email },
          data: { consumedAt: new Date() },
        });
      }
    }
    expect(await prisma.notificationLog.count({ where: { type: "TICKET_RECOVERY_CODE", recipient: buyer.email } })).toBe(3);

    const fourth = await POST(requestFor(buyer.email));
    expect(fourth.status).toBe(200);
    expect(await fourth.json()).toEqual({ ok: true });
    expect(await prisma.notificationLog.count({ where: { type: "TICKET_RECOVERY_CODE", recipient: buyer.email } })).toBe(3);
  });
});
