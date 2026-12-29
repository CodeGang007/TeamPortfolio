// Every rule about when someone can book, in one place. The API enforces
// these and the calendar UI renders from them, so they cannot disagree.

export const booking = {
  /** Length of the call. The contact page promises the same 45 minutes. */
  durationMinutes: 45,
  /** Kept free on both sides of anything already on the calendar. */
  bufferMinutes: 15,
  /** Soonest bookable start, so nobody books a call that begins in 5 minutes. */
  minNoticeHours: 4,
  /** How far ahead the calendar opens. */
  horizonDays: 30,
  /**
   * Start-time grid. 30 minutes, not 60, because half of our clients are on a
   * half-hour offset from the other half: the UI shows whichever of the two
   * lands on the visitor's own hour.
   */
  gridMinutes: 30,
  // There are no working hours: calls are open every day, around the clock.
  // To close a stretch of time, put a busy event on the Google Calendar.
} as const;

export const bookingLimits = {
  name: 100,
  email: 254,
  company: 120,
  phone: 40,
  message: 2000,
} as const;

export const MINUTE = 60_000;

/** Is this start time one we offer at all, before asking the calendar? */
export function isOfferedStart(start: number, now: number): boolean {
  return (
    Number.isSafeInteger(start) &&
    start % (booking.gridMinutes * MINUTE) === 0 &&
    start >= now + booking.minNoticeHours * 60 * MINUTE &&
    start <= now + booking.horizonDays * 24 * 60 * MINUTE
  );
}

/**
 * Public-facing answers to what buyers actually ask before talking to us.
 * Rendered on the page AND emitted as FAQPage structured data: one source,
 * so the visible text and what an answer engine reads can never drift apart.
 */
export const bookingFaqs = [
  {
    q: "Who will be on the call?",
    a: "A founder who is also an engineer. There is no sales team in front of us, and the person you speak to is the one who would build the system.",
  },
  {
    q: "Do I need an account to book?",
    a: "No. Pick a time, tell us what you are building, and a Google Calendar invite with a Meet link arrives by email. It works with Outlook and Apple Calendar too.",
  },
  {
    q: "Do I need an NDA before I describe the project?",
    a: "No. Confidentiality is our default position, which is why most of the work we deliver is never named publicly. Send an NDA if you want one on file, but do not wait on it to describe the problem.",
  },
  {
    q: "What if I do not know my budget yet?",
    a: "Say so. We will scope the work and come back with a number you can hold us to, along with what we would cut if it needs to be smaller.",
  },
  {
    q: "Who owns the code?",
    a: "You do, from the first commit. We work inside your repository and deploy into your cloud account under your keys, not into a hosted black box you rent back from us.",
  },
  {
    q: "What happens if the project is not a fit?",
    a: "We tell you, with reasons, rather than learning on your budget. The scope and architecture from a first conversation are yours either way.",
  },
] as const;
