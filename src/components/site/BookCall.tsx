"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { motion, useReducedMotion } from "framer-motion";
import { booking, bookingLimits } from "@/content/booking";
import { marketsShort, site, stats, whatsappHref } from "@/content/site";

/* ═══════════════════════════════════════════════════════════════════
   BOOK A CALL: pick a time, say what it is about, done.

   The server only ever speaks in absolute instants. Days, hours and
   zone names are worked out here, in the visitor's own timezone, so
   there is exactly one place where a time can be displayed wrongly.
   ═══════════════════════════════════════════════════════════════════ */

const fieldClass =
  "w-full rounded-lg border border-line bg-bone px-4 py-3 text-[0.9rem] text-ink placeholder:text-mute/60 transition-all duration-200 focus:border-signal focus:bg-paper focus:outline-none focus:ring-4 focus:ring-signal/10 disabled:opacity-50";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// In clock order: with calls open all night, "Early hours" listed last would
// read as the night after the chosen day.
const PERIODS = [
  { label: "Early hours", from: 0, to: 6 },
  { label: "Morning", from: 6, to: 12 },
  { label: "Afternoon", from: 12, to: 18 },
  { label: "Evening", from: 18, to: 24 },
];

/** Browsers still report these zones under retired names. */
const ZONE_NAMES: Record<string, string> = {
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Europe/Kiev": "Europe/Kyiv",
};

interface Slot {
  start: number;
  hour: number;
  label: string;
}

type Load = "loading" | "ready" | "failed";
type Details = {
  name: string;
  email: string;
  company: string;
  phone: string;
  message: string;
};

const EMPTY: Details = { name: "", email: "", company: "", phone: "", message: "" };

/** Group open instants by calendar day ("2027-01-31") in one timezone. */
function groupByDay(starts: number[], timeZone: string): Map<string, Slot[]> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const clock = new Intl.DateTimeFormat(undefined, {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  });

  const days = new Map<string, Slot[]>();
  for (const start of starts) {
    const p: Record<string, string> = {};
    for (const { type, value } of parts.formatToParts(start)) p[type] = value;
    // The server offers a start every 30 minutes; keep the one that opens the
    // visitor's hour. True in every zone, including the :30 and :45 offsets.
    if (Number(p.minute) >= booking.gridMinutes) continue;
    const key = `${p.year}-${p.month}-${p.day}`;
    const slot = { start, hour: Number(p.hour), label: clock.format(start) };
    const day = days.get(key);
    if (day) day.push(slot);
    else days.set(key, [slot]);
  }
  return days;
}

// Calendar days are handled as UTC midnights purely so arithmetic on them
// never crosses a daylight-saving change. They are not instants.
const dayDate = (key: string) => new Date(`${key}T00:00:00Z`);
const formatDay = (key: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" }).format(dayDate(key));

/**
 * Whole weeks from the first open day to the last. One continuous run rather
 * than month pages: the window is only 30 days, and a month page opened on
 * the 29th would greet people with an almost empty calendar.
 */
function dayCells(first: string, last: string): string[] {
  const DAY = 86_400_000;
  const from = dayDate(first);
  const monday = from.getTime() - ((from.getUTCDay() + 6) % 7) * DAY;
  const cells: string[] = [];
  for (let t = monday; t <= dayDate(last).getTime() || cells.length % 7 !== 0; t += DAY) {
    cells.push(new Date(t).toISOString().slice(0, 10));
  }
  return cells;
}

function Label({ children, optional }: { children: React.ReactNode; optional?: boolean }) {
  return (
    <span className="mono-label">
      {children}
      {optional ? (
        <span className="ml-2 normal-case tracking-normal text-mute">optional</span>
      ) : (
        <span aria-hidden className="ml-1 text-signal">
          *
        </span>
      )}
    </span>
  );
}

function Heading({ lead, trail }: { lead: string; trail: string }) {
  return (
    <h2 className="display-md mt-2.5 text-balance text-ink">
      {lead} <span className="font-serif italic text-mute">{trail}</span>
    </h2>
  );
}

/** How often an open page re-reads the calendar while a time is being picked. */
const REFRESH_MS = 15_000;

export default function BookCall() {
  const reduced = useReducedMotion();
  const topRef = useRef<HTMLDivElement>(null);
  const requestId = useRef("");

  const [load, setLoad] = useState<Load>("loading");
  const [starts, setStarts] = useState<number[]>([]);
  const [timeZone, setTimeZone] = useState("UTC");
  const [zones, setZones] = useState<string[]>([]);
  const [day, setDay] = useState("");
  const [picked, setPicked] = useState<number | null>(null);
  const [step, setStep] = useState<"time" | "details" | "done">("time");
  const [details, setDetails] = useState<Details>(EMPTY);
  const [website, setWebsite] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [meetLink, setMeetLink] = useState<string>();

  const latestFetch = useRef(0);

  const fetchSlots = useCallback(async (fresh = false) => {
    // Only the newest request may write, so a slow reply cannot bring back a
    // time that a later one already removed.
    const id = ++latestFetch.current;
    try {
      // `fresh` steps around the CDN's copy.
      const res = await fetch(`/api/booking/slots${fresh ? `?t=${Date.now()}` : ""}`);
      if (!res.ok) throw new Error();
      const { slots } = (await res.json()) as { slots: number[] };
      if (id !== latestFetch.current) return;
      setStarts(slots);
      setLoad("ready");
    } catch {
      // A failed refresh keeps the times already on screen.
      if (id === latestFetch.current) setLoad((l) => (l === "ready" ? l : "failed"));
    }
  }, []);

  useEffect(() => {
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const all = Intl.supportedValuesOf?.("timeZone") ?? [];
    // Browsers report some zones under an alias missing from their own list.
    setZones([...new Set([own, "UTC", ...all])].sort());
    setTimeZone(own);
    fetchSlots();
  }, [fetchSlots]);

  // Times booked by someone else must leave a page that is already open. Not
  // during the details step: there the slot may be missing because this very
  // visitor booked it and lost the reply, and the server checks it anyway.
  const watching = step === "time" && load === "ready";
  useEffect(() => {
    if (!watching) return;
    const refresh = () => {
      if (document.visibilityState === "visible") fetchSlots();
    };
    // Coming back to the list, by choice or after losing a slot, reads live.
    fetchSlots(true);
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [watching, fetchSlots]);

  const days = useMemo(() => groupByDay(starts, timeZone), [starts, timeZone]);
  // Fall back to the first open day when the choice is unset or no longer
  // exists, for example after switching timezone.
  const openDays = [...days.keys()];
  const activeDay = days.has(day) ? day : (openDays[0] ?? "");
  const slots = days.get(activeDay) ?? [];

  const pickedLabel =
    picked === null
      ? null
      : {
          day: new Intl.DateTimeFormat(undefined, {
            timeZone,
            weekday: "long",
            day: "numeric",
            month: "long",
          }).format(picked),
          time: new Intl.DateTimeFormat(undefined, {
            timeZone,
            hour: "numeric",
            minute: "2-digit",
            timeZoneName: "short",
          }).format(picked),
        };

  const goTo = useCallback(
    (next: "time" | "details" | "done") => {
      setStep(next);
      topRef.current?.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "start",
      });
    },
    [reduced]
  );

  function choose(start: number) {
    // One id per chosen time: a retry of the same booking reuses it, so a
    // dropped connection can never create two events.
    if (start !== picked) requestId.current = crypto.randomUUID();
    setPicked(start);
    setError("");
    goTo("details");
  }

  function field(key: keyof Details) {
    return {
      name: key,
      value: details[key],
      maxLength: bookingLimits[key],
      disabled: sending,
      onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        setDetails((d) => ({ ...d, [key]: e.target.value })),
    };
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (picked === null || sending) return;
    setSending(true);
    setError("");
    try {
      const res = await fetch("/api/booking", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...details,
          website,
          start: picked,
          timeZone,
          requestId: requestId.current,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.error ?? "Something went wrong. Try again.");
        if (data?.code === "taken") {
          setPicked(null);
          goTo("time");
        }
        return;
      }
      setMeetLink(data?.meetLink);
      goTo("done");
    } catch {
      setError("The connection dropped. Try again: you will not be booked twice.");
    } finally {
      setSending(false);
    }
  }

  const alert = error && (
    <p
      role="alert"
      className="mb-7 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[0.85rem] text-red-700"
    >
      {error}
    </p>
  );

  /* ── Booked ────────────────────────────────────────────────────── */

  if (step === "done" && pickedLabel) {
    return (
      <motion.div
        ref={topRef}
        role="status"
        initial={reduced ? false : { opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        className="relative scroll-mt-32 overflow-hidden rounded-2xl border border-line bg-paper p-8 text-center shadow-frame-lg sm:p-16"
      >
        <div aria-hidden className="blueprint-fine absolute inset-0 opacity-60" />
        <div className="relative">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-signal-soft">
            <svg aria-hidden viewBox="0 0 24 24" className="h-8 w-8 text-signal" fill="none">
              <path
                d="m5 12.5 4.5 4.5L19 7"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h2 className="display-md mt-7 text-ink">
            {pickedLabel.day},{" "}
            <span className="font-serif italic text-mute">{pickedLabel.time}</span>
          </h2>
          <p className="mx-auto mt-4 max-w-md text-[0.9375rem] leading-relaxed text-ink-soft">
            You are booked. A calendar invite with the Google Meet link is on
            its way to {details.email}. To move the call, propose a new time
            from the invite or email {site.email}.
          </p>
          <div className="mt-9 flex flex-wrap justify-center gap-3">
            {meetLink && (
              <a
                href={meetLink}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center rounded-full bg-ink px-5 py-3 text-sm font-medium text-bone transition-colors hover:bg-ink-soft"
              >
                Open the Meet link
              </a>
            )}
            <Link
              href="/work"
              className="inline-flex items-center rounded-full border border-line-strong px-5 py-3 text-sm font-medium text-ink transition-colors hover:bg-bone-alt"
            >
              Read what we shipped
            </Link>
          </div>
        </div>
      </motion.div>
    );
  }

  /* ── Pick a time / details ─────────────────────────────────────── */

  return (
    <div
      ref={topRef}
      className="grid scroll-mt-32 items-start gap-8 lg:grid-cols-[minmax(0,1fr)_19rem] lg:gap-10"
    >
      <div className="min-w-0 overflow-hidden rounded-2xl border border-line bg-paper shadow-frame-lg">
        <div className="blueprint-fine border-b border-line bg-bone-alt px-6 py-6 sm:px-10">
          <p className="mono-label !text-signal">
            {step === "time" ? "1 of 2: Time" : "2 of 2: Details"}
          </p>
          {step === "time" ? (
            <Heading lead="Pick a time" trail="that suits you." />
          ) : (
            <Heading lead="What should we" trail="read beforehand?" />
          )}
        </div>

        <div className="px-6 py-8 sm:px-10 sm:py-10">
          {alert}

          {step === "time" && load === "loading" && (
            <div role="status" className="grid min-h-[24rem] place-items-center">
              <p className="text-[0.875rem] text-mute">Checking the calendar…</p>
            </div>
          )}

          {step === "time" && (load === "failed" || (load === "ready" && !activeDay)) && (
            <div className="grid min-h-[24rem] place-content-center justify-items-center text-center">
              <p className="max-w-sm text-[0.9375rem] leading-relaxed text-ink-soft">
                {load === "failed"
                  ? "The calendar did not load. Message us instead and we will set up a time by hand."
                  : "Every time in the next few weeks is taken. Message us and we will find one."}
              </p>
              <div className="mt-6 flex flex-wrap justify-center gap-3">
                <Link
                  href="/contact"
                  className="inline-flex items-center rounded-full bg-ink px-5 py-3 text-sm font-medium text-bone transition-colors hover:bg-ink-soft"
                >
                  Write to us
                </Link>
                <button
                  type="button"
                  onClick={() => {
                    setLoad("loading");
                    fetchSlots(true);
                  }}
                  className="inline-flex items-center rounded-full border border-line-strong px-5 py-3 text-sm font-medium text-ink transition-colors hover:bg-bone-alt"
                >
                  Check again
                </button>
              </div>
            </div>
          )}

          {step === "time" && load === "ready" && activeDay && (
            <>
              <div className="grid gap-10 xl:grid-cols-2">
                {/* Days */}
                <div>
                  <p className="flex h-10 items-center text-[0.95rem] font-medium text-ink">
                    {formatDay(openDays[0], { day: "numeric", month: "long" })} to{" "}
                    {formatDay(openDays[openDays.length - 1], { day: "numeric", month: "long" })}
                  </p>
                  <div className="mt-4 grid grid-cols-7 gap-1 text-center">
                    {WEEKDAYS.map((w) => (
                      <span key={w} aria-hidden className="pb-2 text-[0.75rem] text-mute">
                        {w}
                      </span>
                    ))}
                    {dayCells(openDays[0], openDays[openDays.length - 1]).map((key) => {
                      const open = days.has(key);
                      const selected = key === activeDay;
                      const namesMonth = key === openDays[0] || key.endsWith("-01");
                      return (
                        <button
                          key={key}
                          type="button"
                          disabled={!open}
                          aria-pressed={selected}
                          aria-label={formatDay(key, {
                            weekday: "long",
                            day: "numeric",
                            month: "long",
                          })}
                          onClick={() => setDay(key)}
                          className={`mx-auto flex aspect-square w-full max-w-[3rem] flex-col items-center justify-center rounded-full text-[0.9rem] leading-none tabular-nums transition-colors ${
                            selected
                              ? "bg-signal font-medium text-white"
                              : open
                                ? "bg-signal-soft/70 font-medium text-ink hover:bg-signal-soft"
                                : "text-mute/45"
                          }`}
                        >
                          {namesMonth && (
                            <span className="mb-0.5 text-[0.65rem]">
                              {formatDay(key, { month: "short" })}
                            </span>
                          )}
                          {Number(key.slice(8))}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Times */}
                <div>
                  <p aria-live="polite" className="flex h-10 items-center text-[0.95rem] font-medium text-ink">
                    {formatDay(activeDay, { weekday: "long", day: "numeric", month: "long" })}
                  </p>
                  <div className="mt-4 space-y-5">
                    {PERIODS.map((p) => {
                      const inPeriod = slots.filter((s) => s.hour >= p.from && s.hour < p.to);
                      if (!inPeriod.length) return null;
                      return (
                        <div key={p.label} role="group" aria-label={p.label}>
                          <p className="text-[0.78rem] text-mute">{p.label}</p>
                          <div className="mt-2 grid grid-cols-3 gap-2">
                            {inPeriod.map((s) => (
                              <button
                                key={s.start}
                                type="button"
                                aria-pressed={s.start === picked}
                                onClick={() => choose(s.start)}
                                className={`whitespace-nowrap rounded-lg border px-1 py-2.5 text-[0.85rem] tabular-nums transition-colors ${
                                  s.start === picked
                                    ? "border-signal bg-signal text-white"
                                    : "border-line-strong bg-paper text-ink hover:border-signal hover:bg-signal-soft/60"
                                }`}
                              >
                                {s.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              <label className="mt-9 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-6">
                <span className="text-[0.85rem] text-mute">Times shown in</span>
                <select
                  value={timeZone}
                  onChange={(e) => setTimeZone(e.target.value)}
                  className="min-w-0 max-w-full rounded-lg border border-line bg-bone px-3 py-2 text-[0.85rem] text-ink focus:border-signal focus:outline-none focus:ring-4 focus:ring-signal/10"
                >
                  {zones.map((z) => (
                    <option key={z} value={z}>
                      {(ZONE_NAMES[z] ?? z).replace(/_/g, " ")}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}

          {step === "details" && pickedLabel && (
            <form onSubmit={submit}>
              <div className="mb-8 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-signal-soft/70 px-5 py-4">
                <p className="text-[0.9rem] font-medium text-ink">
                  {pickedLabel.day}, {pickedLabel.time}
                </p>
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => {
                    setError("");
                    goTo("time");
                  }}
                  className="text-[0.85rem] font-medium text-signal underline-offset-4 hover:underline"
                >
                  Change time
                </button>
              </div>

              <div className="grid gap-6 sm:grid-cols-2">
                <label className="block">
                  <Label>Your name</Label>
                  <input
                    {...field("name")}
                    required
                    autoComplete="name"
                    placeholder="Priya Raman"
                    className={`mt-2.5 ${fieldClass}`}
                  />
                </label>
                <label className="block">
                  <Label>Email</Label>
                  <input
                    {...field("email")}
                    type="email"
                    required
                    autoComplete="email"
                    placeholder="you@company.com"
                    className={`mt-2.5 ${fieldClass}`}
                  />
                </label>
                <label className="block">
                  <Label optional>Company</Label>
                  <input
                    {...field("company")}
                    autoComplete="organization"
                    placeholder="Where you work"
                    className={`mt-2.5 ${fieldClass}`}
                  />
                </label>
                <label className="block">
                  <Label optional>Phone or WhatsApp</Label>
                  <input
                    {...field("phone")}
                    type="tel"
                    autoComplete="tel"
                    placeholder="With country code"
                    className={`mt-2.5 ${fieldClass}`}
                  />
                </label>
              </div>
              <label className="mt-6 block">
                <Label>What are you trying to build?</Label>
                <textarea
                  {...field("message")}
                  required
                  rows={6}
                  placeholder="What breaks today, who feels it, and any links worth reading first. Rough is fine."
                  className={`mt-2.5 resize-y leading-relaxed ${fieldClass}`}
                />
              </label>

              {/* Honeypot: off-screen, unfocusable, and ignored by autofill. */}
              <div aria-hidden className="absolute -left-[9999px]">
                <input
                  name="website"
                  tabIndex={-1}
                  autoComplete="off"
                  value={website}
                  onChange={(e) => setWebsite(e.target.value)}
                />
              </div>

              <div className="mt-8 flex justify-end border-t border-line pt-7">
                <button
                  type="submit"
                  disabled={sending}
                  className="inline-flex items-center rounded-full bg-signal px-7 py-3 text-[0.875rem] font-medium text-white shadow-[0_8px_24px_-8px_rgba(52,125,38,0.6)] transition-all duration-200 hover:shadow-[0_10px_30px_-8px_rgba(52,125,38,0.75)] disabled:cursor-wait disabled:opacity-60"
                >
                  {sending ? "Booking…" : "Book the call"}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>

      {/* ══ Rail ═════════════════════════════════════════════════════ */}
      <aside className="lg:sticky lg:top-32">
        <div className="rounded-2xl border border-line bg-bone-alt p-6">
          <p className="mono-label">The call</p>
          <ul className="mt-4 space-y-2.5 text-[0.875rem] leading-relaxed text-ink">
            <li>{booking.durationMinutes} minutes on Google Meet</li>
            <li>With an engineer who would build it</li>
            <li>Free, and confidential by default</li>
          </ul>
          <figure className="mt-6 border-t border-line pt-5">
            <blockquote className="font-serif text-[1.05rem] leading-snug text-ink">
              &ldquo;The engineer in the meeting writes the code.&rdquo;
            </blockquote>
            <figcaption className="mt-2 text-[0.78rem] text-mute">
              {stats.live} systems live · {marketsShort}
            </figcaption>
          </figure>
        </div>
        <p className="mt-5 px-1 text-[0.85rem] leading-relaxed text-mute">
          Would rather write?{" "}
          <Link href="/contact" className="text-signal hover:underline">
            Send a message
          </Link>{" "}
          or use{" "}
          <a
            href={whatsappHref("Hi CodeGang, I want to discuss a project.")}
            target="_blank"
            rel="noopener noreferrer"
            className="text-signal hover:underline"
          >
            WhatsApp
          </a>
          .
        </p>
      </aside>
    </div>
  );
}
