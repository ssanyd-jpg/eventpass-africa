import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { createTestOrganization, createTestEvent, createTestUser } from "@/lib/test-fixtures";
import { getVelocityFlags } from "./purchase-velocity";

async function makeOrder(eventId: string, ticketTypeId: string, userId: string, buyerPhone: string | null, quantity = 1) {
  return prisma.order.create({
    data: {
      status: "PAID",
      totalCents: 100000 * quantity,
      userId,
      eventId,
      buyerPhone,
      items: { create: [{ ticketTypeId, quantity, unitPriceCents: 100000 }] },
    },
  });
}

describe("getVelocityFlags", () => {
  it("flags a phone number shared across multiple distinct buyer accounts", async () => {
    const org = await createTestOrganization();
    const event = await createTestEvent(org.id);
    const tt = event.ticketTypes[0];
    const phone = "+255700000001";

    const buyerA = await createTestUser();
    const buyerB = await createTestUser();
    const buyerC = await createTestUser();
    await makeOrder(event.id, tt.id, buyerA.id, phone);
    await makeOrder(event.id, tt.id, buyerB.id, phone);
    await makeOrder(event.id, tt.id, buyerC.id, phone);

    const flags = await getVelocityFlags(event.id);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ phone, distinctBuyers: 3, orderCount: 3, totalTickets: 3 });
  });

  it("does not flag the same buyer placing several separate orders on their own phone", async () => {
    const org = await createTestOrganization();
    const event = await createTestEvent(org.id);
    const tt = event.ticketTypes[0];
    const buyer = await createTestUser();
    const phone = "+255700000002";

    await makeOrder(event.id, tt.id, buyer.id, phone);
    await makeOrder(event.id, tt.id, buyer.id, phone);
    await makeOrder(event.id, tt.id, buyer.id, phone);

    expect(await getVelocityFlags(event.id)).toEqual([]);
  });

  it("ignores orders with no buyerPhone at all", async () => {
    const org = await createTestOrganization();
    const event = await createTestEvent(org.id);
    const tt = event.ticketTypes[0];
    await makeOrder(event.id, tt.id, (await createTestUser()).id, null);
    await makeOrder(event.id, tt.id, (await createTestUser()).id, null);

    expect(await getVelocityFlags(event.id)).toEqual([]);
  });

  it("excludes orders for a different event", async () => {
    const org = await createTestOrganization();
    const event = await createTestEvent(org.id);
    const otherEvent = await createTestEvent(org.id);
    const phone = "+255700000003";

    await makeOrder(event.id, event.ticketTypes[0].id, (await createTestUser()).id, phone);
    await makeOrder(otherEvent.id, otherEvent.ticketTypes[0].id, (await createTestUser()).id, phone);

    expect(await getVelocityFlags(event.id)).toEqual([]);
  });

  it("excludes orders outside the given time window", async () => {
    const org = await createTestOrganization();
    const event = await createTestEvent(org.id);
    const tt = event.ticketTypes[0];
    const phone = "+255700000004";

    const buyerA = await createTestUser();
    const buyerB = await createTestUser();
    const old = await makeOrder(event.id, tt.id, buyerA.id, phone);
    await prisma.order.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 60 * 60 * 1000) } });
    await makeOrder(event.id, tt.id, buyerB.id, phone);

    // 30-min default window — the hour-old order above falls outside it.
    expect(await getVelocityFlags(event.id)).toEqual([]);
  });
});
