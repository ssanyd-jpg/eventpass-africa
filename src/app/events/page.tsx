import type { Metadata } from "next";
import Link from "next/link";
import PublicEventCard from "@/components/PublicEventCard";
import SpotlightEventCard from "@/components/SpotlightEventCard";
import FeaturedEventCard from "@/components/FeaturedEventCard";
import WelcomeBanner from "@/components/WelcomeBanner";
import OrganiserAreaNotice from "@/components/OrganiserAreaNotice";
import EventTypeSelect from "./EventTypeSelect";
import { getPublicEvents, getPublicEventCities } from "@/lib/marketplace";
import { getActiveFeaturedListings } from "@/lib/chaap-ads";
import { EVENT_TYPES, EVENT_MODE_CONFIG } from "@/lib/event-modes";

export const metadata: Metadata = {
  title: "Browse events — Chaap",
  description:
    "Discover upcoming marathons, football matches, conferences, concerts, and festivals across East Africa. Buy tickets and pay cashless with Chaap.",
};

interface EventsPageProps {
  searchParams: Promise<{
    page?: string;
    eventType?: string;
    city?: string;
    dateFrom?: string;
    dateTo?: string;
    search?: string;
    notice?: string;
  }>;
}

export default async function EventsPage(props: EventsPageProps) {
  const params = await props.searchParams;
  const filters = {
    page: params.page ? Number(params.page) : 1,
    eventType: params.eventType || undefined,
    city: params.city || undefined,
    dateFrom: params.dateFrom || undefined,
    dateTo: params.dateTo || undefined,
    search: params.search || undefined,
  };

  const [{ events, total, page, pageCount }, cities] = await Promise.all([
    getPublicEvents(filters),
    getPublicEventCities(),
  ]);

  const hasActiveFilters = Boolean(
    filters.eventType || filters.city || filters.dateFrom || filters.dateTo || filters.search
  );

  // Chaap Ads marketplace — paid placement only shows on the plain, page-1
  // browse (no filters): a sponsored event from another city/type showing
  // up inside someone's filtered search results would misrepresent their
  // own filter, and "Regular events follow below as normal" (spec item 4)
  // reads as describing that same unfiltered browse experience.
  const showSponsored = page === 1 && !hasActiveFilters;
  const { spotlight, featured } = showSponsored ? await getActiveFeaturedListings() : { spotlight: null, featured: [] };
  const sponsoredEventIds = new Set([...(spotlight ? [spotlight.eventId] : []), ...featured.map((f) => f.eventId)]);
  const regularEvents = sponsoredEventIds.size > 0 ? events.filter((e) => !sponsoredEventIds.has(e.id)) : events;

  function pageHref(targetPage: number) {
    const qs = new URLSearchParams();
    if (filters.eventType) qs.set("eventType", filters.eventType);
    if (filters.city) qs.set("city", filters.city);
    if (filters.dateFrom) qs.set("dateFrom", filters.dateFrom);
    if (filters.dateTo) qs.set("dateTo", filters.dateTo);
    if (filters.search) qs.set("search", filters.search);
    if (targetPage > 1) qs.set("page", String(targetPage));
    const query = qs.toString();
    return query ? `/events?${query}` : "/events";
  }

  return (
    <div className="mx-auto max-w-6xl px-4 pb-16 pt-8 sm:px-6">
      <WelcomeBanner expected="attendee" />
      <OrganiserAreaNotice show={params.notice === "organiser-only"} />

      <div className="mb-8">
        <h1 className="text-2xl font-bold sm:text-3xl">Browse events</h1>
        <p className="mt-2 text-muted">
          {total} upcoming event{total === 1 ? "" : "s"} across East Africa
        </p>
      </div>

      <form
        method="GET"
        className="card mb-8 grid grid-cols-1 gap-4 p-5 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(22rem,2fr)]"
      >
        <div>
          <label className="label" htmlFor="search">Search</label>
          <input
            id="search"
            name="search"
            defaultValue={filters.search ?? ""}
            placeholder="Event or organiser name"
            className="input"
          />
        </div>
        <div>
          <label className="label" htmlFor="eventType">Event type</label>
          <EventTypeSelect
            id="eventType"
            name="eventType"
            defaultValue={filters.eventType ?? ""}
            options={[
              { value: "", label: "All types" },
              ...EVENT_TYPES.map((type) => ({ value: type, label: EVENT_MODE_CONFIG[type].label })),
            ]}
          />
        </div>
        <div>
          <label className="label" htmlFor="city">City</label>
          <select id="city" name="city" defaultValue={filters.city ?? ""} className="input">
            <option value="">All cities</option>
            {cities.map((city) => (
              <option key={city} value={city}>{city}</option>
            ))}
          </select>
        </div>
        <div className="flex flex-wrap gap-2">
          <div className="min-w-0 flex-1 basis-[10.5rem]">
            <label className="label" htmlFor="dateFrom">From</label>
            <input id="dateFrom" type="date" name="dateFrom" defaultValue={filters.dateFrom ?? ""} className="input" />
          </div>
          <div className="min-w-0 flex-1 basis-[10.5rem]">
            <label className="label" htmlFor="dateTo">To</label>
            <input id="dateTo" type="date" name="dateTo" defaultValue={filters.dateTo ?? ""} className="input" />
          </div>
        </div>
        <div className="flex items-end gap-2 lg:col-span-full">
          <button type="submit" className="btn-primary">Apply filters</button>
          {hasActiveFilters && (
            <Link href="/events" className="btn-secondary">Clear</Link>
          )}
        </div>
      </form>

      {spotlight && <SpotlightEventCard listing={spotlight} />}
      {featured.length > 0 && (
        <div className="mb-8">
          <h2 className="mb-3 text-sm font-semibold text-muted">Featured</h2>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {featured.map((listing) => (
              <FeaturedEventCard key={listing.listingId} listing={listing} />
            ))}
          </div>
        </div>
      )}

      {regularEvents.length === 0 ? (
        hasActiveFilters ? (
          <div className="card flex flex-col items-center gap-3 p-12 text-center">
            <span aria-hidden className="text-5xl">🔍</span>
            <p className="font-semibold">No events match your filters.</p>
            <p className="text-sm text-muted">Try widening your search or clearing a filter.</p>
            <Link href="/events" className="btn-secondary mt-2">Clear filters</Link>
          </div>
        ) : (
          <div className="card flex flex-col items-center gap-3 p-12 text-center">
            <span aria-hidden className="text-5xl">🎪</span>
            <p className="font-semibold">No events yet — check back soon</p>
            <p className="max-w-sm text-sm text-muted">
              Organisers across East Africa are getting set up. New marathons, festivals, and shows will show up here as soon as they go live.
            </p>
          </div>
        )
      ) : (
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {regularEvents.map((event) => (
            <PublicEventCard key={event.id} event={event} />
          ))}
        </div>
      )}

      {pageCount > 1 && (
        <nav className="mt-10 flex items-center justify-center gap-3" aria-label="Pagination">
          <Link
            href={pageHref(Math.max(1, page - 1))}
            aria-disabled={page <= 1}
            className={`btn-secondary ${page <= 1 ? "pointer-events-none opacity-50" : ""}`}
          >
            ← Previous
          </Link>
          <span className="px-3 text-sm text-muted">Page {page} of {pageCount}</span>
          <Link
            href={pageHref(Math.min(pageCount, page + 1))}
            aria-disabled={page >= pageCount}
            className={`btn-secondary ${page >= pageCount ? "pointer-events-none opacity-50" : ""}`}
          >
            Next →
          </Link>
        </nav>
      )}
    </div>
  );
}
