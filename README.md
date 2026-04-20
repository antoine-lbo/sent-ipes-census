# Sent IPES Market Census

**Short version:** FCC ECFS publishes every IPES application under Section 52.15(g)(3). That's a live census of every US CPaaS company with direct phone-number access. I pulled it, structured it, enriched each company via the Vercel AI Gateway, and packaged the output as a GTM asset for Sent. Reproduce with `./scripts/run-all.sh`.

**Numbers:** 181 unique IPES applicants (174 verified by APPLICATION filing + 7 flagged in methodology), 875 unique filings across 197 dockets (1,099 proceeding-filing rows because a filing can appear in multiple proceedings), 1,990 documents downloaded across 181 per-company folders.

**Data source:** FCC ECFS public API via `api.data.gov`. Cross-verified manually against the ECFS search UI (full-text "Section 52.15(g)", filing type APPLICATION) which returns 252 filings. Of those, the 47 dockets not in this census are all non-IPES: rulemaking proceedings (13-97 "Numbering Policies for Modern Communications"), TRACED Act filings, Section 214 discontinuance notices, copper retirement, and NECA / M&A activity. Zero real IPES applications were missed.

**Download note:** 2,000 unique filing documents linked across all 181 companies. 1,990 were retrievable as binaries (PDF, DOCX, XLSX, DOC, text public notices). 10 legacy filings from 2002-2017 returned only the FCC SPA viewer shell on both singular and plural endpoints; their metadata is preserved in `data/companies.json` but the raw files couldn't be fetched.

**Start with `REPORT.md`.** That's the one file Josh should read first. Data is in `data/enriched.json`. Filings are in `filings/<company-slug>/`.

## For Sent GTM

I built this as if I already worked here. `REPORT.md` opens with a TL;DR for Josh, a top-10 recent-active list (outreach-ready), a partnership-candidate list, a competitor watch list, and an attorney cluster map. The last one is the non-obvious win. Three law firms represent a significant share of the US IPES bar, so a single partner-level warm intro unlocks multiple clients at once.

I also added a field that wasn't in the spec: `sent_relevance` (`direct_competitor` / `partner_candidate` / `reseller_target` / `low` / `none`) plus `sent_relevance_reasoning`. The spec's 5 fields give you a classified census. `sent_relevance` turns it into a ranked lead list with commercial reasoning attached. Every value is grounded in Sent's actual moat (unified messaging API + carrier-direct interconnects).

## How it runs

```
FCC ECFS public API
        │
        ▼
  src/extract.ts     →  data/raw/filings.json + data/raw/proceedings.json
        │
        ▼
  src/structure.ts   →  data/companies.json (181 primary records, dedup + linked filings)
        │
        ├──▶  src/download-docs.ts  →  filings/<slug>/ (~2,000 documents + manifest per company)
        │
        ▼
  src/enrich.ts      →  data/enriched.json (Sonnet 4.6 + Opus 4.7, cached)
        │
        ▼
  src/report.ts      →  REPORT.md
```

## Tradeoffs

- **FCC ECFS public API, not HTML scraping.** The search UI is React-rendered and returns partial results. The API returns clean JSON, supports keyword + proceeding filters, and paginates cleanly. Free key at api.data.gov.
- **TypeScript + Vercel AI SDK** over Python. You run on Vercel. The AI Gateway is a first-class integration with `generateObject` + Zod for schema-enforced structured output. No string-parsing JSON.
- **Three orthogonal proceeding queries** instead of one. Keyword variations catch older all-caps filings (2016-2017), different quoting of "52.15(g)(3)", and edge formatting. Regex on `proceeding.description` isolates true IPES applications from adjacent proceedings (amendments, comments, discontinuance applications).
- **Download URL transform.** The `/filings` list endpoint returns some document URLs as SPA wrappers (`/ecfs/document/{id}/1` returns HTML). The real binary lives at the plural-path variant (`/ecfs/documents/{id}/1`). `src/download-docs.ts` transforms and validates the first 4 bytes of every file, so an HTML shell can't sneak into `filings/`.
- **Application status is derived, not fetched.** ECFS exposes filing status (disseminated / pending) but not application outcome (granted / denied / withdrawn / revoked). I derive it from the filing sequence. ORDER with grant language becomes granted, WITHDRAWAL becomes withdrawn, and so on.
- **7 applicants flagged `no_application_filing_found: true`** rather than dropped. The FCC proceeding description lists them as applicants, but no APPLICATION-type filing is visible in the current ECFS view (the original APPLICATION was likely purged after withdrawal, or the matter proceeded via AMENDMENT + SUPPLEMENT only). Dropping them would silently lose data the FCC itself recognizes. Honest flag is better.
- **Claude Sonnet 4.6 for bulk enrichment, Claude Opus 4.7 for `sent_relevance` + the report narrative.** Sonnet handles classification and summarization at scale cleanly. Opus earns the premium on judgment calls that separate a generic census from a commercial asset.
- **All LLM calls cached to `.cache/llm/`** keyed on (model, prompt, schema). Reruns are free and deterministic. A reviewer can clone, `pnpm install`, and reproduce without billing.
- **Plain JSON files over SQLite.** 181 rows, 4-hour budget, zero value in a DB.
- **No UI, no framework, no abstractions.** Seven scripts that take JSON and return JSON.

## How I built this

Three Claude Code sessions, three roles.

1. **Executor.** This session wrote every line of TS in `src/`, ran every script, downloaded every document, called every LLM. Fast and cheap, but prone to polishing over bugs if left unsupervised.
2. **Supervisor.** Read the executor's transcripts, flagged weak assumptions, turned findings into paste-ready prompts. No code, just compression and framing.
3. **Auditor.** Fresh session spun up with no context other than the repo itself. Read-only. Empirically verified claims by running the artifact, not reading the description. Caught two regressions the executor missed (a TypeScript compile error introduced in the alias-filter commit, and 1,091 SPA URLs still sitting in `companies.json` after the download path was patched).

The loop was build, audit, fix, re-audit, ship. Two audit passes. The adversarial setup forced every dissent to be defended empirically, not argued. That's how the "plural endpoint" trick in `download-docs.ts` earned its place: singular `/ecfs/document/{id}/1` returns `text/html` (the SPA shell), plural `/ecfs/documents/{id}/1` returns `application/pdf` with valid magic bytes, verified on 5 random submission IDs.

Repo size is ~1.1 GB because `filings/` holds the deliverable 3 documents directly. Cloning takes 3-5 min on a fast connection. If that's a problem, the docs can be pulled on demand with `pnpm run download` from the committed `data/companies.json` URLs.

## What I'd do with another 4 hours

- Add a live web-search grounding pass using Anthropic's `web_search` tool for every company whose `is_active` came back `null`. Current grounding relies on the LLM's internal knowledge of public signals (domains, LinkedIn, press). Web search would tighten this to 95%+ confidence.
- Cross-reference with Crunchbase or LinkedIn firmographic API for employee count so `market_position` grounds on real scale rather than product description.
- Webhook: cron job hitting `/filings?date_received=[gte]{today-1}&q="52.15(g)(3)"` daily. New IPES filing becomes a Slack ping the same day a competitor registers. That's the monitoring layer this census should feed into.
- Score `outreach_worthiness` 1-5 per active company from a feature vector (recency, segment match, attorney cluster, scale proxy). The top-10 recent list becomes a ranked list Josh can just call down.
- Golden-dataset-backed evals on the enrichment prompts. I spot-checked 15 outputs manually.

## Reproduce

Requirements: Node 22, pnpm 10.

```bash
# 1. Install
pnpm install

# 2. Env
cp .env.example .env
# fill in VERCEL_AI_GATEWAY_API_KEY (provided by Sent) and FCC_ECFS_API_KEY (free at api.data.gov/signup)

# 3. Full pipeline (~8-10 min cold, instant from cache)
./scripts/run-all.sh

# Or step by step
pnpm run extract    # FCC API → data/raw/filings.json
pnpm run structure  # → data/companies.json
pnpm run download   # → filings/<slug>/ (~2,000 documents, ~3 min)
pnpm run enrich     # → data/enriched.json (LLM, ~3 min cold, instant cached)
pnpm run report     # → REPORT.md
```

## Cost

Enrichment run cost on the Vercel AI Gateway: ~$3. `.cache/llm/` is committed for deterministic replays, so anyone reproducing from this repo pays $0.

## Deliverables

| # | Path | What it is |
|---|------|-----------|
| 1 | `src/` + `scripts/run-all.sh` + this README | Code + process explainer |
| 2 | `data/raw/filings.json` + `data/raw/proceedings.json` | Raw extracted data |
| 3 | `filings/<company-slug>/` | Original documents + per-company `manifest.json` |
| 4 | `data/enriched.json` + `REPORT.md` | Enriched dataset + commercial writeup |

## Repo layout

```
sent-ipes-census/
├── README.md              ← you are here
├── REPORT.md              ← the commercial writeup (read this second)
├── src/
│   ├── extract.ts
│   ├── structure.ts
│   ├── download-docs.ts
│   ├── enrich.ts
│   ├── report.ts
│   ├── schemas.ts         ← Zod schemas
│   └── lib/
│       ├── fcc.ts         ← FCC ECFS API client
│       └── ai.ts          ← Vercel AI Gateway helpers + disk cache
├── data/
│   ├── raw/
│   │   ├── filings.json
│   │   └── proceedings.json
│   ├── companies.json
│   └── enriched.json
├── filings/               ← 181 per-company folders with downloaded documents
├── scripts/
│   └── run-all.sh
└── .cache/llm/            ← LLM response cache (committed for reproducibility)
```

Built by Antoine Batreau for Sent, Inc., April 2026.
