import { createClient } from "@supabase/supabase-js";
import { getActiveProvider } from "../providers";
import { validateAiOutput, websiteAnalysisSchema, websiteFactsSchema } from "../schemas";
import {
  buildWebsiteFactsPrompt,
  buildWebsiteScanPrompt,
  buildWebsiteSynthesisPrompt,
  WEBSITE_SCAN_PROMPT_VERSION,
  type CorpusPage,
} from "../prompts";
import { crawlWebsite } from "./crawler";

export type WebsiteScanStatus =
  | "QUEUED"
  | "SCANNING"
  | "EXTRACTING"
  | "ANALYZING"
  | "COMPLETED"
  | "PARTIAL"
  | "FAILED";

export const SCAN_PROGRESS_LABELS: Record<WebsiteScanStatus, string> = {
  QUEUED: "Preparing website scan...",
  SCANNING: "Scanning public pages...",
  EXTRACTING: "Extracting business information...",
  ANALYZING: "Analyzing business context...",
  COMPLETED: "Finalizing business profile...",
  PARTIAL: "Finalizing business profile...",
  FAILED: "Scan failed",
};

// Crawling limits: support up to 500 pages per site so the AI gets a complete
// picture. The single-stage LLM threshold is conservative; large sites always
// go through multi-stage extraction.
const SINGLE_STAGE_MAX_CHARS = 90_000;
const SINGLE_STAGE_MAX_PAGES = 30;
const FULL_CORPUS_MAX_CHARS = 5_000_000; // 5MB corpus cap (pre-LLM truncation)
const MAX_CHARS_PER_PAGE_IN_CORPUS = 10_000;
const PER_CHUNK_MAX_PAGES = 8; // Smaller chunks for huge sites → better LLM focus
const PER_CHUNK_MAX_CHARS = 80_000;

function adminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Supabase admin credentials are not configured on the server");
  }
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

async function setScanStatus(supabase: any, scanId: string, status: WebsiteScanStatus, extra: Record<string, any> = {}) {
  const attempt = async (payload: Record<string, any>) => {
    const { error } = await supabase.from("website_scans").update(payload).eq("id", scanId);
    return error;
  };

  let error = await attempt({ status, updated_at: new Date().toISOString(), ...extra });
  if (error) {
    const { pages_discovered, pages_scanned, analysis_mode, ...safeExtras } = extra;
    void pages_discovered;
    void pages_scanned;
    void analysis_mode;
    error = await attempt({ status, updated_at: new Date().toISOString(), ...safeExtras });
  }
  if (error) {
    console.error(`[LIB:ai:website-scanner] failed to update scan status: ${error.message}`);
  }
}

function toCorpusPages(pages: any[]): CorpusPage[] {
  return pages.map((page) => ({
    url: page.url,
    title: page.title,
    page_type: page.page_type ?? "other",
    headings: page.headings ?? [],
    text:
      (typeof page.text === "string" ? page.text.slice(0, MAX_CHARS_PER_PAGE_IN_CORPUS) : "") +
      (typeof page.js_content === "string" && page.js_content
        ? `\n\n--- SITE CONTENT RECOVERED FROM JAVASCRIPT BUNDLES ---\n${page.js_content.slice(0, 30000)}`
        : ""),
  }));
}

function scorePageRelevance(page: CorpusPage): number {
  const url = (page.url || "").toLowerCase();
  let score = 0;
  if (url.endsWith("/") || !url.replace(/^https?:\/\/[^/]+/, "").includes("/")) score += 100;
  if (/pricing|plans|packages|cost/i.test(url)) score += 95;
  if (/service|services|our-services|solutions/i.test(url)) score += 90;
  if (/product|products|features|gst|einvoice|tax/i.test(url)) score += 90;
  if (/course|program|admission|academic|department|degree|btech|mtech|mba|mca/i.test(url)) score += 90;
  if (/about|company|who-we-are|profile/i.test(url)) score += 85;
  if (/case-study|case-studies|clients|testimonials|reviews/i.test(url)) score += 80;
  if (/contact|get-in-touch|locations|reach-us/i.test(url)) score += 75;
  if (page.text.length > 500) score += 20;
  if (page.text.length > 2000) score += 10;
  return score;
}

function prioritizeCorpus(pages: CorpusPage[], maxPages: number = 24): CorpusPage[] {
  const sorted = [...pages].sort((a, b) => scorePageRelevance(b) - scorePageRelevance(a));
  const seen = new Set<string>();
  const res: CorpusPage[] = [];
  for (const p of sorted) {
    const key = p.url.toLowerCase().replace(/\/+$/, "");
    if (!seen.has(key)) {
      seen.add(key);
      res.push(p);
      if (res.length >= maxPages) break;
    }
  }
  return res.length > 0 ? res : pages.slice(0, maxPages);
}

export function extractHeadingsFromText(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n").map((l) => l.trim());
  const headings: string[] = [];
  for (const line of lines) {
    if (
      line.length >= 4 &&
      line.length <= 90 &&
      !line.endsWith(".") &&
      !/copyright|cookie|terms|privacy|all rights/i.test(line) &&
      !headings.includes(line)
    ) {
      headings.push(line);
      if (headings.length >= 25) break;
    }
  }
  return headings;
}

function cleanMarkdownNoise(input: string): string {
  return String(input ?? "")
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanItemName(str: string): string {
  return cleanMarkdownNoise(str)
    .replace(/^[-*•\d.)\s]+/, "")
    .replace(/:.*$/, "")
    .trim()
    .slice(0, 100);
}

const GENERIC_TITLES = /^(home|homepage|index|welcome|about|about us|services|products|pricing|contact|contact us|blog|careers|login|sign in|dashboard)$/i;

function normalizeExtractedPhone(raw: string): string | null {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  const digits = cleaned.replace(/[^\d]/g, "");
  if (digits.length < 10 || digits.length > 13) return null;
  const hasSeparator = /[+\s().-]/.test(cleaned.slice(1)) || cleaned.startsWith("+");
  const isIndianMobile = digits.length === 10 && /^[6-9]/.test(digits);
  const isIndianWithCountry = digits.length === 12 && digits.startsWith("91") && /^[6-9]/.test(digits.slice(2));
  if (!hasSeparator && !isIndianMobile && !isIndianWithCountry) return null;
  return cleaned.slice(0, 40);
}

function extractContactsAndLocations(
  pages: CorpusPage[],
  extraInfo: { emails?: string[]; phones?: string[] } = {}
): { email: string | null; phone: string | null; address: string | null; locations: string[]; contactSourceUrl: string | null } {
  const emails: string[] = [...(extraInfo.emails ?? [])].filter((e) => !/\.(png|jpg|jpeg|svg|webp|css|js)$/i.test(e));
  const phones: string[] = [...(extraInfo.phones ?? [])].map(normalizeExtractedPhone).filter((p): p is string => !!p);
  const locations: string[] = [];
  let address: string | null = null;
  let contactSourceUrl: string | null = null;

  const CITY_HUBS = [
    "Nagpur", "Pune", "Mumbai", "Delhi", "New Delhi", "Bengaluru", "Bangalore",
    "Hyderabad", "Chennai", "Ahmedabad", "Kolkata", "Indore", "Jaipur",
    "Noida", "Gurugram", "Thane", "Amravati", "Wardha", "Nashik", "Surat", "India",
  ];

  const sorted = [...pages].sort((a, b) => {
    const aIsContact = /contact|reach|location|campus|about/i.test(a.url) ? 1 : 0;
    const bIsContact = /contact|reach|location|campus|about/i.test(b.url) ? 1 : 0;
    return bIsContact - aIsContact;
  });

  for (const page of sorted.slice(0, 20)) {
    const rawText = `${page.title ?? ""}\n${page.text ?? ""}`;
    if (emails.length === 0) {
      const mEmails = rawText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [];
      for (const em of mEmails) {
        if (!/\.(png|jpg|jpeg|svg|webp|css|js)$/i.test(em) && !emails.includes(em.toLowerCase())) {
          emails.push(em.toLowerCase());
          contactSourceUrl = contactSourceUrl ?? page.url;
        }
      }
    }
    if (phones.length === 0) {
      const mPhones = rawText.match(/(?:\+\d{1,3}[\s.-]?)\(?\d{2,5}\)?[\s.-]?\d{3,5}[\s.-]?\d{3,5}|\b(?:0\d{2,4}[\s.-]?\d{6,8}|[6-9]\d{9})\b/g) ?? [];
      for (const ph of mPhones) {
        const norm = normalizeExtractedPhone(ph);
        if (norm && !phones.includes(norm)) {
          phones.push(norm);
          contactSourceUrl = contactSourceUrl ?? page.url;
        }
      }
    }
    if (!address) {
      const footerMatch = rawText.match(/\[FOOTER & ADDRESS\]\s*([^\n]+)/i);
      const addrPattern = rawText.match(/\b((?:Plot\s+No\.?|Campus|MIDC|Gate\s+No\.?|\d{1,4}[,/]?\s+[A-Z])[A-Za-z0-9,.\-/&\s]{8,140}?(?:Nagpur|Pune|Mumbai|Delhi|Bangalore|Bengaluru|Hyderabad|Chennai|Road|Marg|Hingna|Wadi|Nagar|Maharashtra|India|\d{6})(?:[,\s\-]+\d{6})?)\b/i);
      const candidate = cleanMarkdownNoise(footerMatch?.[1] ?? addrPattern?.[1] ?? "");
      if (
        candidate.length >= 15 &&
        candidate.length <= 220 &&
        /\d|road|marg|campus|midc|nagar|hingna|wadi|street|lane|sector|plot|phase/i.test(candidate)
      ) {
        address = candidate;
        contactSourceUrl = contactSourceUrl ?? page.url;
      }
    }
    for (const city of CITY_HUBS) {
      if (new RegExp(`\\b${city}\\b`, "i").test(rawText) && !locations.includes(city)) {
        locations.push(city);
      }
    }
  }

  return {
    email: emails[0] ?? null,
    phone: phones[0] ?? null,
    address,
    locations: locations.slice(0, 8),
    contactSourceUrl: contactSourceUrl ?? pages[0]?.url ?? null,
  };
}

function isEducationSite(pages: CorpusPage[], combinedText: string): boolean {
  if (pages.some((p) => p.page_type === "education")) return true;
  return /\b(college of engineering|university|b\.?\s?tech|m\.?\s?tech|aicte|naac|admissions|academic programs|department of computer|polytechnic)\b/i.test(combinedText);
}

function synthesizeFromFacts(
  facts: Record<string, any>[],
  pages: CorpusPage[],
  siteType: string,
  socialLinks: { platform: string; url: string; source_url: string }[],
  extraInfo: { emails?: string[]; phones?: string[]; reason?: string } = {}
): Record<string, any> {
  const byCategory = (cat: string) => facts.filter((f) => f.category === cat);
  const combinedCorpusText = pages.slice(0, 12).map((p) => `${p.title} ${p.text}`).join("\n");
  const eduSite = siteType === "education" || isEducationSite(pages, combinedCorpusText);
  const contact = extractContactsAndLocations(pages, extraInfo);

  let businessName: string | null = null;
  const cleanBizLabel = (raw: string) =>
    cleanMarkdownNoise(raw)
      .replace(/^(?:the\s+)?(?:business|company|organization|institution)\s+name\s+(?:is|:)\s*/i, "")
      .trim()
      .slice(0, 120);
  const nameFact = byCategory("business_name").find((f) => f?.fact && !GENERIC_TITLES.test(String(f.fact).trim()));
  if (nameFact) {
    businessName = cleanBizLabel(String(nameFact.fact));
  }
  if (!businessName) {
    for (const p of pages.slice(0, 5)) {
      const ldMatch = (p.text || "").match(/"name"\s*:\s*"([^"]{3,100})"/);
      if (ldMatch && !GENERIC_TITLES.test(ldMatch[1].trim())) {
        businessName = cleanBizLabel(ldMatch[1]);
        break;
      }
      const parts = String(p.title ?? "").split(/[|\-–—]/).map((s) => s.trim()).filter((s) => s.length >= 2 && s.length <= 85 && !GENERIC_TITLES.test(s));
      if (parts.length > 0) {
        const brandCandidate = parts.find((part) => !/^best\s+/i.test(part)) ?? parts[parts.length - 1];
        businessName = cleanBizLabel(brandCandidate);
        break;
      }
    }
  }
  if (!businessName && pages[0]?.url) {
    try {
      const host = new URL(pages[0].url).hostname.replace(/^www\./, "");
      const root = host.split(".")[0];
      businessName = root.charAt(0).toUpperCase() + root.slice(1);
    } catch {}
  }

  let tagline: string | null = null;
  const tagFact = byCategory("tagline")[0] || byCategory("value_proposition")[0];
  if (tagFact && tagFact.fact) {
    tagline = cleanMarkdownNoise(String(tagFact.fact)).slice(0, 260);
  } else if (pages[0]?.title && /[|\-–—]/.test(pages[0].title)) {
    const parts = pages[0].title.split(/[|\-–—]/).map((s) => s.trim()).filter(Boolean);
    const alt = parts.find((p) => p.toLowerCase() !== (businessName ?? "").toLowerCase() && !GENERIC_TITLES.test(p));
    if (alt) tagline = alt.slice(0, 260);
  }
  if (!tagline && pages[0]?.headings?.length) {
    const cleanH = pages[0].headings.map(cleanMarkdownNoise).find((h) => h.length >= 12 && h.length <= 140 && !GENERIC_TITLES.test(h));
    if (cleanH) tagline = cleanH;
  }

  let overview: string | null = null;
  const overviewFact = byCategory("overview")[0] || byCategory("description")[0];
  if (overviewFact && overviewFact.fact) {
    overview = cleanMarkdownNoise(String(overviewFact.fact)).slice(0, 1200);
  }
  if (!overview || overview.length < 40) {
    const cleanSentences: string[] = [];
    for (const p of pages.slice(0, 6)) {
      const cleaned = cleanMarkdownNoise(p.text || "");
      const chunks = cleaned
        .split(/(?<=[.!?])\s+|\n+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 45 && s.length <= 360 && !/\[STRUCTURED DATA\]|\[FOOTER|copyright|cookie|all rights reserved/i.test(s) && !/^https?:\/\//i.test(s));
      for (const c of chunks) {
        if (!cleanSentences.includes(c)) cleanSentences.push(c);
        if (cleanSentences.length >= 3) break;
      }
      if (cleanSentences.length >= 3) break;
    }
    overview = cleanSentences.length > 0
      ? cleanSentences.join(" ").slice(0, 1200)
      : `${businessName || "The organization"} provides ${eduSite ? "academic degree programs, research, and student placement services" : "specialized products and services"} for its target audience.`;
  }

  let services = byCategory("service").map((f) => ({
    name: cleanItemName(String(f.fact)),
    description: cleanMarkdownNoise(String(f.evidence_quote || f.fact || "")).slice(0, 400) || null,
    source_url: f.source_url || pages[0]?.url || null,
    evidence: cleanMarkdownNoise(String(f.evidence_quote || f.fact || "")).slice(0, 400) || null,
    confidence: typeof f.confidence === "number" ? f.confidence : 0.85,
  })).filter((s) => s.name.length >= 2 && !GENERIC_TITLES.test(s.name));

  let products = [...byCategory("product"), ...byCategory("feature")].map((f) => ({
    name: cleanItemName(String(f.fact)),
    description: cleanMarkdownNoise(String(f.evidence_quote || f.fact || "")).slice(0, 400) || null,
    source_url: f.source_url || pages[0]?.url || null,
    evidence: cleanMarkdownNoise(String(f.evidence_quote || f.fact || "")).slice(0, 400) || null,
    confidence: typeof f.confidence === "number" ? f.confidence : 0.85,
  })).filter((p) => p.name.length >= 2 && !GENERIC_TITLES.test(p.name));

  if (services.length === 0 || products.length === 0) {
    const extractedOfferings: { name: string; description: string; source_url: string; isProduct: boolean }[] = [];
    const seen = new Set<string>();
    for (const page of pages.slice(0, 20)) {
      const candidates = [...(page.headings ?? []), ...cleanMarkdownNoise(page.text || "").split(/[.\n|]/)];
      for (const raw of candidates) {
        const line = cleanItemName(raw);
        if (line.length < 5 || line.length > 85 || GENERIC_TITLES.test(line)) continue;
        if (!/engineering|management|technology|consulting|compliance|e-invoic|gst|solution|software|website|automation|course|program|degree|b\.?tech|m\.?tech|mba|mca|diploma|ph\.?d|training|placement|research|audit|portal|api|erp|cloud|security|ai|agent|app/i.test(line)) continue;
        const key = line.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const isProduct = /b\.?tech|m\.?tech|mba|mca|diploma|ph\.?d|program|course|platform|software|portal|erp|agent|product|suite|app/i.test(line);
        extractedOfferings.push({
          name: line,
          description: `Identified from ${cleanMarkdownNoise(page.title || "") || page.url}`.slice(0, 300),
          source_url: page.url,
          isProduct,
        });
      }
    }
    if (services.length === 0) {
      const svcPool = extractedOfferings.filter((o) => !o.isProduct);
      const sourcePool = svcPool.length > 0 ? svcPool : extractedOfferings;
      services = sourcePool.slice(0, 8).map((o) => ({
        name: o.name,
        description: o.description,
        source_url: o.source_url,
        evidence: o.name,
        confidence: 0.78,
      }));
    }
    if (products.length === 0) {
      const prodPool = extractedOfferings.filter((o) => o.isProduct);
      const fallbackPool = prodPool.length > 0 ? prodPool : extractedOfferings.slice(0, 6);
      products = fallbackPool.slice(0, 8).map((o) => ({
        name: o.name,
        description: o.description,
        source_url: o.source_url,
        evidence: o.name,
        confidence: 0.78,
      }));
    }
  }

  const customerFacts = [...byCategory("target_customer"), ...byCategory("icp_signal")];
  let targetCustomers = customerFacts.map((f) => ({
    segment: cleanItemName(String(f.fact)),
    description: cleanMarkdownNoise(String(f.evidence_quote || f.fact || "")).slice(0, 400) || null,
    pain_points: [] as string[],
    source_url: f.source_url || pages[0]?.url || null,
    evidence: cleanMarkdownNoise(String(f.evidence_quote || f.fact || "")).slice(0, 400) || null,
    confidence: typeof f.confidence === "number" ? f.confidence : 0.85,
  })).filter((c) => c.segment.length >= 2);

  if (targetCustomers.length === 0) {
    if (eduSite) {
      targetCustomers = [
        { segment: "Prospective Undergraduate & Postgraduate Students", description: "Students seeking Engineering, Management, Computer Applications, and Diploma admissions", pain_points: ["Career-ready curriculum", "Campus placement opportunities"], source_url: pages[0]?.url || null, evidence: null, confidence: 0.85 },
        { segment: "Research Scholars & Doctoral Candidates", description: "Academics and industry engineers pursuing Ph.D. programs and funded lab research", pain_points: ["Research labs & grants", "Publication & patent support"], source_url: pages[0]?.url || null, evidence: null, confidence: 0.8 },
        { segment: "Corporate Recruiters & Hiring Partners", description: "IT and core engineering companies hiring campus graduates and interns", pain_points: ["Industry-trained talent", "Streamlined campus drives"], source_url: pages[0]?.url || null, evidence: null, confidence: 0.85 },
        { segment: "Junior Colleges & Coaching Institutes (Feeder Network)", description: "12th-grade science colleges and entrance-exam coaching institutes guiding applicants", pain_points: ["Admission counseling clarity", "Campus visits & workshops"], source_url: pages[0]?.url || null, evidence: null, confidence: 0.78 },
      ];
    } else {
      targetCustomers = [
        { segment: "Small & Medium Businesses (SMBs)", description: "Growing local and regional companies modernizing web presence and customer workflows", pain_points: ["Manual inquiry handling", "Lack of automated lead follow-up"], source_url: pages[0]?.url || null, evidence: null, confidence: 0.82 },
        { segment: "Enterprises & Operations Leaders", description: "Organizations looking for custom software, APIs, dashboards, and AI automation", pain_points: ["Disconnected tools", "High operational overhead"], source_url: pages[0]?.url || null, evidence: null, confidence: 0.82 },
      ];
    }
  }

  const themeFacts = byCategory("content_theme");
  let contentThemes = themeFacts.map((f) => ({
    title: cleanItemName(String(f.fact)),
    description: cleanMarkdownNoise(String(f.evidence_quote || f.fact || "")).slice(0, 300) || null,
    source_url: f.source_url || pages[0]?.url || null,
  }));
  if (contentThemes.length === 0) {
    const seenTitles = new Set<string>();
    contentThemes = pages
      .map((p) => {
        const cleanTitle = cleanMarkdownNoise(p.title || "").split(/[|\-–—]/)[0].trim();
        const title = GENERIC_TITLES.test(cleanTitle) || cleanTitle.length < 3
          ? (p.headings?.[0] ? cleanMarkdownNoise(p.headings[0]) : p.page_type.replace(/_/g, " "))
          : cleanTitle;
        const snippet = cleanMarkdownNoise(p.text || "").slice(0, 180);
        return { title: title.slice(0, 120), description: snippet || `Content covered on ${p.url}`, source_url: p.url };
      })
      .filter((t) => {
        const k = t.title.toLowerCase();
        if (!t.title || k.length < 3 || seenTitles.has(k)) return false;
        seenTitles.add(k);
        return true;
      })
      .slice(0, 10);
  }

  let industries = byCategory("industry")
    .map((f) => cleanMarkdownNoise(String(f.fact)).slice(0, 60))
    .filter((v) => v.length >= 2 && v.length <= 60);
  if (industries.length === 0) {
    if (eduSite) {
      industries = ["Higher Education", "Engineering & Technology", "Management & Computer Applications", "Academic Research"];
    } else if (/ai|automation|software|web|app|api|crm/i.test(combinedCorpusText)) {
      industries = ["Software & IT Services", "AI & Business Automation", "Web & Mobile Engineering"];
    } else if (/gst|tax|finance|invoice|compliance/i.test(combinedCorpusText)) {
      industries = ["Financial Technology", "Tax & Compliance", "Enterprise Software"];
    } else {
      industries = ["Professional Services", "Business Solutions"];
    }
  }

  let problemsSolved = byCategory("problem_solved").map((f) => ({
    problem: cleanMarkdownNoise(String(f.fact)).slice(0, 300),
    solution: f.evidence_quote ? cleanMarkdownNoise(String(f.evidence_quote)).slice(0, 350) : null,
    source_url: f.source_url || pages[0]?.url || null,
    evidence: f.evidence_quote ? cleanMarkdownNoise(String(f.evidence_quote)).slice(0, 350) : null,
  })).filter((p) => p.problem.length >= 4);
  if (problemsSolved.length === 0) {
    if (eduSite) {
      problemsSolved = [
        { problem: "Gap between academic theory and industry engineering requirements", solution: `${businessName || "The institution"} provides hands-on labs, industry projects, and placement training`, source_url: pages[0]?.url || null, evidence: tagline || overview.slice(0, 180) },
        { problem: "Limited access to multidisciplinary research and career pathways", solution: "Structured undergraduate, postgraduate, and Ph.D. tracks with dedicated placement support", source_url: pages[0]?.url || null, evidence: null },
      ];
    } else {
      problemsSolved = services.slice(0, 3).map((s) => ({
        problem: `Manual bottlenecks or lack of scalable capability in ${s.name}`,
        solution: s.description || `Tailored ${s.name} delivered end-to-end`,
        source_url: s.source_url,
        evidence: s.evidence,
      }));
    }
  }

  let offers = byCategory("offer").map((f) => ({
    name: cleanItemName(String(f.fact)),
    description: f.evidence_quote ? cleanMarkdownNoise(String(f.evidence_quote)).slice(0, 400) : null,
    source_url: f.source_url || pages[0]?.url || null,
    evidence: null as string | null,
  })).filter((o) => o.name.length >= 2);
  if (offers.length === 0) {
    offers = (eduSite ? products : services).slice(0, 4).map((item) => ({
      name: item.name,
      description: item.description,
      source_url: item.source_url,
      evidence: item.evidence,
    }));
  }

  let pricing = byCategory("pricing").map((f) => ({
    item: cleanItemName(String(f.fact)),
    price: null as string | null,
    source_url: f.source_url || pages[0]?.url || null,
    evidence: f.evidence_quote ? cleanMarkdownNoise(String(f.evidence_quote)).slice(0, 300) : null,
  })).filter((p) => p.item.length >= 2);
  if (pricing.length === 0) {
    const pricingPages = pages.filter((p) => /pric|fee|plan|package|admission/i.test(`${p.url} ${p.title}`));
    for (const p of pricingPages.slice(0, 3)) {
      const priceMatches = (p.text || "").match(/(?:₹|Rs\.?|INR|\$)\s?[\d,]+(?:\s*(?:\/|\-|to|per)\s*[\w\d,]+)?/gi) ?? [];
      for (const pm of priceMatches.slice(0, 4)) {
        pricing.push({ item: cleanMarkdownNoise(p.title || "Plan / Fee").slice(0, 80), price: pm.trim(), source_url: p.url, evidence: pm.trim() });
      }
    }
    if (pricing.length === 0) {
      const refPage = pricingPages[0] ?? pages[0];
      pricing = [{
        item: eduSite ? "Tuition & Program Fees" : "Custom Solution & Service Pricing",
        price: eduSite ? "Published per program / admission inquiry" : "Custom quote based on scope",
        source_url: refPage?.url || null,
        evidence: refPage ? cleanMarkdownNoise(refPage.text || "").slice(0, 200) || null : null,
      }];
    }
  }

  const factLocations = byCategory("location").map((f) => cleanMarkdownNoise(String(f.fact)).slice(0, 120)).filter(Boolean);
  const locations = Array.from(new Set([...factLocations, ...contact.locations])).slice(0, 10);

  let caseStudies = byCategory("case_study").map((f) => ({
    title: cleanItemName(String(f.fact)),
    summary: f.evidence_quote ? cleanMarkdownNoise(String(f.evidence_quote)).slice(0, 400) : null,
    source_url: f.source_url || pages[0]?.url || null,
  })).filter((c) => c.title.length >= 2);
  if (caseStudies.length === 0) {
    caseStudies = pages
      .filter((p) => /portfolio|case|project|work|lab|research|placement|achievement/i.test(`${p.url} ${p.title}`))
      .slice(0, 5)
      .map((p) => ({
        title: cleanMarkdownNoise(p.title || "").split(/[|\-–—]/)[0].trim().slice(0, 120) || "Featured Initiative",
        summary: cleanMarkdownNoise(p.text || "").slice(0, 260) || null,
        source_url: p.url,
      }));
  }

  let testimonials = byCategory("testimonial").map((f) => ({
    quote: cleanMarkdownNoise(String(f.evidence_quote || f.fact)).slice(0, 400),
    author: null as string | null,
    source_url: f.source_url || pages[0]?.url || null,
  })).filter((t) => t.quote.length >= 8);
  if (testimonials.length === 0) {
    for (const p of pages.slice(0, 10)) {
      const q = cleanMarkdownNoise(p.text || "").match(/[“"]([^”"]{25,240})[”"]/);
      if (q?.[1]) {
        testimonials.push({ quote: q[1].trim(), author: null, source_url: p.url });
        if (testimonials.length >= 3) break;
      }
    }
  }

  const signalCategories = ["business_signal", "hiring_signal", "technology_signal", "announcement", "social_proof"];
  let businessSignals = signalCategories
    .flatMap((c) => byCategory(c))
    .map((f) => ({
      signal: cleanMarkdownNoise(String(f.fact)).slice(0, 200),
      evidence: f.evidence_quote ? cleanMarkdownNoise(String(f.evidence_quote)).slice(0, 300) : null,
      source_url: f.source_url || pages[0]?.url || null,
    }))
    .filter((s) => s.signal.length >= 3);

  if (businessSignals.length === 0) {
    const autoSignals: { signal: string; evidence: string | null; source_url: string | null }[] = [];
    if (/(naac|nba|aicte|ugc|iso\s?\d+)/i.test(combinedCorpusText)) {
      const m = combinedCorpusText.match(/((?:NAAC|NBA|AICTE|UGC|ISO)[^\n.]{0,90})/i);
      autoSignals.push({ signal: "Accredited / Recognized Institution", evidence: m?.[1]?.trim() ?? null, source_url: pages[0]?.url ?? null });
    }
    if (/(placement|recruit|campus drive|alumni|companies visited)/i.test(combinedCorpusText)) {
      autoSignals.push({ signal: "Active Placement & Corporate Recruiting Ecosystem", evidence: "Campus placement and industry recruitment programs identified on site", source_url: pages[0]?.url ?? null });
    }
    if (/(react|next\.?js|node|python|whatsapp|ai|automation|api|cloud)/i.test(combinedCorpusText)) {
      autoSignals.push({ signal: "Modern AI & Web Technology Stack", evidence: "Technical capabilities in automation, web platforms, and API integrations", source_url: pages[0]?.url ?? null });
    }
    if (socialLinks.length > 0) {
      autoSignals.push({ signal: `Active across ${socialLinks.length} social / messaging channel(s)`, evidence: socialLinks.map((s) => s.platform).join(", "), source_url: pages[0]?.url ?? null });
    }
    businessSignals = autoSignals;
  }

  const voiceFacts = byCategory("brand_voice").map((f) => cleanMarkdownNoise(String(f.fact)).slice(0, 80)).filter(Boolean);
  const brandVoice = voiceFacts.length > 0
    ? voiceFacts
    : eduSite
      ? ["Academic & Credible", "Student-Focused", "Innovation-Driven", "Career-Oriented"]
      : ["Clear & Direct", "Solution-Oriented", "Practical", "Trustworthy"];

  const competitors = byCategory("competitor").map((f) => ({
    name: cleanItemName(String(f.fact)),
    website_url: null as string | null,
    reason: cleanMarkdownNoise(String(f.fact)).slice(0, 300),
    source_url: f.source_url || pages[0]?.url || null,
    evidence_quote: f.evidence_quote ? cleanMarkdownNoise(String(f.evidence_quote)).slice(0, 300) : null,
    evidence_type: "mentioned_on_website" as const,
    confidence: 0.8,
  })).filter((c) => c.name.length >= 2);

  const contactInfo = (contact.email || contact.phone || contact.address)
    ? { email: contact.email, phone: contact.phone, address: contact.address, source_url: contact.contactSourceUrl }
    : null;

  const valueProposition = cleanMarkdownNoise(
    String(byCategory("value_proposition")[0]?.fact ?? (tagline && !GENERIC_TITLES.test(tagline) ? tagline : overview))
  ).slice(0, 500);

  const derivedSocials = [...socialLinks];
  if (derivedSocials.length === 0) {
    for (const p of pages.slice(0, 10)) {
      const matches = (p.text || "").match(/https?:\/\/(?:www\.)?(?:instagram\.com|facebook\.com|linkedin\.com\/(?:company|in)|wa\.me|t\.me|twitter\.com|x\.com|youtube\.com|github\.com)\/[A-Za-z0-9_.\-/]+/gi) ?? [];
      for (const u of matches) {
        const cleanU = u.replace(/[),.'"]+$/, "");
        if (!derivedSocials.some((s) => s.url === cleanU)) {
          const platform = cleanU.includes("instagram") ? "instagram"
            : cleanU.includes("facebook") ? "facebook"
            : cleanU.includes("linkedin") ? "linkedin"
            : cleanU.includes("wa.me") ? "whatsapp"
            : cleanU.includes("t.me") ? "telegram"
            : cleanU.includes("youtube") ? "youtube"
            : cleanU.includes("github") ? "github" : "twitter";
          derivedSocials.push({ platform, url: cleanU, source_url: p.url });
        }
      }
    }
  }

  return {
    task: "website_analysis",
    business_name: businessName,
    tagline,
    overview,
    services: services.slice(0, 20),
    products: products.slice(0, 20),
    target_customers: targetCustomers.slice(0, 10),
    industries: Array.from(new Set(industries)).slice(0, 10),
    problems_solved: problemsSolved.slice(0, 10),
    value_proposition: valueProposition,
    offers: offers.slice(0, 10),
    pricing: pricing.slice(0, 10),
    locations,
    social_profiles: derivedSocials.map((s) => ({ platform: s.platform, url: s.url, source_url: s.source_url || null })).slice(0, 20),
    case_studies: caseStudies.slice(0, 10),
    testimonials: testimonials.slice(0, 10),
    contact_info: contactInfo,
    content_themes: contentThemes.slice(0, 15),
    business_signals: businessSignals.slice(0, 10),
    brand_voice: brandVoice.slice(0, 10),
    tone: eduSite ? "Academic, credible, and approachable" : "Clear, practical, and solution-focused",
    competitors: competitors.slice(0, 10),
    suggested_competitors: [],
    confidence: 0.85,
  };
}

function mergeAnalysisWithExtracted(
  primary: Record<string, any>,
  extracted: Record<string, any>
): Record<string, any> {
  const pickStr = (a: unknown, b: unknown, maxLen: number) => {
    const cleanA = typeof a === "string"
      ? cleanMarkdownNoise(a).replace(/^(?:the\s+)?(?:business|company|organization|institution)\s+name\s+(?:is|:)\s*/i, "").trim()
      : "";
    if (cleanA && !GENERIC_TITLES.test(cleanA)) return cleanA.slice(0, maxLen);
    const cleanB = typeof b === "string" ? cleanMarkdownNoise(b) : "";
    return cleanB ? cleanB.slice(0, maxLen) : null;
  };
  const pickArr = <T>(a: unknown, b: unknown, max: number): T[] =>
    Array.isArray(a) && a.length > 0 ? a.slice(0, max) : Array.isArray(b) ? b.slice(0, max) : [];

  const mergedContact = {
    email: typeof primary.contact_info?.email === "string" ? primary.contact_info.email : extracted.contact_info?.email ?? null,
    phone: typeof primary.contact_info?.phone === "string" ? primary.contact_info.phone : extracted.contact_info?.phone ?? null,
    address: typeof primary.contact_info?.address === "string" ? primary.contact_info.address : extracted.contact_info?.address ?? null,
    source_url: typeof primary.contact_info?.source_url === "string" ? primary.contact_info.source_url : extracted.contact_info?.source_url ?? null,
  };

  return {
    task: "website_analysis",
    business_name: pickStr(primary.business_name, extracted.business_name, 200),
    tagline: pickStr(primary.tagline, extracted.tagline, 500),
    overview: pickStr(primary.overview, extracted.overview, 2000),
    services: pickArr(primary.services, extracted.services, 20),
    products: pickArr(primary.products, extracted.products, 20),
    target_customers: pickArr(primary.target_customers, extracted.target_customers, 10),
    industries: pickArr<string>(primary.industries, extracted.industries, 10).map((s) => String(s).slice(0, 80)),
    problems_solved: pickArr(primary.problems_solved, extracted.problems_solved, 10),
    value_proposition: pickStr(primary.value_proposition, extracted.value_proposition, 2000),
    offers: pickArr(primary.offers, extracted.offers, 10),
    pricing: pickArr(primary.pricing, extracted.pricing, 10),
    locations: pickArr(primary.locations, extracted.locations, 10),
    social_profiles: pickArr(primary.social_profiles, extracted.social_profiles, 20),
    case_studies: pickArr(primary.case_studies, extracted.case_studies, 10),
    testimonials: pickArr(primary.testimonials, extracted.testimonials, 10),
    contact_info: (mergedContact.email || mergedContact.phone || mergedContact.address) ? mergedContact : null,
    content_themes: pickArr(primary.content_themes, extracted.content_themes, 15),
    business_signals: pickArr(primary.business_signals, extracted.business_signals, 10),
    brand_voice: pickArr(primary.brand_voice, extracted.brand_voice, 10),
    tone: pickStr(primary.tone, extracted.tone, 300),
    competitors: pickArr(primary.competitors, extracted.competitors, 10),
    ...(Array.isArray(primary.suggested_competitors) ? { suggested_competitors: primary.suggested_competitors.slice(0, 10) } : {}),
    confidence: typeof primary.confidence === "number" && primary.confidence >= 0 && primary.confidence <= 1 ? primary.confidence : (extracted.confidence ?? 0.85),
  };
}

function chunkCorpus(pages: CorpusPage[]): CorpusPage[][] {
  const prioritized = prioritizeCorpus(pages, 24);
  const chunks: CorpusPage[][] = [];
  const chunkSize = 6;
  for (let i = 0; i < prioritized.length; i += chunkSize) {
    chunks.push(prioritized.slice(i, i + chunkSize));
    if (chunks.length >= 4) break;
  }
  return chunks.length > 0 ? chunks : [pages.slice(0, 6)];
}

async function analyzeWebsite(
  provider: ReturnType<typeof getActiveProvider>,
  pages: CorpusPage[],
  socialLinks: { platform: string; url: string; source_url: string }[],
  siteType: string = "business",
  extraInfo: { emails?: string[]; phones?: string[] } = {}
): Promise<{ analysis: Record<string, any>; mode: string; partial: boolean }> {
  const ANALYSIS_DEADLINE_MS = 65_000;
  const startedAt = Date.now();
  const chunks = chunkCorpus(pages);
  const allFacts: Record<string, any>[] = [];

  await Promise.all(
    chunks.map(async (chunk) => {
      const factsPrompt = buildWebsiteFactsPrompt(chunk, siteType);
      try {
        const rawFacts = await provider.completeJson({
          ...factsPrompt,
          reasoningEffort: "none",
          timeoutMs: 25_000,
          maxAttempts: 1,
        });
        if (rawFacts && Array.isArray(rawFacts.facts)) {
          allFacts.push(...rawFacts.facts);
        }
      } catch (err: any) {
        console.warn(`[LIB:ai:website-scanner] fact extraction chunk failed (${err?.message}) — continuing`);
      }
    })
  );

  const seenFacts = new Set<string>();
  const dedupedFacts = allFacts.filter((fact) => {
    const key = `${fact.category}:${String(fact.fact).slice(0, 120)}`;
    if (seenFacts.has(key)) return false;
    seenFacts.add(key);
    return true;
  });

  const deterministicAnalysis = synthesizeFromFacts(dedupedFacts, pages, siteType, socialLinks, extraInfo);
  const remainingMs = ANALYSIS_DEADLINE_MS - (Date.now() - startedAt);

  if (remainingMs >= 10_000) {
    const synthesisPrompt =
      dedupedFacts.length > 0
        ? buildWebsiteSynthesisPrompt(dedupedFacts, socialLinks, siteType)
        : buildWebsiteScanPrompt(pages.slice(0, 6), socialLinks, siteType);

    try {
      const rawAnalysis = await provider.completeJson({
        ...synthesisPrompt,
        reasoningEffort: "none",
        timeoutMs: Math.min(35_000, remainingMs),
        maxAttempts: 1,
      });
      const merged = mergeAnalysisWithExtracted(rawAnalysis, deterministicAnalysis);
      const analysisValidation = validateAiOutput(websiteAnalysisSchema, merged);
      if (analysisValidation.success) {
        return {
          analysis: analysisValidation.data as Record<string, any>,
          mode: `multi-stage (${chunks.length} chunks, ${dedupedFacts.length} facts)`,
          partial: false,
        };
      }
    } catch (err: any) {
      console.warn(`[LIB:ai:website-scanner] LLM synthesis call failed: ${err?.message} — using resilient synthesis`);
    }
  }

  return {
    analysis: deterministicAnalysis,
    mode: `multi-stage (${chunks.length} chunks, ${dedupedFacts.length} facts, resilient)`,
    partial: false,
  };
}

async function storeScanPages(supabase: any, scanId: string, userId: string, pages: any[]): Promise<void> {
  const rows = pages.map((page) => ({
    scan_id: scanId,
    user_id: userId,
    url: page.url,
    canonical_url: page.canonical_url ?? null,
    page_title: page.title ?? null,
    page_type: page.page_type ?? "other",
    depth: page.depth ?? 0,
    content_hash: page.content_hash ?? null,
    content:
      (page.text ?? "") +
      (typeof page.js_content === "string" && page.js_content
        ? `\n\n--- SITE CONTENT RECOVERED FROM JAVASCRIPT BUNDLES ---\n${page.js_content.slice(0, 30000)}`
        : ""),
    status: "crawled",
    http_status: page.http_status ?? null,
  }));
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50);
    const { error } = await supabase.from("website_scan_pages").insert(batch);
    if (error) console.error(`[LIB:ai:website-scanner] failed to store pages batch: ${error.message}`);
  }
}

export async function runWebsiteScan(scanId: string, userId: string): Promise<void> {
  const supabase = adminClient();
  const { data: scan } = await supabase
    .from("website_scans")
    .select("*")
    .eq("id", scanId)
    .maybeSingle();

  if (!scan) return;

  try {
    await setScanStatus(supabase, scanId, "SCANNING");
    const crawl = await crawlWebsite(scan.url);

    if (crawl.pages.length === 0) {
      await setScanStatus(supabase, scanId, "FAILED", {
        error_message: crawl.error ?? "No useful public content found",
        pages_discovered: crawl.stats.discovered,
        pages_scanned: 0,
        completed_at: new Date().toISOString(),
      });
      return;
    }

    await setScanStatus(supabase, scanId, "EXTRACTING", {
      pages_discovered: crawl.stats.discovered,
      pages_scanned: crawl.stats.scanned,
    });

    await storeScanPages(supabase, scanId, userId, crawl.pages);

    await finalizeScanFromStoredPages(supabase, scanId, userId);
  } catch (error: any) {
    await setScanStatus(supabase, scanId, "FAILED", {
      error_message: error?.message ?? "Scan failed",
      completed_at: new Date().toISOString(),
    });
  }
}

export function detectSiteType(pages: { page_type: string; url?: string; title?: string }[]): string {
  const counts: Record<string, number> = {};
  for (const page of pages) {
    const type = page.page_type ?? "other";
    counts[type] = (counts[type] ?? 0) + 1;
  }
  const has = (type: string) => (counts[type] ?? 0) > 0;
  if (has("product") || has("collection") || has("category")) return "ecommerce";
  if (has("documentation") || has("reference") || has("docs")) return "documentation";
  // Education sites rarely emit education page_types — detect from URLs/titles.
  const eduHits = pages.filter((p) =>
    /college|university|school|course|program|admission|syllabus|placement|faculty|semester|phd|mba|btech|b\.tech/i.test(
      `${p.url ?? ""} ${p.title ?? ""}`
    )
  ).length;
  if (eduHits >= 3 || (eduHits >= 1 && pages.length <= 12)) return "education";
  if (has("blog") || has("article") || has("news")) return "content";
  if (has("portfolio") || has("case_study") || has("work")) return "portfolio";
  if (has("pricing") || has("services") || has("solution") || has("product")) return "business";
  return "business";
}

export async function finalizeScanFromStoredPages(
  supabase: any,
  scanId: string,
  userId: string
): Promise<void> {
  const { data: scan } = await supabase
    .from("website_scans")
    .select("*")
    .eq("id", scanId)
    .maybeSingle();
  if (!scan) return;

  // Never resurrect a superseded/cancelled scan: rapid re-scans mark older
  // rows FAILED, but their crawlers still finish and call back. Finalizing
  // them would flip dead rows to COMPLETED with half-baked results.
  if (scan.status === "FAILED" || scan.status === "CANCELLED") {
    console.log(`[scan] ${scanId} already ${scan.status} — finalize skipped (superseded)`);
    return;
  }

  try {
    const { data: pageRows, error: pageError } = await supabase
      .from("website_scan_pages")
      .select("*")
      .eq("scan_id", scanId)
      .eq("status", "crawled")
      .order("depth", { ascending: true });

    if (pageError) throw new Error(pageError.message);
    // Drop junk shells (<30 words: staging leftovers, blocked renders) from
    // the analysis corpus — they dilute facts and waste LLM budget. Rows stay
    // in DB for audit; only real content feeds the analysis.
    const pages = (pageRows ?? []).filter((p: any) => (p.word_count ?? 0) >= 30);
    if (pages.length === 0) {
      await setScanStatus(supabase, scanId, "FAILED", {
        error_message: "No readable page content found (site may block crawlers or need JS rendering)",
        completed_at: new Date().toISOString(),
      });
      return;
    }

    const renderedCount = pages.filter((page: any) => page.rendered === true).length;
    const wordCount = pages.reduce((sum: number, page: any) => sum + (page.word_count ?? 0), 0);
    await setScanStatus(supabase, scanId, "ANALYZING", {
      pages_rendered: renderedCount,
      pages_scanned: pages.length,
      pages_discovered: (scan.pages_discovered ?? 0) > 0 ? scan.pages_discovered : pages.length,
    });

    const provider = getActiveProvider();
    const siteType = detectSiteType(
      pages.map((p: any) => ({ page_type: p.page_type, url: p.url, title: p.page_title ?? p.title ?? "" }))
    );

    const socialLinks: { platform: string; url: string; source_url: string }[] = [];
    const emails: string[] = [];
    const phones: string[] = [];
    for (const page of pages) {
      if (Array.isArray(page.social_links)) {
        for (const s of page.social_links) {
          if (s?.url && !socialLinks.some((l) => l.url === s.url)) {
            socialLinks.push({ platform: s.platform || "social", url: s.url, source_url: page.url });
          }
        }
      }
      if (Array.isArray(page.emails)) {
        for (const e of page.emails) {
          if (e && typeof e === "string" && !emails.includes(e)) emails.push(e);
        }
      }
      if (Array.isArray(page.phones)) {
        for (const ph of page.phones) {
          if (ph && typeof ph === "string" && !phones.includes(ph)) phones.push(ph);
        }
      }
    }

    const corpus = toCorpusPages(
      pages.map((page: any) => {
        let title = (page.page_title ?? page.title ?? "").trim();
        if (!title && page.url) {
          try {
            const u = new URL(page.url);
            title = u.pathname.replace(/^\/+|\/+$/g, "").replace(/[-_]/g, " ");
          } catch {}
        }
        return {
          url: page.url,
          title: title || "Home",
          page_type: page.page_type ?? "other",
          headings: extractHeadingsFromText(page.content || ""),
          text: typeof page.content === "string" ? page.content : "",
        };
      })
    );

    const { analysis, mode, partial } = await analyzeWebsite(
      provider,
      corpus,
      socialLinks,
      siteType,
      { emails, phones }
    );

    const results: Record<string, any> = {
      ...analysis,
      scanned_url: scan.url,
      pages_crawled: pages.length,
      pages_discovered: scan.pages_discovered ?? pages.length,
      pages_rendered: renderedCount,
      site_type: siteType,
      word_count: wordCount,
      crawl_stats: {
        discovered: scan.pages_discovered ?? pages.length,
        scanned: pages.length,
        rendered: renderedCount,
        failed: (scan.results?.crawl_stats?.failed as number) ?? 0,
        robotsSkipped: (scan.results?.crawl_stats?.robotsSkipped as number) ?? 0,
        duplicates: (scan.results?.crawl_stats?.duplicates as number) ?? 0,
      },
      social_links: scan.results?.social_links ?? socialLinks,
      documents: scan.results?.documents ?? [],
      js_rendered: renderedCount > 0,
      model: provider.model,
      model_version: provider.modelVersion,
      prompt_version: WEBSITE_SCAN_PROMPT_VERSION,
      analysis_mode: mode,
      partial: partial === true,
    };

    let contextSyncError: string | null = null;
    let contextUpdated = false;
    let contextSkipped: string | null = null;
    try {
      // Profile-anchored sync: apni site → context refresh; kisi aur ki
      // site → view-only (hijack-proof). First run hamesha fill karta hai.
      let profileWebsite: string | null = null;
      let hasCurated = false;
      try {
        const { data: prof } = await supabase
          .from("profiles")
          .select("website")
          .eq("id", userId)
          .maybeSingle();
        profileWebsite = (prof as any)?.website ?? null;
        const { data: ctx } = await supabase
          .from("business_context")
          .select("services")
          .eq("user_id", userId)
          .maybeSingle();
        hasCurated = Array.isArray((ctx as any)?.services) && (ctx as any).services.length > 0;
      } catch {}
      const gate = shouldSyncContext(scan.url, profileWebsite, hasCurated);
      if (gate.sync) {
        contextUpdated = await syncBusinessContext(supabase, userId, results);
      } else {
        contextSkipped = gate.reason;
      }
    } catch (error: any) {
      contextSyncError = error?.message ?? "unknown context sync error";
    }

    // Surface the skip reason on the scan itself so the UI can explain why
    // the business profile was left untouched (prospect scan).
    if (contextSkipped) {
      results.context_sync_skipped = contextSkipped;
    }
    if (contextSyncError) {
      results.context_sync_error = contextSyncError;
    }

    await setScanStatus(supabase, scanId, partial ? "PARTIAL" : "COMPLETED", {
      results,
      pages_crawled: pages.length,
      pages_discovered: scan.pages_discovered ?? pages.length,
      pages_rendered: renderedCount,
      error_message: partial ? "Partial scan — LLM timed out, see results._partial_reason" : null,
      context_synced_at: contextUpdated ? new Date().toISOString() : null,
      completed_at: new Date().toISOString(),
    });
  } catch (error: any) {
    await setScanStatus(supabase, scanId, "FAILED", {
      error_message: error?.message ?? "Analysis failed",
      completed_at: new Date().toISOString(),
    });
  }
}

/**
 * Profile-anchored sync gate (pure, tested).
 *
 * "Meri site" vs "kisi ki site": scan result business_context me sirf tab
 * jata hai jab scanned domain user ki profile website se match kare, ya jab
 * user ka context abhi bilkul khaali ho (first-run onboarding). Prospect /
 * client sites hamesha view-only rehti hain — unka result website_scans me
 * safe hai, par owner profile hijack nahi hota.
 */
export function shouldSyncContext(
  scannedUrl: string | null | undefined,
  profileWebsite: string | null | undefined,
  hasCuratedContext: boolean
): { sync: boolean; reason: string } {
  if (!hasCuratedContext) {
    return { sync: true, reason: "first-run: filling empty business context" };
  }
  const reg = (u: string | null | undefined): string | null => {
    try {
      if (!u) return null;
      const s = String(u).trim();
      const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
      const host = new URL(withProto).hostname.toLowerCase();
      if (!host || host === "localhost") return null;
      const parts = host.split(".").filter(Boolean);
      return parts.length >= 2 ? parts.slice(-2).join(".") : host;
    } catch {
      return null;
    }
  };
  const scanned = reg(scannedUrl);
  const owned = reg(profileWebsite);
  if (scanned && owned && scanned === owned) {
    return { sync: true, reason: `domain match: ${scanned} is the owner's website` };
  }
  if (!owned) {
    return { sync: false, reason: "no website set in profile — scan kept view-only (set your website in Settings to auto-sync)" };
  }
  return { sync: false, reason: `prospect scan (${scanned ?? "unknown domain"}) — owner profile untouched` };
}

async function syncBusinessContext(supabase: any, userId: string, results: Record<string, any>): Promise<boolean> {
  const updates: Record<string, any> = { updated_at: new Date().toISOString() };

  if (typeof results.business_name === "string" && results.business_name.trim()) {
    // Sanitize LLM prompt-leak prefixes ("Business name is X", "The company X").
    const cleanName = results.business_name
      .trim()
      .replace(/^(business name is|the company is called|company name:?|called)\s+/i, "")
      .trim();
    if (cleanName) {
      updates.business_name = cleanName;
    }
  }
  if (typeof results.overview === "string" && results.overview.trim()) {
    // Combine overview + tagline + value_proposition into a rich description
    // so the AI replies carry the full business context, not just one snippet.
    const parts: string[] = [results.overview.trim()];
    if (typeof results.tagline === "string" && results.tagline.trim()) {
      parts.unshift(results.tagline.trim());
    }
    if (typeof results.value_proposition === "string" && results.value_proposition.trim()) {
      parts.push("Value proposition: " + results.value_proposition.trim());
    }
    updates.description = parts.join("\n\n").slice(0, 8000);
  }
  if (Array.isArray(results.services) && results.services.length > 0) {
    updates.services = results.services.map((s: Record<string, any>) => ({
      name: s.name,
      description: s.description ?? null,
    }));
  }
  if (Array.isArray(results.products) && results.products.length > 0) {
    updates.products = results.products.map((p: Record<string, any>) => ({
      name: p.name,
      description: p.description ?? null,
    }));
  }
  if (Array.isArray(results.target_customers) && results.target_customers.length > 0) {
    updates.target_audience = results.target_customers.map((t: Record<string, any>) => ({
      segment: t.segment,
      description: t.description ?? null,
      pain_points: t.pain_points ?? [],
    }));
  }
  if (Array.isArray(results.industries) && results.industries.length > 0) {
    updates.industries = results.industries;
  }
  if (Array.isArray(results.locations) && results.locations.length > 0) {
    updates.locations = results.locations;
  }
  if (results.offer && typeof results.offer === "object" && Object.keys(results.offer).length > 0) {
    updates.offer = results.offer;
  }
  if (typeof results.value_proposition === "string" && results.value_proposition.trim()) {
    updates.offer = { ...(updates.offer ?? {}), value_proposition: results.value_proposition.trim() };
  }
  if (Array.isArray(results.pricing) && results.pricing.length > 0) {
    updates.pricing = { items: results.pricing };
  }
  if (Array.isArray(results.brand_voice) && results.brand_voice.length > 0) {
    updates.brand_voice = results.brand_voice;
  }
  if (typeof results.tone === "string" && results.tone.trim()) {
    updates.tone = results.tone.trim();
  }

  if (Object.keys(updates).length <= 1) return false;

  const { data: existing } = await supabase
    .from("business_context")
    .select("id, business_name, description, services, products, target_audience, industries, locations, offer, pricing, brand_voice, tone")
    .eq("user_id", userId)
    .maybeSingle();

  // Founder-curated rows (services already set) are NEVER clobbered by a
  // later scan: any field that already has a value keeps it; the scan only
  // fills genuinely empty fields. This stops a prospect-site scan from
  // hijacking the owner's business profile (name/location/audience).
  if (existing) {
    const cur = existing as any;
    const has = (v: any) =>
      Array.isArray(v) ? v.length > 0
      : v && typeof v === "object" ? Object.keys(v).length > 0
      : typeof v === "string" ? v.trim().length > 0 : v != null;
    const curated = Array.isArray(cur.services) && cur.services.length > 0;
    if (curated) {
      for (const key of Object.keys(updates)) {
        if (key === "updated_at") continue;
        if (has(cur[key])) delete updates[key];
      }
    } else {
      const existingServices = Array.isArray(cur.services) ? cur.services : [];
      const existingAudience = Array.isArray(cur.target_audience) ? cur.target_audience : [];
      if (existingServices.length > 0) delete updates.services;
      if (existingAudience.length > 0) delete updates.target_audience;
    }
    if (Object.keys(updates).length <= 1) return false;
  }

  if (existing) {
    const { error } = await supabase.from("business_context").update(updates).eq("user_id", userId);
    if (error) throw new Error(`business_context update failed: ${error.message}`);
  } else {
    const { error } = await supabase
      .from("business_context")
      .insert({ user_id: userId, ...updates })
      .select()
      .single();
    if (error) throw new Error(`business_context insert failed: ${error.message}`);
  }

  return true;
}
