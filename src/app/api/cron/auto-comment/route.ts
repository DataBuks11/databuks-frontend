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
    const { runAutoComments } = await import("@/lib/social/auto-comment");
    const results = await runAutoComments(supabase, { limit: 10 });
    const executed = results.filter((r) => r.ok && r.status === "SUCCESS").length;
    return NextResponse.json({ ok: true, executed, total: results.length, details: results });
  } catch (err: any) {
    console.error(`[API:cron:auto-comment] ${err?.message}`);
    return NextResponse.json({ ok: false, error: err?.message }, { status: 500 });
  }
}
