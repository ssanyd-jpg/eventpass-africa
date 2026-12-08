"use client";

import { useState } from "react";

export default function ResendButton({ orderId }: { orderId: string }) {
  const [state, setState] = useState<"idle" | "sending" | "sent" | "error">("idle");

  return (
    <button
      type="button"
      disabled={state === "sending" || state === "sent"}
      className="btn-secondary !py-1.5 text-xs"
      onClick={async () => {
        setState("sending");
        try {
          const res = await fetch(`/api/ticket-recovery/resend/${orderId}`, { method: "POST" });
          const data = await res.json();
          setState(data.ok ? "sent" : "error");
        } catch {
          setState("error");
        }
      }}
    >
      {state === "sending" ? "Sending…" : state === "sent" ? "Sent!" : state === "error" ? "Couldn't send — retry" : "Resend to my email/phone"}
    </button>
  );
}
