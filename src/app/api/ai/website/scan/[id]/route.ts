import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

const STALE_SCAN_MS = 4 * 60 * 1000;

async function healStaleScanIfNeeded(supabase: any, data: any) {
  if (!data) return data;
  if (!["QUEUED", "SCANNING", "EXTRACTING", "ANALYZING"].includes(data.status)) {
    return data;
  }
  const refTime = new Date(data.updated_at || data.created_at || 0).getTime();
  if (refTime > 0 && Date.now() - refTime > STALE_SCAN_MS) {
    const patch = {
      status: "FAILED",
      error_message: "Scan timed out — please retry",
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await supabase.from("website_scans").update(patch).eq("id", data.id);
    return { ...data, ...patch };
  }
  return data;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await params;

    if (id === "latest") {
      const { data, error } = await supabase
        .from("website_scans")
        .select("*")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      return NextResponse.json(await healStaleScanIfNeeded(supabase, data ?? null));
    }

    const { data, error } = await supabase
      .from("website_scans")
      .select("*")
      .eq("id", id)
      .eq("user_id", user.id)
      .maybeSingle();

    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!data) return NextResponse.json({ error: "Scan not found" }, { status: 404 });

    return NextResponse.json(await healStaleScanIfNeeded(supabase, data));
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
