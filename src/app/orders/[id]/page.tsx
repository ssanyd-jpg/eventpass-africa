"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { useParams } from "next/navigation";
import Link from "next/link";
import { db } from "@/lib/db";
import OrderConfirmation from "@/components/OrderConfirmation";
import { SkeletonPage } from "@/components/Skeleton";

export default function OrderConfirmationPage() {
  const { id: rawId } = useParams<{ id: string }>();
  const id = decodeURIComponent(rawId);
  const order = useLiveQuery(async () => {
    const byId = await db.orders.get(id);
    return byId ?? (await db.orders.where("clientId").equals(id).first()) ?? null;
  }, [id]);

  if (order === undefined) {
    return <SkeletonPage maxWidth="max-w-2xl" />;
  }

  if (!order) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <p className="text-lg font-semibold">Order not found on this device.</p>
        <div className="mt-6 flex items-center justify-center gap-3">
          <Link href="/account/tickets" className="btn-secondary inline-flex">My Tickets</Link>
          <Link href="/find-my-ticket" className="btn-primary inline-flex">Find my ticket</Link>
        </div>
      </div>
    );
  }

  return <OrderConfirmation order={order} />;
}
