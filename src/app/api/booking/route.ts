import { after, NextRequest, NextResponse } from "next/server";
import { booking, bookingLimits, isOfferedStart } from "@/content/booking";
import { createBooking, type BookingResult } from "@/lib/googleCalendar";
import { notifyFoundersBooking } from "@/lib/whatsapp";

// Books a call. The calendar event is the record and Google sends the invite,
// so Telegram and WhatsApp are heads-ups: if they fail, the booking stands.
//
// No auth, for the same reason as /api/lead: a stranger must be able to use it.

const TELEGRAM_BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || process.env.NEXT_PUBLIC_TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID =
  process.env.TELEGRAM_CHAT_ID || process.env.NEXT_PUBLIC_TELEGRAM_CHAT_ID;

// Best-effort per-IP limit (resets on cold start), as on the other forms.
const hits = new Map<string, { count: number; reset: number }>();
const LIMIT = 5;
const WINDOW_MS = 10 * 60 * 1000;

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now > entry.reset) {
    hits.set(ip, { count: 1, reset: now + WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > LIMIT;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatIn(start: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  }).format(start);
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz.length > 0;
  } catch {
    return false;
  }
}

async function notifyTelegram(text: string) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const res = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    }
  );
  if (!res.ok) throw new Error(await res.text());
}

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

export async function POST(request: NextRequest) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0] ?? "local";
  if (rateLimited(ip)) {
    return NextResponse.json(
      { error: "Too many requests. Try again in a few minutes." },
      { status: 429 }
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object") throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    return bad("Invalid request");
  }
  // One line per field, so nothing typed can restructure an event or message.
  const line = (key: string) =>
    typeof body[key] === "string"
      ? (body[key] as string).replace(/\s+/g, " ").trim()
      : "";

  // Hidden field no person sees. Look successful so a bot does not adapt.
  if (line("website")) return NextResponse.json({ success: true });

  const name = line("name");
  const email = line("email");
  const company = line("company");
  const phone = line("phone");
  const requestId = line("requestId");
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const timeZone = validTimeZone(line("timeZone")) ? line("timeZone") : "UTC";
  const start = body.start;

  if (!name || !email || !message) {
    return bad("Your name, email, and a line about the project are required.");
  }
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) {
    return bad("That email does not look right.");
  }
  if (
    name.length > bookingLimits.name ||
    email.length > bookingLimits.email ||
    company.length > bookingLimits.company ||
    phone.length > bookingLimits.phone ||
    message.length > bookingLimits.message
  ) {
    return bad("One of the fields is too long.");
  }
  if (!/^[0-9a-f-]{36}$/i.test(requestId)) return bad("Invalid request");
  if (typeof start !== "number" || !Number.isSafeInteger(start)) {
    return bad("Pick a time first.");
  }

  let result: BookingResult;
  try {
    result = isOfferedStart(start, Date.now())
      ? await createBooking({ start, requestId, name, email, company, phone, message })
      : { ok: false, reason: "taken" };
  } catch (err) {
    console.error("Booking failed:", err);
    return NextResponse.json(
      { error: "We could not reach the calendar. Try again, or email us and we will book it by hand." },
      { status: 502 }
    );
  }

  if (!result.ok) {
    return NextResponse.json(
      { error: "That time is no longer available. Pick another one.", code: "taken" },
      { status: 409 }
    );
  }

  const { meetLink } = result;
  after(async () => {
    const rows = [
      `When: ${formatIn(start, "Asia/Kolkata")} IST (${booking.durationMinutes} min)`,
      `Their time: ${formatIn(start, timeZone)} (${timeZone})`,
      `From: ${name} <${email}>`,
      company ? `Company: ${company}` : null,
      phone ? `Phone: ${phone}` : null,
      meetLink ? `Meet: ${meetLink}` : null,
      "",
      message,
    ];
    const text = rows.filter((r) => r !== null).join("\n");
    const sent = await Promise.allSettled([
      notifyTelegram(`📅 <b>Call booked — codegang.in</b>\n${escapeHtml(text)}`),
      notifyFoundersBooking({
        appointment: `${booking.durationMinutes} min call, codegang.in`,
        guest: [name, phone, email, company].filter(Boolean).join(", "),
        time: `${formatIn(start, "Asia/Kolkata")} IST`,
        notes: message,
      }),
    ]);
    if (sent[0].status === "rejected") {
      console.error("Booking Telegram notice failed (non-fatal):", sent[0].reason);
    }
  });

  return NextResponse.json({ success: true, meetLink });
}
