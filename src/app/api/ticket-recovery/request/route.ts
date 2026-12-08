import { NextResponse } from "next/server";
import { z } from "zod";
import { checkRateLimit, clientIp } from "@/lib/rate-limit";
import { requestTicketRecoveryCode } from "@/lib/ticket-recovery";

const requestSchema = z.object({ identifier: z.string().min(1) });

// Same anti-enumeration discipline as /api/vendor/magic-link/request: one
// generic response regardless of whether the identifier matches anything or
// the caller is rate-limited, so this endpoint can never be used to probe
// which phones/emails have orders.
export async function POST(request: Request) {
  const generic = NextResponse.json({ ok: true });

  const ipLimit = await checkRateLimit(`ticket-recovery-send-ip:${clientIp(request)}`, {
    limit: 5,
    windowMs: 10 * 60 * 1000,
  });
  if (!ipLimit.allowed) return generic;

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return generic;

  const identifierLimit = await checkRateLimit(`ticket-recovery-send-identifier:${parsed.data.identifier.toLowerCase()}`, {
    limit: 3,
    windowMs: 60 * 60 * 1000,
  });
  if (!identifierLimit.allowed) return generic;

  await requestTicketRecoveryCode(parsed.data.identifier);
  return generic;
}
