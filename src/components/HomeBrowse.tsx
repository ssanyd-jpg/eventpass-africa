"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/lib/db";
import EventCard from "@/components/EventCard";
import { useOnlineStatus } from "@/lib/sync-engine";
import { useTranslation } from "@/lib/use-translation";
import { useAppSession } from "@/lib/use-app-session";

// Below the Server Component homepage's marketing sections
// (src/app/page.tsx). Used to also render a full Dexie-backed "browse all
// synced events" grid, duplicating /events' own live, status-filtered,
// paginated marketplace query with a weaker local-cache copy (one that,
// via the sync-pull route's deliberately unfiltered-by-status payload,
// could even surface a non-LIVE event) — dropped. This now only surfaces
// the buyer's actual personalized recommendations.
export default function HomeBrowse() {
  const online = useOnlineStatus();
  const { t } = useTranslation();
  const { user } = useAppSession();

  // Deterministic same-category recommendations (see recommendations.ts) —
  // only ids ride over the wire, so look each one up against the
  // already-synced events table. Empty for signed-out visitors and buyers
  // with no purchase history — no cold-start guessing.
  const recommendedIds = useLiveQuery(() => db.recommendedEvents.toArray(), [], []);
  const recommendedEvents = useLiveQuery(async () => {
    if (!recommendedIds || recommendedIds.length === 0) return [];
    const rows = await Promise.all(recommendedIds.map((r) => db.events.get(r.id)));
    return rows.filter((e): e is NonNullable<typeof e> => !!e);
  }, [recommendedIds]);

  // Dexie-backed, so there's nothing useful to show a signed-out visitor —
  // recommendations are keyed off this buyer's own purchase history.
  // Returned after every hook above has already run, so hook call order
  // stays identical every render.
  if (!user || !recommendedEvents || recommendedEvents.length === 0) return null;

  return (
    <div>
      {!online && (
        <p className="mb-6 inline-flex items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn">
          {t("home.offlineNotice")}
        </p>
      )}

      <section>
        <h2 className="mb-4 text-xl font-bold">Events you might like</h2>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {recommendedEvents.map((event) => (
            <EventCard key={event.id} event={event} />
          ))}
        </div>
      </section>
    </div>
  );
}
