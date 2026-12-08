"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAppSession } from "@/lib/use-app-session";
import { useTranslation } from "@/lib/use-translation";

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

const MAX_HISTORY_TURNS = 20;

function eventSlugFromPathname(pathname: string | null): string | undefined {
  const match = pathname?.match(/^\/events\/([^/]+)/);
  return match?.[1];
}

export default function ChatWidget() {
  const pathname = usePathname();
  const { user } = useAppSession();
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [showContact, setShowContact] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages, open]);

  async function send() {
    const message = input.trim();
    if (!message || sending) return;

    const history = messages.slice(-MAX_HISTORY_TURNS);
    setMessages((prev) => [...prev, { role: "user", content: message }]);
    setInput("");
    setSending(true);
    setShowContact(false);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, history, eventSlug: eventSlugFromPathname(pathname) }),
      });
      const data = await res.json().catch(() => null);
      const reply = typeof data?.reply === "string" ? data.reply : t("chat.errorGeneric");
      setMessages((prev) => [...prev, { role: "assistant", content: reply }]);
      if (!res.ok || data?.ok === false) setShowContact(true);
    } catch {
      setMessages((prev) => [...prev, { role: "assistant", content: t("chat.errorGeneric") }]);
      setShowContact(true);
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      {open && (
        <div
          role="dialog"
          aria-label={t("chat.heading")}
          className="fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+8.5rem)] z-40 flex max-h-[60vh] flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-lg shadow-black/40 md:inset-x-auto md:bottom-20 md:right-4 md:w-80"
        >
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <p className="font-semibold">{t("chat.heading")}</p>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close"
              className="flex h-7 w-7 items-center justify-center rounded-full text-muted hover:bg-surface2 hover:text-foreground"
            >
              ✕
            </button>
          </div>

          <div ref={listRef} className="flex-1 space-y-2 overflow-y-auto p-3">
            {messages.length === 0 && (
              <p className="text-sm text-muted">{t("chat.placeholder")}</p>
            )}
            {messages.map((m, i) => (
              <div
                key={i}
                className={`max-w-[85%] rounded-xl px-3 py-2 text-sm ${
                  m.role === "user" ? "ml-auto bg-accent text-background" : "bg-surface2 text-foreground"
                }`}
              >
                {m.content}
              </div>
            ))}
            {sending && <div className="max-w-[85%] rounded-xl bg-surface2 px-3 py-2 text-sm text-muted">{t("chat.thinking")}</div>}
            {showContact && (
              <p className="text-xs text-muted">
                {user ? (
                  <>
                    {t("chat.contactSupportSignedIn")}{" "}
                    <Link href="/account/support" className="underline">
                      {t("chat.contactSupport")}
                    </Link>
                  </>
                ) : (
                  t("chat.contactSupport")
                )}
              </p>
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
            className="flex gap-2 border-t border-border p-2"
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={t("chat.placeholder")}
              disabled={sending}
              className="min-h-10 flex-1 rounded-lg border border-border bg-surface2 px-3 text-sm outline-none focus:border-accent"
            />
            <button type="submit" disabled={sending || !input.trim()} className="btn-primary min-h-10 !px-3 text-sm">
              {t("chat.send")}
            </button>
          </form>
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={t("chat.bubbleLabel")}
        className="fixed bottom-[calc(env(safe-area-inset-bottom)+4.5rem)] right-4 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-accent text-2xl shadow-lg shadow-black/40 md:bottom-4"
      >
        {open ? "✕" : "💬"}
      </button>
    </>
  );
}
