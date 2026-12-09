import { NextResponse, type NextRequest } from "next/server";
import { checkGeminiCredit } from "@/lib/service-alerts";

/** Hourly (cron container): checks the Gemini key still has credit, so the dashboard banner shows before work piles up. */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ gemini: await checkGeminiCredit() });
}
