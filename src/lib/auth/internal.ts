import { timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";

const FALLBACK_DEV_KEY = "dev-key";

function isProdEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "production";
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Resolve configured server-to-server keys without silently accepting "dev-key" in production.
 */
export function getConfiguredInternalKeys(
  names: string[] = ["CRON_SECRET", "CRAWLER_SERVICE_KEY", "BAILEYS_API_KEY", "SOCIAL_MONITOR_KEY"],
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const keys = names
    .map((name) => env[name]?.trim())
    .filter((v): v is string => !!v && v.length > 0);
  if (keys.length === 0 && !isProdEnv(env)) {
    return [FALLBACK_DEV_KEY];
  }
  return Array.from(new Set(keys));
}

export function extractRequestSecret(request: Request | NextRequest): string | null {
  const headerKey = request.headers.get("x-api-key")?.trim();
  if (headerKey) return headerKey;
  const auth = request.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  return null;
}

export function isAuthorizedInternalRequest(
  request: Request | NextRequest,
  keyNames?: string[],
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const provided = extractRequestSecret(request);
  if (!provided) return false;
  const expectedKeys = getConfiguredInternalKeys(keyNames, env);
  if (expectedKeys.length === 0) return false;
  return expectedKeys.some((expected) => safeEqual(provided, expected));
}

export function getBaileysApiKey(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.BAILEYS_API_KEY?.trim();
  if (key) return key;
  if (!isProdEnv(env)) return FALLBACK_DEV_KEY;
  return "";
}

export function getCrawlerServiceKey(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.CRAWLER_SERVICE_KEY?.trim() || env.BAILEYS_API_KEY?.trim();
  if (key) return key;
  if (!isProdEnv(env)) return FALLBACK_DEV_KEY;
  return "";
}
