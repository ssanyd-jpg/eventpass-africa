import { NextResponse } from "next/server";
import { endRecoverySession, readRecoveryCookie, RECOVERY_COOKIE_NAME } from "@/lib/ticket-recovery";

export async function POST(request: Request) {
  const token = readRecoveryCookie(request);
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(RECOVERY_COOKIE_NAME);
  if (token) await endRecoverySession(token);
  return response;
}
