import { NextResponse } from "next/server";
import { z } from "zod";
import { checkRateLimit, clientIp } from "@/lib/rate-limit";
import {
  verifyAndConsumeRecoveryCode,
  issueRecoverySession,
  RECOVERY_SESSION_TTL_MS,
  RECOVERY_COOKIE_NAME,
} from "@/lib/ticket-recovery";

const verifySchema = z.object({ identifier: z.string().min(1), code: z.string().min(1) });

// Unlike /request, this one DOES reveal the specific failure reason
// (INVALID/EXPIRED/TOO_MANY_ATTEMPTS/ALREADY_USED) — same as the "buyer-otp"
// provider's typed CredentialsSignin errors. That's fine here: by this step
// the caller has already proven they received the code (or is guessing), so
// there's no enumeration value left to protect — the anti-enumeration
// boundary is entirely at /request.
export async function POST(request: Request) {
  const ip = clientIp(request);
  const parsed = verifySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, reason: "INVALID" }, { status: 400 });

  const [identifierLimit, ipLimit] = await Promise.all([
    checkRateLimit(`ticket-recovery-verify-identifier:${parsed.data.identifier.toLowerCase()}`, {
      limit: 10,
      windowMs: 15 * 60 * 1000,
    }),
    checkRateLimit(`ticket-recovery-verify-ip:${ip}`, { limit: 10, windowMs: 15 * 60 * 1000 }),
  ]);
  if (!identifierLimit.allowed || !ipLimit.allowed) {
    return NextResponse.json({ ok: false, reason: "TOO_MANY_ATTEMPTS" }, { status: 429 });
  }

  const result = await verifyAndConsumeRecoveryCode(parsed.data.identifier, parsed.data.code);
  if (!result.ok) return NextResponse.json(result, { status: 400 });

  const rawToken = await issueRecoverySession(result.user.id);
  const response = NextResponse.json({ ok: true });
  // path "/" because this cookie needs to reach two disjoint prefixes — the
  // /find-my-ticket/results Server Component page AND the /api/ticket-recovery
  // routes — and a cookie's path can only be one ancestor prefix, whose only
  // common ancestor for those two is the root. The real security boundary
  // isn't the path scope, it's httpOnly + the short TTL + the hashed
  // server-side lookup (see TicketRecoverySession's schema comment).
  response.cookies.set(RECOVERY_COOKIE_NAME, rawToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: RECOVERY_SESSION_TTL_MS / 1000,
  });
  return response;
}
