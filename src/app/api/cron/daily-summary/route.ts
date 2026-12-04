import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { isAuthorizedInternalRequest } from "@/lib/auth/internal";

export const maxDuration = 120;

function adminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase admin credentials are not configured");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

export async function GET(request: NextRequest) {
  if (!isAuthorizedInternalRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const supabase = adminClient();
    const { sendDailySummaries } = await import("@/lib/ai/daily-summary");
    const results = await sendDailySummaries(supabase);
    const sent = results.filter((r) => r.ok && !r.error).length;
    const skipped = results.filter((r) => r.ok && r.error === "skipped_empty_account").length;
    const failed = results.filter((r) => !r.ok);
    return NextResponse.json({ ok: true, sent, skipped, failed: failed.length, details: results });
  } catch (err: any) {
    console.error(`[API:cron:daily-summary] ${err?.message}`);
    return NextResponse.json({ ok: false, error: err?.message }, { status: 500 });
  }
}
