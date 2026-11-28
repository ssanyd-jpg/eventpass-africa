"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { currentRotatingProof, ROTATING_QR_REFRESH_MS } from "@/lib/ticket-rotation";

// Encodes only the raw ticket code (not a URL) — keeps the payload short for
// denser, more reliable scans on low-end cameras, and means the scanner's
// checkIn(code) logic needs no changes beyond the optional ":<proof>" suffix
// below: the QR is otherwise just an alternate input feeding the same short
// code as manual entry.
//
// rotatingSecret is this ticket's own derived secret (LocalTicket.ticketSecret,
// synced down per-ticket — see ticket-rotation.ts's header comment), passed
// only when the event has rotatingQrEnabled on. When present, the QR payload
// becomes "<code>:<proof>", refreshed every ROTATING_QR_REFRESH_MS entirely
// client-side (no network round trip, so this still works offline) — a
// screenshot of it goes stale within that window. null/omitted renders the
// plain static code exactly as before this feature existed.
export default function TicketQr({
  code,
  size = 180,
  rotatingSecret = null,
}: {
  code: string;
  size?: number;
  rotatingSecret?: string | null;
}) {
  const [svg, setSvg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function render() {
      const payload = rotatingSecret ? `${code}:${await currentRotatingProof(rotatingSecret)}` : code;
      const result = await QRCode.toString(payload, { type: "svg", margin: 1, color: { dark: "#0d0d0d", light: "#f2f2f2" } });
      if (!cancelled) setSvg(result);
    }
    render();

    if (!rotatingSecret) return () => { cancelled = true; };
    const interval = setInterval(render, ROTATING_QR_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [code, rotatingSecret]);

  if (!svg) {
    return (
      <div className="aspect-square w-full animate-pulse rounded-lg bg-surface2" style={{ maxWidth: size }} />
    );
  }

  return (
    <div
      className="w-full overflow-hidden rounded-lg"
      style={{ maxWidth: size }}
      // eslint-disable-next-line react/no-danger
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
