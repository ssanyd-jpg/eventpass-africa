import { describe, expect, it } from "vitest";
import { createTestOrganization, createTestUser, createPaidOrder } from "@/lib/test-fixtures";
import { issueRecoverySession, RECOVERY_COOKIE_NAME } from "@/lib/ticket-recovery";
import { GET } from "./route";

function requestWithCookie(token?: string) {
  return new Request("http://localhost/api/ticket-recovery/my-orders", {
    headers: token ? { cookie: `${RECOVERY_COOKIE_NAME}=${token}` } : {},
  });
}

describe("GET /api/ticket-recovery/my-orders", () => {
  it("401s with no cookie at all", async () => {
    const res = await GET(requestWithCookie());
    expect(res.status).toBe(401);
  });

  it("401s on a garbage/unknown token", async () => {
    const res = await GET(requestWithCookie("not-a-real-token"));
    expect(res.status).toBe(401);
  });

  it("returns only this buyer's own orders, never another buyer's", async () => {
    const org = await createTestOrganization();
    const buyerA = await createTestUser({ email: `my-orders-a-${Date.now()}@test.local` });
    const buyerB = await createTestUser({ email: `my-orders-b-${Date.now()}@test.local` });
    await createPaidOrder(org.id, buyerA.id, 10000);
    await createPaidOrder(org.id, buyerB.id, 20000);

    const token = await issueRecoverySession(buyerA.id);
    const res = await GET(requestWithCookie(token));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.orders).toHaveLength(1);
    expect(body.orders[0].userId).toBe(buyerA.id);
  });
});
