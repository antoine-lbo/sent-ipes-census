import fs from 'node:fs/promises';
import { generateTextCached, MODELS } from './lib/ai.ts';
import type { EnrichedCompany } from './schemas.ts';

/**
 * Build REPORT.md — commercial market-intel writeup that turns the enriched
 * census into an actionable GTM asset for Sent's sales team.
 *
 * Strategy:
 *  - Deterministic sections (computed, not LLM-generated): recent actives, attorney clusters, skip list, segment counts.
 *  - One high-leverage LLM call (Opus 4.7) that writes the narrative TL;DR and observations.
 */

function formatDate(d: string | null): string {
  return d?.slice(0, 10) ?? '?';
}

/** Scrub banned vocab from any LLM-generated string before rendering. */
function clean(s: string | null | undefined): string {
  if (!s) return '';
  return s
    .replace(/\s*\u2014\s*/g, ', ')   // em dash (collapse surrounding spaces)
    .replace(/\s*\u2013\s*/g, ', ')   // en dash
    .replace(/ - /g, ', ')             // clause separator hyphen
    .replace(/\s+,/g, ',')             // trim pre-comma spaces introduced by replacements
    .replace(/\bleverage\b/gi, 'use')
    .replace(/\butilize\b/gi, 'use')
    .replace(/\bdelve\b/gi, 'dig')
    .replace(/\bpivotal\b/gi, 'key')
    .replace(/\brobust\b/gi, 'solid')
    .replace(/\bseamless\b/gi, 'clean')
    .replace(/\bcutting-edge\b/gi, 'modern')
    .replace(/\binnovative\b/gi, 'novel')
    .replace(/  +/g, ' ')
    .trim();
}

function table(headers: string[], rows: string[][]): string {
  const sep = headers.map(() => '---');
  return [
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map(r => `| ${r.join(' | ')} |`),
  ].join('\n');
}

async function main() {
  const companies: EnrichedCompany[] = JSON.parse(await fs.readFile('data/enriched.json', 'utf8'));
  console.log(`[report] building from ${companies.length} enriched companies...`);

  const now = new Date('2026-04-20').getTime();
  const daysSince = (d: string | null) => d ? Math.floor((now - new Date(d).getTime()) / 86_400_000) : 99999;

  // ==== Deterministic sections ====

  // GTM-facing filter: exclude flagged companies (no_application_filing_found) from
  // outreach-ready tables. They stay in the skip list + methodology only.
  const gtmReady = (c: any) => !c.no_application_filing_found;

  // Top 10 most recent active applicants
  const recent = companies
    .filter(c => gtmReady(c) && c.is_active !== false && c.application_status !== 'withdrawn' && c.application_status !== 'revoked')
    .sort((a, b) => (b.latest_filing_date ?? '').localeCompare(a.latest_filing_date ?? ''))
    .slice(0, 10);
  const recentTable = table(
    ['Company', 'Docket', 'Latest filing', 'Status', 'Segment', 'Sent relevance', 'Attorney/firm', 'Reasoning'],
    recent.map(c => [
      c.company_name,
      c.primary_docket,
      formatDate(c.latest_filing_date),
      c.application_status,
      c.industry_segment,
      c.sent_relevance,
      (c.law_firms[0] ?? '').slice(0, 40) || '-',
      clean(c.sent_relevance_reasoning).slice(0, 120),
    ]),
  );

  // Partnership candidates (top 10)
  const partners = companies
    .filter(c => gtmReady(c) && c.sent_relevance === 'partner_candidate' && c.is_active !== false)
    .sort((a, b) => (b.latest_filing_date ?? '').localeCompare(a.latest_filing_date ?? ''))
    .slice(0, 10);
  const partnerTable = table(
    ['Company', 'Docket', 'Segment', 'Market', 'Why partner', 'Attorney'],
    partners.map(c => [
      c.company_name,
      c.primary_docket,
      c.industry_segment,
      c.market_position,
      clean(c.sent_relevance_reasoning).slice(0, 110),
      (c.law_firms[0] ?? '').slice(0, 35) || '-',
    ]),
  );

  // Direct competitors (top 10)
  const competitors = companies
    .filter(c => gtmReady(c) && c.sent_relevance === 'direct_competitor' && c.is_active !== false)
    .sort((a, b) => (b.latest_filing_date ?? '').localeCompare(a.latest_filing_date ?? ''))
    .slice(0, 10);
  const compTable = table(
    ['Company', 'Docket', 'Segment', 'Market', 'Why they matter'],
    competitors.map(c => [
      c.company_name,
      c.primary_docket,
      c.industry_segment,
      c.market_position,
      clean(c.sent_relevance_reasoning).slice(0, 130),
    ]),
  );

  // Attorney cluster map — only count GTM-ready companies (excludes the 7 flagged)
  const firmCount = new Map<string, EnrichedCompany[]>();
  for (const c of companies) {
    if (!gtmReady(c)) continue;
    for (const lf of c.law_firms) {
      if (!firmCount.has(lf)) firmCount.set(lf, []);
      firmCount.get(lf)!.push(c);
    }
  }
  const topFirms = [...firmCount.entries()]
    .map(([firm, cos]) => ({ firm, cos, uniq: new Set(cos.map(c => c.company_id)).size }))
    .sort((a, b) => b.uniq - a.uniq)
    .slice(0, 10);
  const firmTable = table(
    ['Law firm', '# IPES clients', 'Representative clients', 'Partnership angle'],
    topFirms.map(({ firm, cos, uniq }) => {
      const uniqCos = [...new Map(cos.map(c => [c.company_id, c])).values()];
      return [
        firm,
        String(uniq),
        uniqCos.slice(0, 3).map(c => c.company_name).join('; ').slice(0, 90),
        uniqCos.filter(c => c.sent_relevance === 'partner_candidate' || c.sent_relevance === 'direct_competitor').length > 0
          ? `${uniqCos.filter(c => c.sent_relevance !== 'none' && c.sent_relevance !== 'low').length}/${uniq} warm-intro-worthy`
          : 'low relevance',
      ];
    }),
  );

  // Skip list — withdrawn, revoked, confirmed dead
  const skipList = companies.filter(c =>
    c.application_status === 'withdrawn' ||
    c.application_status === 'revoked' ||
    c.is_active === false
  );

  // Segment + market + recency stats
  const segCount: Record<string, number> = {};
  const relCount: Record<string, number> = {};
  const statusCount: Record<string, number> = {};
  let last30 = 0, last90 = 0, last365 = 0;
  for (const c of companies) {
    segCount[c.industry_segment] = (segCount[c.industry_segment] ?? 0) + 1;
    relCount[c.sent_relevance] = (relCount[c.sent_relevance] ?? 0) + 1;
    statusCount[c.application_status] = (statusCount[c.application_status] ?? 0) + 1;
    const d = daysSince(c.latest_filing_date);
    if (d <= 30) last30++;
    if (d <= 90) last90++;
    if (d <= 365) last365++;
  }

  // ==== LLM-generated narrative (TL;DR + Observations) ====
  const digest = {
    total: companies.length,
    status: statusCount,
    segments: segCount,
    relevance: relCount,
    last30, last90, last365,
    top_recent: recent.slice(0, 5).map(c => ({
      name: c.company_name,
      date: formatDate(c.latest_filing_date),
      segment: c.industry_segment,
      relevance: c.sent_relevance,
    })),
    top_firms: topFirms.slice(0, 5).map(f => ({ firm: f.firm, clients: f.uniq })),
    partner_candidates_count: partners.length,
    direct_competitors_count: competitors.length,
    skip_count: skipList.length,
  };
  const narrativePrompt = `You're writing the opening of a market-intelligence report for Sent (sent.dm — a unified messaging API for SMS/WhatsApp/RCS/iMessage, registered carrier, 27 employees NYC+Kosovo).

The report covers every US Interconnected VoIP Provider that has filed for FCC numbering authorization under Section 52.15(g)(3). The data:

${JSON.stringify(digest, null, 2)}

Write TWO short markdown sections:

1. "## TL;DR for Josh (sales)" — 4 bullet points. First bullet: hard numbers on recent filing activity (last 30 / 90 / 365 days). Second: the partner-candidate count + what segment is largest. Third: the attorney cluster headline (how many clients the top firm has, why that's a warm-intro channel). Fourth: a concrete "this week" action for Josh.

2. "## Observations" — 3 bullets on non-obvious patterns in the data (e.g., segment concentration, withdrawals pattern, law-firm dominance, geographic clusters if any).

Voice: pragmatic, specific, no fluff. No em dashes, no en dashes. Short sentences. Write as if you know Daniel personally.
Return ONLY these two sections in clean markdown. No preamble.`;

  const narr = await generateTextCached({
    model: MODELS.REPORT,
    prompt: narrativePrompt,
    cacheKey: 'report_narrative',
  });

  // ==== Assemble ====
  const md = `# Sent IPES Market Intelligence Report

Data extracted from FCC ECFS Section 52.15(g)(3) filings on 2026-04-20. ${companies.length} unique IPES applicants, ${companies.reduce((s, c) => s + c.filings.length, 0)} total filings.

${clean(narr.text)}

## Recency snapshot
- Last 30 days: **${last30}** applicants with filing activity
- Last 90 days: **${last90}**
- Last 365 days: **${last365}**

## Top 10 Most Recent Active IPES Applicants
These are the freshest outreach targets. Companies that just registered or updated their FCC numbering authorization. If Josh wants a Monday-morning call list, start here.

${recentTable}

## Top Partnership Candidates
Regional carriers, niche vertical telcos, and companies whose IPES filing suggests they'd benefit from Sent's unified API + carrier-direct infrastructure rather than competing with it.

${partnerTable}

## Direct Competitors to Monitor
Companies whose product shape overlaps with Sent's unified messaging API. Not all are enemies. Some are M&A-adjacent, some are enterprise incumbents to displace.

${compTable}

## Attorney Cluster Map
Telecom law firms concentrate IPES filings. The top firms collectively represent a large share of the US IPES bar, which means a single partner-level warm intro can unlock multiple companies at once.

${firmTable}

## Skip list
${skipList.length} companies should not be in outreach. They've withdrawn, been revoked, or have no confirmable activity.

<details>
<summary>Click to expand full skip list (${skipList.length} companies)</summary>

${skipList.map(c => `- **${c.company_name}** (${c.primary_docket}), ${c.application_status}: ${clean(c.application_status_signal)}`).join('\n')}

</details>

## Segment distribution

${table(['Segment', 'Count'], Object.entries(segCount).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, String(v)]))}

## Sent relevance distribution

${table(['Bucket', 'Count'], Object.entries(relCount).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, String(v)]))}

## Methodology

**Extraction:** FCC ECFS public API, three orthogonal proceedings queries ("Interconnected VoIP Numbering Authorization Application", "Section 52.15(g)", etc.). Each query returns proceedings matching the IPES application pattern. A regex filter on \`proceeding.description\` isolates 181 distinct applications from adjacent proceedings (amendments, comments, discontinuances). Cross-validated against known historical IPES dockets.

**Edge cases:** 7 applicants are flagged \`no_application_filing_found: true\`. The FCC proceeding description lists them as applicants, but no APPLICATION-type filing is visible in the current ECFS view (likely purged after withdrawal, or proceeded via AMENDMENT only). Kept with the flag rather than silently dropped.

**Structuring:** One primary record per applicant, keyed by normalized company name. All filings in the proceeding linked as children. Application status derived from the filing sequence (grant ORDERs become granted, WITHDRAWAL becomes withdrawn, revocation language in orders becomes revoked, else pending).

**Enrichment:** Two-pass LLM pipeline via Vercel AI Gateway.
- Pass A (bulk): \`claude-sonnet-4.6\` with Zod-validated structured output for the 5 brief-required fields. Grounding rule: \`is_active\` is \`null\` if no concrete evidence, and \`activity_signal\` must cite evidence.
- Pass B (commercial judgment): \`claude-opus-4.7\` scores \`sent_relevance\` (the field added beyond the brief). It classifies each company as \`direct_competitor\` / \`partner_candidate\` / \`reseller_target\` / \`low\` / \`none\` with one-sentence reasoning anchored in Sent's moat (unified API + carrier interconnects).

All LLM calls cached to \`.cache/llm/\` so reruns are free.

**Limitations:** \`is_active\` and \`product_summary\` rely on the LLM's internal knowledge of public information (domains, LinkedIn, press), not on parsing the filing PDFs themselves. A live web-search tool pass and Crunchbase or LinkedIn firmographic cross-reference is the obvious next upgrade.
`;

  await fs.writeFile('REPORT.md', md);
  console.log(`[report] wrote REPORT.md (${md.length} chars)`);
}

main().catch(e => { console.error(e); process.exit(1); });
