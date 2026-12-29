import "server-only";
import { booking, isOfferedStart, MINUTE } from "@/content/booking";

// Google Calendar, server-side only. Plain fetch rather than the googleapis
// SDK: we need four endpoints, and the SDK is a large cold start for that.
//
// It acts as the calendar's owner (OAuth refresh token), not as a service
// account. A service account on a consumer Gmail calendar can neither create
// Meet links nor invite guests, which are the two things a booking needs.
//
// Required env (created by `node scripts/google-calendar-auth.mjs`):
//   GOOGLE_OAUTH_CLIENT_ID
//   GOOGLE_OAUTH_CLIENT_SECRET
//   GOOGLE_OAUTH_REFRESH_TOKEN
//   GOOGLE_CALENDAR_ID          optional, defaults to the owner's main calendar

const API = "https://www.googleapis.com/calendar/v3";
const calendarId = () => process.env.GOOGLE_CALENDAR_ID || "primary";
const eventsPath = () => `/calendars/${encodeURIComponent(calendarId())}/events`;

export interface Interval {
  start: number;
  end: number;
}

interface CalendarEvent {
  id: string;
  status?: string;
  hangoutLink?: string;
  start?: { dateTime?: string };
  end?: { dateTime?: string };
  extendedProperties?: { private?: Record<string, string> };
}

export interface BookingRequest {
  start: number;
  requestId: string;
  name: string;
  email: string;
  company?: string;
  phone?: string;
  message: string;
}

export type BookingResult =
  | { ok: true; meetLink?: string }
  | { ok: false; reason: "taken" };

let token: { value: string; expires: number } | null = null;

async function accessToken(): Promise<string> {
  if (token && Date.now() < token.expires) return token.value;

  const id = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const secret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  const refresh = process.env.GOOGLE_OAUTH_REFRESH_TOKEN;
  if (!id || !secret || !refresh) {
    throw new Error("Google Calendar is not configured (GOOGLE_OAUTH_* env vars).");
  }

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: id,
      client_secret: secret,
      refresh_token: refresh,
      grant_type: "refresh_token",
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    // `invalid_grant` means the approval was revoked or expired: run
    // scripts/google-calendar-auth.mjs again.
    throw new Error(`Google token refresh failed: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  token = {
    value: data.access_token,
    expires: Date.now() + (data.expires_in - 60) * 1000,
  };
  return token.value;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      "Content-Type": "application/json",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
}

async function fail(what: string, res: Response): Promise<never> {
  throw new Error(`Google Calendar ${what} failed: ${res.status} ${await res.text()}`);
}

async function busyBetween(from: number, to: number): Promise<Interval[]> {
  const res = await call("/freeBusy", {
    method: "POST",
    body: JSON.stringify({
      timeMin: new Date(from).toISOString(),
      timeMax: new Date(to).toISOString(),
      items: [{ id: calendarId() }],
    }),
  });
  if (!res.ok) return fail("freeBusy", res);

  const data = (await res.json()) as {
    calendars: Record<
      string,
      { busy?: { start: string; end: string }[]; errors?: unknown[] }
    >;
  };
  const cal = Object.values(data.calendars)[0];
  // Google reports a bad calendar id as a 200 with `errors`. Reading that as
  // "nothing is busy" would open every slot.
  if (!cal || cal.errors?.length) {
    throw new Error(`Google Calendar freeBusy error: ${JSON.stringify(cal?.errors)}`);
  }
  return (cal.busy ?? []).map((b) => ({
    start: Date.parse(b.start),
    end: Date.parse(b.end),
  }));
}

function clashes(start: number, busy: Interval[]): boolean {
  const from = start - booking.bufferMinutes * MINUTE;
  const to = start + (booking.durationMinutes + booking.bufferMinutes) * MINUTE;
  return busy.some((b) => b.start < to && b.end > from);
}

/** Every open start time inside the booking window, as epoch milliseconds. */
export async function openSlots(now = Date.now()): Promise<number[]> {
  const grid = booking.gridMinutes * MINUTE;
  const last = now + booking.horizonDays * 24 * 60 * MINUTE;
  const pad = (booking.durationMinutes + booking.bufferMinutes) * MINUTE;
  const busy = await busyBetween(now, last + pad);

  const slots: number[] = [];
  for (let t = Math.ceil(now / grid) * grid; t <= last; t += grid) {
    if (isOfferedStart(t, now) && !clashes(t, busy)) slots.push(t);
  }
  return slots;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The booking a previous attempt of this same submission created, if any. */
async function existingBooking(requestId: string): Promise<CalendarEvent | undefined> {
  const query = new URLSearchParams({
    privateExtendedProperty: `requestId=${requestId}`,
    maxResults: "1",
  });
  const res = await call(`${eventsPath()}?${query}`);
  if (!res.ok) return fail("lookup", res);
  return ((await res.json()) as { items?: CalendarEvent[] }).items?.[0];
}

export async function createBooking(b: BookingRequest): Promise<BookingResult> {
  const end = b.start + booking.durationMinutes * MINUTE;

  const taken = async (): Promise<BookingResult> => {
    // The slot may be "taken" by this very visitor: a retry after a dropped
    // response must confirm their call, not tell them they lost it.
    const mine = await existingBooking(b.requestId);
    return mine
      ? { ok: true, meetLink: mine.hangoutLink }
      : { ok: false, reason: "taken" };
  };

  const pad = booking.bufferMinutes * MINUTE;
  if (clashes(b.start, await busyBetween(b.start - pad, end + pad))) return taken();

  const event = {
    summary: `CodeGang × ${b.company || b.name}`,
    // Calendar renders descriptions as HTML.
    description: [
      `<b>${escapeHtml(b.name)}</b> wants to talk about:`,
      escapeHtml(b.message),
      "",
      b.company ? `Company: ${escapeHtml(b.company)}` : null,
      b.phone ? `Phone / WhatsApp: ${escapeHtml(b.phone)}` : null,
      "Booked at https://www.codegang.in/start-a-project",
    ]
      .filter((l) => l !== null)
      .join("\n"),
    start: { dateTime: new Date(b.start).toISOString() },
    end: { dateTime: new Date(end).toISOString() },
    attendees: [{ email: b.email, displayName: b.name }],
    conferenceData: {
      createRequest: {
        requestId: b.requestId,
        conferenceSolutionKey: { type: "hangoutsMeet" },
      },
    },
    extendedProperties: { private: { requestId: b.requestId } },
    reminders: {
      useDefault: false,
      overrides: [
        { method: "popup", minutes: 60 },
        { method: "popup", minutes: 10 },
      ],
    },
  };

  // The event id is derived from the start time, so if two people submit the
  // same slot in the same instant Google itself rejects the second with a 409.
  // Ids of cancelled or moved events stay reserved, hence the attempt suffix.
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = `cg${b.start.toString(32)}a${attempt}`;
    const res = await call(
      `${eventsPath()}?conferenceDataVersion=1&sendUpdates=all`,
      { method: "POST", body: JSON.stringify({ ...event, id }) }
    );
    if (res.ok) {
      const created = (await res.json()) as CalendarEvent;
      return { ok: true, meetLink: created.hangoutLink };
    }
    if (res.status !== 409) return fail("insert", res);

    const current = await call(`${eventsPath()}/${id}`);
    if (!current.ok) return fail("get", current);
    const holder = (await current.json()) as CalendarEvent;
    const stillHere =
      holder.status !== "cancelled" &&
      Date.parse(holder.start?.dateTime ?? "") < end &&
      Date.parse(holder.end?.dateTime ?? "") > b.start;
    if (stillHere) return taken();
  }
  return { ok: false, reason: "taken" };
}
