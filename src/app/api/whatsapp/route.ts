import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getBaileysApiKey, isAuthorizedInternalRequest } from "@/lib/auth/internal";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const BAILEYS_URL = (process.env.BAILEYS_SERVER_URL || "").trim();

// Business slot: "biz__<uuid>". Personal assistant lives in its own
// "personal__<uuid>" session — both numbers stay live simultaneously,
// so connecting here NEVER touches the personal session.
const bizScope = (userId: string) =>
  /^(biz|business|personal)__/.test(userId) ? userId : `biz__${userId}`;

function rawUuidFromScope(userId: string): string {
  return userId.replace(/^(biz|business|personal)__/, "");
}

function requireBaileysBase(): string {
  if (!BAILEYS_URL) {
    throw new Error("WhatsApp server (BAILEYS_SERVER_URL) is not configured");
  }
  return BAILEYS_URL.replace(/\/+$/, "");
}

async function authorizeUser(request: NextRequest, requestedUserId: string | null): Promise<{ ok: boolean; status?: number; error?: string }> {
  if (isAuthorizedInternalRequest(request, ["BAILEYS_API_KEY", "CRON_SECRET", "CRAWLER_SERVICE_KEY"])) {
    return { ok: true };
  }
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { ok: false, status: 401, error: "Unauthorized" };
    if (requestedUserId && rawUuidFromScope(requestedUserId) !== user.id) {
      return { ok: false, status: 403, error: "Forbidden" };
    }
    return { ok: true };
  } catch {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
}

async function parseUpstreamJson(res: Response) {
  const text = await res.text().catch(() => "");
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = null;
  }
  if (!res.ok) {
    const upstreamMsg = data?.message || data?.error || text.slice(0, 180) || `HTTP ${res.status}`;
    return {
      ok: false as const,
      status: res.status >= 400 ? res.status : 502,
      data: {
        error:
          res.status === 404 && /application not found/i.test(String(upstreamMsg))
            ? "WhatsApp server offline on Railway (404 Application not found)"
            : String(upstreamMsg),
      },
    };
  }
  return { ok: true as const, status: res.status, data: data ?? {} };
}

async function proxyGet(path: string) {
  const res = await fetch(`${requireBaileysBase()}${path}`, {
    headers: { "x-api-key": getBaileysApiKey() },
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  return parseUpstreamJson(res);
}

async function proxyPost(path: string, body: Record<string, any>) {
  const res = await fetch(`${requireBaileysBase()}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": getBaileysApiKey(),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  });
  return parseUpstreamJson(res);
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const action = searchParams.get("action");
  const userId = searchParams.get("userId");

  const auth = await authorizeUser(request, userId);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status ?? 401 });
  }

  if (action === "health") {
    try {
      const r = await proxyGet("/health");
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status });
    } catch (err: any) {
      return NextResponse.json({ error: err?.message ?? "WhatsApp health failed" }, { status: 502 });
    }
  }

  if (!userId) {
    return NextResponse.json({ error: "userId required" }, { status: 400 });
  }

  const scope = bizScope(userId);
  try {
    if (action === "status") {
      const r = await proxyGet(`/status/${scope}`);
      return NextResponse.json(r.ok ? r.data : { connected: false, error: r.data.error }, { status: r.ok ? 200 : r.status });
    }
    if (action === "qr") {
      const r = await proxyGet(`/qr/${scope}`);
      return NextResponse.json(r.ok ? r.data : { qrCode: null, error: r.data.error }, { status: r.ok ? 200 : r.status });
    }
    if (action === "chats") {
      const r = await proxyGet(`/chats/${scope}`);
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status });
    }
    if (action === "messages") {
      const jid = searchParams.get("jid") || "";
      const limit = searchParams.get("limit") || "50";
      const r = await proxyGet(`/messages/${scope}?jid=${encodeURIComponent(jid)}&limit=${encodeURIComponent(limit)}`);
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status });
    }
    if (action === "check-number") {
      const phone = searchParams.get("phone");
      if (!phone) return NextResponse.json({ error: "phone required" }, { status: 400 });
      const r = await proxyGet(`/check-number/${scope}/${encodeURIComponent(phone)}`);
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? "WhatsApp proxy failed" }, { status: 502 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { action, userId, jid, message, mediaUrl, caption, type } = body;

    if (!userId) {
      return NextResponse.json({ error: "userId required" }, { status: 400 });
    }
    const auth = await authorizeUser(request, userId);
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status ?? 401 });
    }

    const scope = bizScope(userId);

    if (action === "connect") {
      const r = await proxyPost("/connect", {
        userId: scope,
        slot: "business",
        fresh: body.fresh ?? true,
        force: body.force ?? false,
        deviceName: "DataBuks Business",
      });
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status });
    }

    if (action === "pair") {
      const phoneNumber = (body as any)?.phoneNumber;
      if (!phoneNumber) return NextResponse.json({ error: "phoneNumber required" }, { status: 400 });
      const r = await proxyPost("/pair", { userId: scope, slot: "business", phoneNumber });
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status });
    }

    if (action === "disconnect") {
      const r = await proxyPost("/disconnect", { userId: scope, slot: "business" });
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status });
    }

    if (action === "send") {
      if (!jid || !message) {
        return NextResponse.json({ error: "jid and message required" }, { status: 400 });
      }
      const r = await proxyPost("/send", { userId: scope, slot: "business", jid, message });
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status });
    }

    if (action === "send-media") {
      if (!jid || !mediaUrl) {
        return NextResponse.json({ error: "jid and mediaUrl required" }, { status: 400 });
      }
      const r = await proxyPost("/send-media", { userId: scope, slot: "business", jid, mediaUrl, caption, type });
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? "WhatsApp request failed" }, { status: 502 });
  }
}
