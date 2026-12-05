# DataBuks — Autonomous AI Revenue, Lead Intelligence & Omnichannel Growth OS

> **One-line summary:** DataBuks turns a company's public website into a fully grounded AI growth engine that discovers verified high-intent leads, detects actionable digital gaps, runs compliant multi-channel outreach (WhatsApp, Social, Email), qualifies buyers in real time, and schedules revenue-ready meetings automatically.

**Live Platform:** [`databuks-frontend.vercel.app`](https://databuks-frontend.vercel.app)

---

## Quick Navigation

- [Part I — Executive Overview (Non-Technical & Investors)](#part-i--executive-overview-non-technical--investors)
  - [The Problem We Solve](#the-problem-we-solve)
  - [How DataBuks Works](#how-databuks-works)
  - [Key Moats & Defensibility](#key-moats--defensibility)
  - [Product Suite at a Glance](#product-suite-at-a-glance)
- [Part II — System Architecture & Flow Diagrams](#part-ii--system-architecture--flow-diagrams)
  - [1. Distributed Multi-Service Architecture](#1-distributed-multi-service-architecture)
  - [2. Website Intelligence & Grounding Pipeline](#2-website-intelligence--grounding-pipeline)
  - [3. Autonomous Lead Discovery & Deterministic Scoring Pipeline](#3-autonomous-lead-discovery--deterministic-scoring-pipeline)
  - [4. Omnichannel WhatsApp Sales & Owner Assistant Engine](#4-omnichannel-whatsapp-sales--owner-assistant-engine)
  - [5. Core Data Architecture](#5-core-data-architecture)
- [Part III — Technical Deep Dive & Engineering Reference](#part-iii--technical-deep-dive--engineering-reference)
  - [Repository & Microservice Topology](#repository--microservice-topology)
  - [AI Provider Routing & Unit Economics](#ai-provider-routing--unit-economics)
  - [Deterministic Lead Scoring Formula](#deterministic-lead-scoring-formula)
  - [Security, Isolation & Production Guardrails](#security-isolation--production-guardrails)
  - [Autonomous Scheduled Workflows (Cron Engine)](#autonomous-scheduled-workflows-cron-engine)
  - [Local Development, Environment & Test Suite](#local-development-environment--test-suite)

---

## Part I — Executive Overview (Non-Technical & Investors)

### The Problem We Solve

Small-to-mid-sized businesses (SMBs), service agencies, and B2B teams typically duct-tape **6 to 10 disconnected subscriptions** just to keep a sales pipeline moving:
- A static scraper or directory tool for lists (full of stale or off-target contacts)
- Generic AI copywriters that hallucinate services a company does not actually offer
- Separate WhatsApp tools, social schedulers, cold email tools, and spreadsheets
- Manual SDR labor to follow up, qualify replies, and book calendar calls

Result: **high SaaS spend, low reply rates, hallucinated outreach, and leaked revenue.**

### How DataBuks Works

DataBuks consolidates the entire **Research -> Discovery -> Outreach -> Qualification -> Meeting** lifecycle into a single self-operating loop:

1. **Zero-Config Business Onboarding (`/dashboard/website`):** Paste your business URL once. Our browser-backed crawler extracts your live pages, services, pricing, testimonials, target segments, brand voice, and social presence to build a single **grounded Business Context**.
2. **Evidence-Backed Lead Discovery (`/dashboard/find-leads`):** Instead of blind scraping, DataBuks generates localized and regional queries tailored to your ideal customer profile (ICP), pulls live businesses from Google Maps, Web Search, and directories, resolves duplicate identities, and inspects each prospect's digital footprint.
3. **Actionable Opportunity Detection:** Every discovered business is audited automatically for concrete digital gaps (`WEBSITE_GAP`, `WHATSAPP_GAP`, `BOOKING_GAP`, `LEAD_CAPTURE_GAP`, `AUTOMATION_GAP`, `FOLLOW_UP_GAP`, etc.) and scored deterministically before outreach begins.
4. **Autonomous Omnichannel Execution:** Based on verified contact channels, DataBuks drafts and dispatches tailored outreach across **WhatsApp**, **Instagram**, **Facebook**, **LinkedIn**, and **Email**, routed through human-approval gates or automated schedules.
5. **Real-Time AI Sales & Founder Assistant:** Connected WhatsApp sessions handle inbound lead conversations, qualify prospects through structured funnel stages (`DISCOVERED -> ENRICHED -> CONTACTED -> CONVERSATION -> QUALIFIED -> MEETING`), book meetings, and send daily executive summaries directly to the business owner.

### Key Moats & Defensibility

| Dimension | Generic AI Outreach Tools | DataBuks Architecture |
| :--- | :--- | :--- |
| **Grounding & Accuracy** | Prompt-only LLMs that fabricate capabilities | **Evidence-first synthesis**: facts, competitors, and pitches are locked to extracted site evidence (`website_pages`) |
| **Lead Filtering** | Raw keyword lists with noisy false positives | **Deterministic 7-factor scoring** + geo-mismatch filtering + shortlisted AI industry & competitor exclusion |
| **Unit Economics** | Locked into expensive single-vendor API bills | **Fast-lane multi-provider failover** (`Gemini` -> `Apmix` -> `TokenHarbor / DeepSeek V4.1 Flash free tier`) |
| **WhatsApp Native** | Paid per-template third-party BSP markups | Dedicated Railway **Baileys WebSocket cluster** with QR pairing, persistent DB auth state, and AI retry queue |
| **Safety & Governance** | Risk of spam bans and duplicate blasts | Daily outreach caps, duplicate-window cooldowns, idempotency keys, SSRF blocking, and full audit logging |

### Product Suite at a Glance

| Module | Dashboard Route | Core Value Delivered |
| :--- | :--- | :--- |
| **Command Center** | `/dashboard` | Live pipeline KPIs, qualified lead counts, conversations, and active automation pulse |
| **Website Intelligence** | `/dashboard/website` | Deep JS-rendered crawl, products/services matrix, brand voice, audience segments, and grounded competitors |
| **Find Leads & Discovery** | `/dashboard/find-leads`, `/dashboard/leads` | Automated prospect sourcing, opportunity-gap tagging, transparent scorecards, and funnel management |
| **Social Command & Discovery** | `/dashboard/socials`, `/dashboard/socials/discovery` | Composio OAuth connections (Instagram, Facebook, LinkedIn), automated publishing, and social monitoring |
| **Content & Approvals** | `/dashboard/content`, `/dashboard/approvals` | AI post copy + Edge image generation with human-in-the-loop review before publishing |
| **Inbox & WhatsApp AI** | `/dashboard/conversations` | Live WhatsApp Web QR pairing, autonomous lead replies, meeting booking, and Owner Assistant mode |
| **Analytics & Governance** | `/dashboard/analytics`, `/dashboard/settings` | Funnel conversion metrics, provider health, automation toggles, and outreach safety thresholds |

---

## Part II — System Architecture & Flow Diagrams

### 1. Distributed Multi-Service Architecture

DataBuks runs an event-driven, multi-runtime architecture separating serverless control plane logic (Vercel) from stateful browser crawling and persistent WebSocket messaging (Railway) and edge inference (Cloudflare Workers), all coordinated through Supabase PostgreSQL.

```mermaid
flowchart TB
    User["Business Owner / Investor Browser"] --> NextApp["Next.js 15 App Router & API Gateway (Vercel)"]
    VercelCron["Vercel Cron Scheduler (10 Autonomous Jobs)"] --> NextApp

    subgraph Stateful["Railway Stateful Microservices"]
        Crawler["crawler-service (Python FastAPI + Crawl4AI / Playwright)"]
        Baileys["baileys-server (Node 22 + Express + Baileys WebSockets)"]
    end

    subgraph Edge["Cloudflare Edge"]
        ImgWorker["databuks-worker (Cloudflare AI Image Generation + KV Cache)"]
    end

    subgraph DataPlane["Supabase Cloud"]
        SupaAuth["Supabase Auth & Middleware SSR"]
        SupaDB[("PostgreSQL + Row-Level Security")]
        SupaStore["Supabase Storage"]
    end

    subgraph ExternalAI["AI Failover & Third-Party APIs"]
        LLM["Multi-LLM Router: Gemini -> Apmix -> TokenHarbor (DeepSeek V4.1 Flash)"]
        Discovery["Google Maps Places API / Google Search / Directories"]
        Composio["Composio v3.1 (Instagram, Facebook, LinkedIn OAuth & Actions)"]
        WhatsAppNet["WhatsApp Network"]
        Telegram["Telegram Bot"]
    end

    NextApp <--> SupaAuth
    NextApp <--> SupaDB
    NextApp --> SupaStore

    NextApp -- "POST /crawl (CRAWLER_SERVICE_KEY)" --> Crawler
    Crawler -- "Per-page evidence + callback POST /api/ai/website/analyze" --> NextApp
    Crawler --> SupaDB

    NextApp -- "Send / Status / QR (BAILEYS_API_KEY)" --> Baileys
    Baileys -- "Inbound msgs webhook POST /api/ai/whatsapp/webhook" --> NextApp
    Baileys <--> WhatsAppNet
    Baileys --> SupaDB

    NextApp --> ImgWorker
    NextApp --> LLM
    NextApp --> Discovery
    NextApp --> Composio
    NextApp --> Telegram
```

---

### 2. Website Intelligence & Grounding Pipeline

To guarantee every AI output reflects reality (even on client-rendered React/Next/SPA sites), crawling uses headless Chromium (`Playwright`) behind an `asyncio.Semaphore(1)` memory guard and merges deterministic HTML/JS evidence with structured LLM synthesis.

```mermaid
sequenceDiagram
    autonumber
    actor Owner as User (/dashboard/website)
    participant API as Next.js (/api/ai/website/scan)
    participant DB as Supabase (website_scans & website_pages)
    participant Rail as Railway crawler-service (FastAPI + Playwright)
    participant AI as Multi-LLM Failover (DeepSeek / Gemini / Apmix)

    Owner->>API: Submit Target URL
    API->>API: SSRF validation & normalize URL
    API->>DB: Create website_scans row (status: CRAWLING)
    API->>Rail: Dispatch crawl job (HMAC / CRAWLER_SERVICE_KEY)

    Note over Rail: Acquire crawler_lock & Playwright Semaphore(1)
    Rail->>Rail: Fetch robots.txt & XML sitemaps (+ JS-bundle route fallback)
    loop Up to target page budget
        Rail->>Rail: Headless render & extract text, links, contacts, social hosts
        Rail->>DB: Upsert structured page rows into website_pages
    end

    Rail->>API: Callback POST /api/ai/website/analyze
    API->>DB: Load all website_pages & factual signals
    API->>AI: Structured JSON extraction (Services, Audience, Brand Voice, Competitors)
    AI-->>API: Structured analysis payload
    API->>API: mergeAnalysisWithExtracted() (locks verified contacts & site-type facts)
    API->>DB: Save business_contexts & mark scan COMPLETED
    Owner-->>API: Auto-refresh polls /api/ai/website/scan/[id] (with stale-scan auto-heal)
```

---

### 3. Autonomous Lead Discovery & Deterministic Scoring Pipeline

Rather than letting an LLM blindly hallucinate "good leads", DataBuks executes a deterministic discovery, deduplication, and scoring pipeline (`src/lib/growth/orchestrator.ts`), only invoking LLM classification on the shortlisted candidates that clear quality thresholds.

```mermaid
flowchart LR
    BC["Grounded Business Context"] --> QG["Query Generator (LOCAL / REGIONAL / NATIONAL + Context Guard)"]
    QG --> Providers["Parallel Discovery Providers: Google Maps / Google Search / Justdial"]
    Providers --> Dedup["Identity Resolution & Deduplication (Domain / Phone / Name Key)"]
    Dedup --> Enrich["Contact Enrichment (Phone, Email, Website, Social Profiles)"]
    Enrich --> Opp["Opportunity Detector (WEBSITE_GAP, WHATSAPP_GAP, BOOKING_GAP, LEAD_CAPTURE_GAP, AUTOMATION_GAP)"]
    Opp --> Derive["deriveOpportunityScoringInputs() + Geo-Mismatch Check"]
    Derive --> Score["computeSubScores() -> calculateFinalScore()"]

    Score -->|"Score < 45"| Reject["REJECTED (Dropped Before LLM Cost)"]
    Score -->|"Score >= 45"| Gate{"Quality Gate Check"}
    Gate -->|"Score >= 60 & Confidence >= 60"| Qual["QUALIFIED -> AI Industry Fit & Competitor Filter"]
    Gate -->|"Score 45-59"| Review["NEEDS_REVIEW -> AI Industry Fit & Competitor Filter"]

    Qual --> Channel["selectChannel() (WhatsApp / IG / FB / LinkedIn / Email / Phone)"]
    Review --> Channel
    Channel --> Persist[("Supabase: discovered_leads + leads (Idempotent Upsert)")]
```

---

### 4. Omnichannel WhatsApp Sales & Owner Assistant Engine

The same connected WhatsApp identity seamlessly routes **prospect inquiries** into an autonomous sales funnel while recognizing **owner messages / self-chat** to act as an AI Executive Assistant (scheduling reminders, summarizing pipeline metrics, approving outreach).

```mermaid
sequenceDiagram
    autonumber
    participant WA as WhatsApp User / Prospect
    participant Baileys as Railway baileys-server
    participant Hook as Next.js (/api/ai/whatsapp/webhook)
    participant Router as Owner vs Lead Router
    participant Sales as WhatsApp Sales Engine + Funnel Service
    participant Backstop as Cron (/api/cron/retry-ai-replies)

    WA->>Baileys: Sends WhatsApp message
    Baileys->>Hook: Signed POST webhook (timingSafeEqual auth)
    Hook->>Hook: Idempotency check & persist inbound message

    Hook->>Router: Evaluate sender vs owner profile / RBAC
    alt Sender is Business Owner (Personal / Founder Mode)
        Router->>Baileys: Execute owner command (Reminder, Pipeline Brief, Approvals) & reply
    else Sender is Prospect / Lead
        Router->>Sales: Load business_contexts + conversation history
        alt Simple Greeting ("hi", "hello")
            Sales-->>Baileys: Greeting fast-path instant reply (0 LLM latency)
        else Qualified Conversation Turn
            Sales->>Sales: Generate grounded reply + evaluate funnel stage transition
            alt AI succeeds
                Sales-->>Baileys: Send WhatsApp reply + schedule follow-up / book meeting
            else Transient LLM outage
                Sales-->>Baileys: Send safe fallback & log WHATSAPP_REPLY_QUEUED
                Backstop->>Sales: Auto-retry queued messages once LLM capacity recovers
            end
        end
    end
```

---

### 5. Core Data Architecture

```mermaid
erDiagram
    PROFILES ||--o{ BUSINESS_CONTEXTS : owns
    PROFILES ||--o{ WEBSITE_SCANS : initiates
    WEBSITE_SCANS ||--o{ WEBSITE_PAGES : extracts
    PROFILES ||--o{ DISCOVERY_RUNS : executes
    DISCOVERY_RUNS ||--o{ DISCOVERED_LEADS : finds
    PROFILES ||--o{ LEADS : manages
    LEADS ||--o{ CONVERSATIONS : engages
    CONVERSATIONS ||--o{ WHATSAPP_MESSAGES : stores
    LEADS ||--o{ MEETINGS : books
    PROFILES ||--o{ SOCIAL_CONNECTIONS : authenticates
    SOCIAL_CONNECTIONS ||--o{ SOCIAL_POSTS : publishes
    PROFILES ||--o{ AI_ACTION_LOGS : audits
```

---

## Part III — Technical Deep Dive & Engineering Reference

### Repository & Microservice Topology

| Path | Runtime / Stack | Hosting | Responsibility |
| :--- | :--- | :--- | :--- |
| `src/app/` | Next.js 15 (App Router), React 19, Tailwind CSS, Radix UI, Framer Motion, Recharts | **Vercel** | Multi-tenant SaaS dashboard, auth flows, REST APIs (`/api/**`), and scheduled cron handlers |
| `src/lib/ai/` | TypeScript, Zod schemas, custom LLM router | **Vercel Serverless** | Business context grounding, WhatsApp sales engine, owner assistant, outreach engine, safety rules, funnel service |
| `src/lib/growth/` & `src/lib/discovery/` | TypeScript discovery & scoring engines | **Vercel Serverless** | Query generation, multi-source provider adapters (`Google Maps`, `Google Search`, `Justdial`), identity resolution, opportunity scoring |
| `src/lib/social/` & `src/lib/composio/` | TypeScript + `@composio/client` (`v3.1`) | **Vercel Serverless** | Capability registry & adapters for Instagram, Facebook, LinkedIn, and WhatsApp content publishing & auto-commenting |
| `crawler-service/` | Python 3, FastAPI `0.115.6`, `crawl4ai 0.6.3`, Playwright, `httpx`, `supabase-py` | **Railway (`crawler-service`)** | Public web crawling, JS rendering, sitemap + JS-bundle URL discovery, SSRF protection, and social monitoring loop |
| `baileys-server/` | Node.js `>=22`, Express `4.21`, `@whiskeysockets/baileys 7.0.0-rc13`, `ws`, `qrcode` | **Railway (`baileys-server`)** | Persistent WhatsApp WebSocket sessions per tenant, QR code generation, Supabase auth state sync, and inbound webhooks |
| `databuks-worker/` | Cloudflare Workers + Workers AI + KV Cache | **Cloudflare Edge** | Low-latency AI marketing image generation & asset caching (`DATABUKS_IMAGES` / `IMAGES_KV`) |
| `supabase/` | PostgreSQL SQL Migrations | **Supabase** | Multi-tenant schema definitions, RLS policies, WhatsApp messages, discovery runs, website scanner, and audit tables |

---

### AI Provider Routing & Unit Economics

Implemented in `src/lib/ai/providers/index.ts` and `src/lib/ai/providers/minimax.ts`:
- **Fast-Lane Failover Chain (`FailoverProvider`):** Orders configured providers (`GeminiProvider` -> `ApmixProvider` -> `MiniMaxProvider` / TokenHarbor). If `TOKENHARBOR_MODEL` or `MINIMAX_MODEL` is explicitly overridden, that lane takes priority first.
- **Zero-Cost Continuity Fallback:** Within `MiniMaxProvider` (TokenHarbor gateway), if a configured paid model encounters a billing/quota (`402`) or missing model (`404`) response, it seamlessly retries on `deepseek-v4.1-flash:free` in real time so customer-facing scans and WhatsApp chats do not stall.

---

### Deterministic Lead Scoring Formula

Implemented in `src/lib/growth/orchestrator.ts` (`deriveOpportunityScoringInputs`, `computeSubScores`, and `calculateFinalScore`):

Each canonical business group is scored on **7 weighted factors totaling 100 points**:

| Sub-Score Dimension | Weight | How It Is Computed |
| :--- | :---: | :--- |
| `requirement_fit` | **20%** | `EXPLICIT: 100`, `STRONGLY_INFERRED: 70`, `WEAKLY_INFERRED: 35`, `UNKNOWN: 0`. Elevated deterministically to `STRONGLY_INFERRED` / `WEAKLY_INFERRED` when `detectOpportunities()` finds concrete `HIGH`/`MEDIUM` digital gaps (`WEBSITE_GAP`, `BOOKING_GAP`, etc.) on in-region SMBs |
| `urgency` | **20%** | Linguistic urgency score elevated to `>= 65` (`HIGH` gap) or `>= 50` (`MEDIUM` gap) when a verified gap exists |
| `icp_fit` | **15%** | Query/profile relevance score (`+15` industry match boost, `-15` geo-mismatch penalty) |
| `business_fit` | **15%** | Blended `0.8 * icp_fit + 0.2 * relevanceScore` |
| `contactability` | **10%** | Phone (`+40`), Email (`+25`), Website (`+20`), Social links (`+15`), Physical address (`+15`), capped at `100` |
| `evidence_strength` | **10%** | Scales dynamically from `45` (no gaps) to `75-95` based on verified opportunity gap count |
| `identity_confidence` | **10%** | Cross-source identity resolution confidence (`0-100`) |

**Quality Gate Thresholds:**
- **`QUALIFIED`:** `finalScore >= 60` **AND** `confidence >= 60` (shortlisted for AI industry fit & competitor filtering + outreach)
- **`NEEDS_REVIEW`:** `finalScore >= 45` (eligible for secondary verification)
- **`REJECTED`:** `finalScore < 45` (filtered out deterministically before consuming AI classification calls)

---

### Security, Isolation & Production Guardrails

- **Authentication & Multi-Tenancy:** Supabase SSR cookies + session middleware (`src/lib/supabase/middleware.ts`, `server.ts`), user-scoped queries, and idempotency keys (`src/lib/ai/utils/idempotency.ts`) preventing duplicate lead rows, webhook replays, or double-sent WhatsApp messages.
- **Timing-Safe Internal Auth (`src/lib/auth/internal.ts`):** Uses `crypto.timingSafeEqual` for server-to-server secrets (`CRON_SECRET`, `CRAWLER_SERVICE_KEY`, `BAILEYS_API_KEY`) and explicitly rejects default `"dev-key"` fallbacks in `NODE_ENV === "production"`.
- **SSRF Protection:** Both the Next.js crawler guard (`src/lib/ai/__tests__/ssrf.test.ts`) and Python crawler (`PRIVATE_IP_PATTERNS` in `crawler-service/main.py`) block loopback, RFC-1918 private subnets, link-local metadata endpoints (`169.254.*`), and non-HTTP schemes (`file://`, `javascript:`, `data:`).
- **Crawler Concurrency & Auto-Heal:** `crawler-service` enforces a single-browser semaphore (`asyncio.Semaphore(1)`) and `--disable-dev-shm-usage --no-sandbox` Chromium flags to avoid container OOM kills, while `src/app/api/ai/website/scan/[id]/route.ts` heals stale scans automatically.
- **Outreach Safety (`src/lib/ai/outreach/safety.ts`):** Enforces configurable `OUTREACH_DAILY_LIMIT` (default `20`), `OUTREACH_DUPLICATE_WINDOW_HOURS` (default `24h`), cooldown checks, and full event auditing via `ai_action_logs`.

---

### Autonomous Scheduled Workflows (Cron Engine)

Configured in [`vercel.json`](./vercel.json):

| Schedule (UTC) | Endpoint | Autonomous Job |
| :--- | :--- | :--- |
| `00:00` daily | `/api/ai/social/monitor` | Monitors connected social accounts for new comments, engagement, and leads |
| `01:30` daily | `/api/cron/backfill-lead-contacts` | Enriches existing leads with missing phone, email, or social metadata |
| `04:30` daily | `/api/cron/retry-ai-replies` | Backstop worker retrying queued WhatsApp replies (`WHATSAPP_REPLY_QUEUED`) after LLM transient failures |
| `06:00` daily | `/api/ai/discovery/scan/cron` | Scheduled background lead discovery scans across active workspaces |
| `07:30` daily | `/api/cron/content-publisher` | Publishes approved AI-generated social posts across connected channels |
| `09:00` daily | `/api/cron/multi-outreach` | Executes queued multi-channel outreach sequences within daily safety limits |
| `10:30` daily | `/api/cron/outreach` | Primary automated outreach dispatcher |
| `12:00` daily | `/api/cron/lead-followups` | Automated contextual follow-ups for stalled prospect threads |
| `13:30` daily | `/api/cron/daily-summary` | Compiles and delivers daily executive revenue/pipeline digest to owners |
| `15:00` daily | `/api/cron/auto-comment` | Engages high-relevance social posts via Composio channel adapters |

---

### Local Development, Environment & Test Suite

#### 1. Prerequisites
- **Node.js `>= 22`** & `npm`
- **Python `3.11+`** & Playwright Chromium (only if running `crawler-service` locally)
- **Supabase project** (with SQL schemas from `supabase/` applied)

#### 2. Setup Web App (`Next.js`)

```bash
# Install dependencies
npm install

# Copy environment template and populate keys (never commit secrets)
cp .env.example .env.local

# Start local development server (http://localhost:3000)
npm run dev
```

Key environment variables (see `.env.example` for the full list):
- **Supabase:** `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- **AI Providers:** `TOKENHARBOR_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY` (server-side only)
- **Microservices:** `BAILEYS_SERVER_URL`, `BAILEYS_API_KEY`, `CRAWLER_SERVICE_KEY`, `CRON_SECRET`, `IMAGE_API_URL`, `IMAGE_API_KEY`
- **Social & Discovery:** `COMPOSIO_API_KEY`, `COMPOSIO_*_AUTH_CONFIG_ID`, `GOOGLE_MAPS_API_KEY`

#### 3. Verification, Typechecking & Tests

```bash
# Generate Next.js route types & verify strict TypeScript types
npx next typegen && npx tsc --noEmit

# Run the Vitest suite (unit, scoring, funnel, SSRF, WhatsApp engine & regression tests)
npx vitest run

# Production build check
npm run build
```

> **Note:** Integration tests named `*.live.test.ts` require live external credentials and are skipped automatically in standard offline CI runs (`42` offline suites / `412` unit & regression tests active by default).
