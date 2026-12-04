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
    const url = new URL(request.url);
    const dryRun = url.searchParams.get("dryRun") === "1";
    const supabase = adminClient();
    const { runProactiveOutreach } = await import("@/lib/ai/outreach/runner");
    const results = await runProactiveOutreach(supabase, {
      limit: dryRun ? 5 : 12,
      dryRun,
    });
    const sent = results.filter((r) => r.ok && !r.gated && r.reason !== "dry_run").length;
    return NextResponse.json({ ok: true, sent, total: results.length, details: results });
  } catch (err: any) {
    console.error(`[API:cron:outreach] ${err?.message}`);
    return NextResponse.json({ ok: false, error: err?.message }, { status: 500 });
  }
}
