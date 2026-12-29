import { NextResponse } from "next/server";
import { openSlots } from "@/lib/googleCalendar";

export const dynamic = "force-dynamic";

// Open start times only. Nothing about what is on the calendar leaves here.
// The CDN absorbs bursts for 30 seconds; the booking route re-checks the
// calendar before it writes, so a slightly stale list cannot double-book.
export async function GET() {
  try {
    return NextResponse.json(
      { slots: await openSlots() },
      { headers: { "Cache-Control": "public, max-age=0, s-maxage=30" } }
    );
  } catch (err) {
    console.error("Booking slots unavailable:", err);
    return NextResponse.json(
      { error: "The calendar is not available right now." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}
