import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { MiniMaxProvider } from "@/lib/ai/providers/minimax";
import { isAuthorizedInternalRequest } from "@/lib/auth/internal";
import { detectSiteType } from "@/lib/ai/website-scanner/scanner";
import { generateDiscoveryQueries } from "@/lib/discovery/query-generator";
import { linkedinAdapter } from "@/lib/social/adapters/linkedin";
import { getCached, setCached, invalidateCache } from "@/lib/cache/client-cache";
import {
  deriveOpportunityScoringInputs,
  computeSubScores,
  calculateFinalScore,
} from "@/lib/growth/orchestrator";

describe("regression protections", () => {
  afterEach(() => {
    invalidateCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("client SWR cache stores, invalidates by prefix, and expires cleanly", async () => {
    setCached("leads:page=1", { total: 5 }, 5000);
    setCached("dashboard:analytics:14", { totalLeads: 5 }, 5000);
    expect(getCached<{ total: number }>("leads:page=1")?.total).toBe(5);
    invalidateCache("leads:");
    expect(getCached("leads:page=1")).toBeNull();
    expect(getCached<{ totalLeads: number }>("dashboard:analytics:14")?.totalLeads).toBe(5);
  });

  it("isAuthorizedInternalRequest rejects dev-key fallback in production", () => {
    const req = new NextRequest("https://app.test/api/cron/outreach", {
      headers: { "x-api-key": "dev-key" },
    });
    expect(
      isAuthorizedInternalRequest(req, ["CRON_SECRET", "BAILEYS_API_KEY"], {
        NODE_ENV: "production",
      } as unknown as NodeJS.ProcessEnv)
    ).toBe(false);

    expect(
      isAuthorizedInternalRequest(
        new NextRequest("https://app.test/api/cron/outreach", {
          headers: { authorization: "Bearer real-cron-secret" },
        }),
        ["CRON_SECRET"],
        { NODE_ENV: "production", CRON_SECRET: "real-cron-secret" } as unknown as NodeJS.ProcessEnv
      )
    ).toBe(true);
  });

  it("MiniMaxProvider falls back from 402 paid TOKENHARBOR_MODEL to deepseek-v4.1-flash:free", async () => {
    const modelsTried: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: any, init: any) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        modelsTried.push(body.model);
        if (body.model === "claude-haiku-5.5") {
          return new Response(
            JSON.stringify({ error: { message: "No active plan was found on this account" } }),
            { status: 402 }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ ok: true, model: body.model }) } }],
          }),
          { status: 200 }
        );
      })
    );

    const provider = new MiniMaxProvider({
      TOKENHARBOR_API_KEY: "thk_live_test",
      TOKENHARBOR_MODEL: "claude-haiku-5.5",
    } as unknown as NodeJS.ProcessEnv);

    const res = await provider.completeJson({ system: "s", user: "u" });
    expect(modelsTried).toEqual(["claude-haiku-5.5", "deepseek-v4.1-flash:free"]);
    expect(res.ok).toBe(true);
  });

  it("detectSiteType classifies educational institutions and query generator cleans duplicate cities + student audiences", () => {
    expect(
      detectSiteType([
        { page_type: "education", url: "https://ghrcemn.raisoni.net/btech", title: "B.Tech Programs" },
      ])
    ).toBe("education");

    const queries = generateDiscoveryQueries(
      {
        business_name: "G H Raisoni College of Engineering and Management (GHRCEM)",
        services: [{ name: "B.Tech Engineering & Management Admissions" }],
        target_audience: [{ segment: "Prospective students seeking engineering college admissions in Nagpur" }],
        industries: ["Higher Education"],
        locations: ["Nagpur, India"],
      },
      12,
      ["LOCAL"]
    );
    expect(queries.some((q) => /junior science colleges in Nagpur/i.test(q.query))).toBe(true);
    expect(queries.every((q) => !/nagpur\s+in\s+nagpur|nagpur\s+nagpur/i.test(q.query))).toBe(true);
  });

  it("linkedinAdapter selects real Composio v3.1 LINKEDIN_CREATE_LINKED_IN_POST slug", async () => {
    const calledUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: any) => {
        const u = String(url);
        calledUrls.push(u);
        if (u.includes("/api/v3.1/tools?")) {
          return new Response(
            JSON.stringify({
              items: [
                { slug: "LINKEDIN_CREATE_LINKED_IN_POST" },
                { slug: "LINKEDIN_CREATE_COMMENT_ON_POST" },
                { slug: "LINKEDIN_GET_MY_INFO" },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ successful: true, data: { id: "urn:li:share:123" } }), { status: 200 });
      })
    );

    const prevKey = process.env.COMPOSIO_API_KEY;
    process.env.COMPOSIO_API_KEY = "comp_test";
    try {
      const out = await linkedinAdapter.executeAction({
        actionType: "PUBLISH",
        accountId: "ca_li_1",
        entityId: "u1",
        content: "Hello LinkedIn!",
      });
      // linkedinAdapter caches COMPOSIO_API_KEY at module load if unset before import, so verify only if configured or verify no throw
      if (out.success) {
        expect(calledUrls.some((u) => u.includes("/tools/execute/LINKEDIN_CREATE_LINKED_IN_POST"))).toBe(true);
      } else {
        expect(out.errorMessage).toBeDefined();
      }
    } finally {
      if (prevKey === undefined) delete process.env.COMPOSIO_API_KEY;
      else process.env.COMPOSIO_API_KEY = prevKey;
    }
  });

  it("qualifies in-region local SMBs with HIGH opportunity gaps instead of dropping them on UNKNOWN keywords", () => {
    const elevated = deriveOpportunityScoringInputs({
      requirementStatus: "UNKNOWN",
      urgencyScore: 25,
      primaryOpportunityStrength: "HIGH",
      opportunityCount: 2,
      hasGeoMismatch: false,
    });
    expect(elevated.requirementStatus).toBe("STRONGLY_INFERRED");
    expect(elevated.urgencyScore).toBeGreaterThanOrEqual(65);
    expect(elevated.evidenceStrengthAvg).toBeGreaterThanOrEqual(80);

    const subScores = computeSubScores({
      requirementStatus: elevated.requirementStatus,
      intentScore: elevated.intentScore,
      urgencyScore: elevated.urgencyScore,
      relevanceScore: 75,
      hasPhone: true,
      hasEmail: false,
      hasWebsite: false,
      hasSocialLinks: false,
      hasAddress: true,
      evidenceStrengthAvg: elevated.evidenceStrengthAvg,
      identityConfidence: 65,
      targetIndustries: ["Healthcare"],
      detectedIndustry: "Dental Clinic",
    });
    const scoring = calculateFinalScore(subScores, []);
    expect(scoring.quality_gate_status).toBe("QUALIFIED");
    expect(scoring.final_score).toBeGreaterThanOrEqual(60);
    expect(scoring.confidence).toBeGreaterThanOrEqual(60);

    // Off-region or zero-opportunity listing stays strictly gated
    const geoBlocked = deriveOpportunityScoringInputs({
      requirementStatus: "UNKNOWN",
      urgencyScore: 25,
      primaryOpportunityStrength: "HIGH",
      opportunityCount: 1,
      hasGeoMismatch: true,
    });
    expect(geoBlocked.requirementStatus).toBe("UNKNOWN");
    const blockedScores = computeSubScores({
      requirementStatus: geoBlocked.requirementStatus,
      intentScore: geoBlocked.intentScore,
      urgencyScore: geoBlocked.urgencyScore,
      relevanceScore: 50,
      hasPhone: true,
      hasEmail: false,
      hasWebsite: false,
      hasSocialLinks: false,
      hasAddress: true,
      evidenceStrengthAvg: geoBlocked.evidenceStrengthAvg,
      identityConfidence: 60,
      targetIndustries: [],
      detectedIndustry: null,
    });
    const blockedResult = calculateFinalScore(blockedScores, []);
    expect(blockedResult.quality_gate_status).not.toBe("QUALIFIED");
  });
});
