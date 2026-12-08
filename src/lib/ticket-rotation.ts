// Additive freshness proof for the in-app ticket QR (TicketQr.tsx), gated
// per-event by Event.rotatingQrEnabled. A static ticket code (manual entry,
// the emailed/PDF QR) is unaffected — handleCheckIn only ever checks a
// rotating proof when one is actually present in the scan payload, so this
// never replaces or narrows what already works.
//
// Scheme: ticketSecret = HMAC(TICKET_QR_ROTATION_SECRET, ticket.id), derived
// server-side and handed down once per ticket in the sync-pull payload
// (src/app/api/sync/pull/route.ts) — to the buyer (to render a rotating QR
// offline, no per-refresh network round trip) and, via the same org-wide
// myOrders query gate-scanning devices already receive every ticket row
// through, to scanning devices (to verify a rotating proof offline). Neither
// side ever holds TICKET_QR_ROTATION_SECRET itself — a buyer's device can
// only ever produce codes for its own ticket(s), and a compromised scanning
// device can only forge codes for tickets it already had legitimate
// visibility into, not the whole platform.
//
// Built on the Web Crypto API (globalThis.crypto.subtle), not Node's
// "crypto" module — deliberately, so this one implementation works
// unmodified both server-side (Node 19+ exposes the same global) and
// client-side (TicketQr.tsx runs this exact code in the browser). Every
// export here is therefore async, including the parts only the server uses.
const ROTATION_WINDOW_MS = 45_000;
// Tolerance of 1 window on either side absorbs clock skew between the
// buyer's device and the server/scanner, plus the moment a code visibly
// flips over mid-scan.
const WINDOW_TOLERANCE = 1;

const textEncoder = new TextEncoder();

async function hmacSha256Hex(keyBytes: BufferSource, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, textEncoder.encode(message));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function isTicketRotationConfigured(): boolean {
  return !!process.env.TICKET_QR_ROTATION_SECRET;
}

// Server-only (reads the master secret from env) — never called client-side.
export async function deriveTicketSecret(ticketId: string): Promise<string> {
  const masterSecret = process.env.TICKET_QR_ROTATION_SECRET;
  if (!masterSecret) {
    throw new Error("TICKET_QR_ROTATION_SECRET is not set on this deployment.");
  }
  return hmacSha256Hex(textEncoder.encode(masterSecret), ticketId);
}

async function proofForWindow(ticketSecret: string, windowIndex: number): Promise<string> {
  const full = await hmacSha256Hex(textEncoder.encode(ticketSecret), String(windowIndex));
  return full.slice(0, 8);
}

function currentWindowIndex(): number {
  return Math.floor(Date.now() / ROTATION_WINDOW_MS);
}

// Callable both server-side (verifying a scan) and client-side (rendering
// the live QR) — given only a ticket's own derived secret, never the master.
export async function currentRotatingProof(ticketSecret: string): Promise<string> {
  return proofForWindow(ticketSecret, currentWindowIndex());
}

export async function verifyRotatingProof(ticketSecret: string, proof: string): Promise<boolean> {
  const current = currentWindowIndex();
  for (let offset = -WINDOW_TOLERANCE; offset <= WINDOW_TOLERANCE; offset++) {
    if ((await proofForWindow(ticketSecret, current + offset)) === proof) return true;
  }
  return false;
}

// Splits a scanned QR payload into its static code and optional rotating
// proof. The in-app QR encodes "<code>:<proof>"; manual entry and the
// emailed/PDF QR are always a bare code with no colon, which this returns
// unchanged with proof: null — handleCheckIn's existing verification is the
// only thing that runs for those, exactly as before this feature existed.
export function parseScannedTicketCode(raw: string): { code: string; proof: string | null } {
  const separatorIndex = raw.indexOf(":");
  if (separatorIndex === -1) return { code: raw, proof: null };
  return { code: raw.slice(0, separatorIndex), proof: raw.slice(separatorIndex + 1) };
}

export const ROTATING_QR_REFRESH_MS = ROTATION_WINDOW_MS;
