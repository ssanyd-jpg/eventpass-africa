import { prisma } from "@/lib/prisma";

// Visibility only, never an enforcement gate — a shared family phone number
// funding siblings' accounts is a completely normal false positive here.
// One person buying several tickets on their own account is already bounded
// by SELL_TICKETS's own quantity cap (max 50/line, see sync-handlers.ts);
// what this actually looks for is the same mobile-money number funding
// MULTIPLE DIFFERENT buyer accounts in a short burst — the scalper/bot
// pattern a single-account cap can't catch.
const DEFAULT_WINDOW_MS = 30 * 60 * 1000;

export interface VelocityFlag {
  phone: string;
  distinctBuyers: number;
  orderCount: number;
  totalTickets: number;
  orderIds: string[];
}

export async function getVelocityFlags(eventId: string, windowMs = DEFAULT_WINDOW_MS): Promise<VelocityFlag[]> {
  const since = new Date(Date.now() - windowMs);

  const orders = await prisma.order.findMany({
    where: { eventId, buyerPhone: { not: null }, createdAt: { gte: since } },
    select: { id: true, userId: true, buyerPhone: true, items: { select: { quantity: true } } },
  });

  const byPhone = new Map<string, { buyers: Set<string>; orderIds: string[]; totalTickets: number }>();
  for (const order of orders) {
    const phone = order.buyerPhone!;
    const entry = byPhone.get(phone) ?? { buyers: new Set(), orderIds: [], totalTickets: 0 };
    entry.buyers.add(order.userId);
    entry.orderIds.push(order.id);
    entry.totalTickets += order.items.reduce((sum, item) => sum + item.quantity, 0);
    byPhone.set(phone, entry);
  }

  return Array.from(byPhone.entries())
    .filter(([, entry]) => entry.buyers.size > 1)
    .map(([phone, entry]) => ({
      phone,
      distinctBuyers: entry.buyers.size,
      orderCount: entry.orderIds.length,
      totalTickets: entry.totalTickets,
      orderIds: entry.orderIds,
    }))
    .sort((a, b) => b.distinctBuyers - a.distinctBuyers);
}
