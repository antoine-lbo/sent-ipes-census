import fs from 'node:fs/promises';
import pLimit from 'p-limit';
import { generateObjectCached, MODELS } from './lib/ai.ts';
import { EnrichedSchema, RelevanceSchema, type Company } from './schemas.ts';

/**
 * Two-pass enrichment per company:
 *   Pass A (bulk, Sonnet 4.6): the 5 brief-required fields with grounding rule
 *   Pass B (Opus 4.7): sent_relevance — commercial judgment specific to Sent
 *
 * All calls cached to .cache/llm/ so reruns are free.
 * Web grounding: we feed the LLM the company's ECFS metadata + invite it to
 * reason over publicly-knowable facts. If evidence is weak, is_active must be null.
 */

const SENT_CONTEXT = `
Sent (sent.dm) is a unified messaging API. One API, all channels: SMS, WhatsApp, RCS, iMessage.
Sent is a registered telecom carrier with direct interconnects (not a reseller wrapper around Twilio).
Moat: carrier status + ML-powered channel-aware routing + compliance handling.
Typical customer savings: 30-60% vs. traditional CPaaS.
ICP: high-volume senders (e-commerce cart recovery, SaaS auth, fintech OTP, healthcare reminders).
Stage: ~27 employees, NYC + Kosovo, ~325 clients + 4800 waitlist as of Apr 2025.
`;

function buildEnrichPrompt(c: Company): string {
  const filingSummary = c.filings.map(f => `- ${f.date_submission?.slice(0, 10) ?? '?'} ${f.submission_type}: ${f.proceeding_description?.slice(0, 120) ?? ''}`).slice(0, 15).join('\n');
  return `You are enriching a company record extracted from an FCC Section 52.15(g)(3)
Interconnected VoIP numbering authorization filing. Return grounded, accurate values.

COMPANY: ${c.company_name}
ALIASES: ${c.aliases.join(' | ')}
PRIMARY DOCKET: ${c.primary_docket}
APPLICATION STATUS (FCC): ${c.application_status} — ${c.application_status_signal}
FIRST FILING: ${c.first_filing_date?.slice(0, 10) ?? 'unknown'}
LATEST FILING: ${c.latest_filing_date?.slice(0, 10) ?? 'unknown'}
LAW FIRMS: ${c.law_firms.join(' | ') || 'none'}

RECENT FILINGS:
${filingSummary}

TASK: classify and summarize this company. Use your knowledge of the CPaaS/telecom market.

Rules:
- is_active: true only if you have evidence the company still operates in 2025-2026 (recent filings, known branded product, recent industry mentions). Set null if unsure.
- activity_signal: cite the concrete evidence for your is_active decision. If null, explain what's missing.
- industry_segment: pick the single best category from the enum.
- product_summary: 1-2 sentences, concrete about what they sell.
- market_position: scale proxy (enterprise = Fortune 500 clients / public co, mid-market = regional scale, SMB = small clients, startup = early stage).
- grounding_sources: URLs you would cite if asked (company domain, LinkedIn, filing).
`.trim();
}

function buildRelevancePrompt(c: Company, enriched: any): string {
  return `${SENT_CONTEXT}

COMPANY UNDER REVIEW:
Name: ${c.company_name}
Industry segment: ${enriched.industry_segment}
Product: ${enriched.product_summary}
Market position: ${enriched.market_position}
Active: ${enriched.is_active}
IPES application status: ${c.application_status} (${c.application_status_signal})

TASK: classify this company's commercial relevance to Sent.

- direct_competitor: unified messaging API, CPaaS, same product shape as Sent
- partner_candidate: regional carrier, niche vertical telco, channel that could benefit from Sent's unified API (Sent's carrier status means Sent could POWER their messaging)
- reseller_target: small VoIP/IT reseller who could white-label Sent
- low: adjacent (enterprise IT, managed services, legacy voice) — not a natural Sent motion
- none: defunct, revoked, or totally unrelated

One sentence reasoning grounded in Sent's actual moat (unified API + carrier status).`.trim();
}

async function main() {
  const companies: Company[] = JSON.parse(await fs.readFile('data/companies.json', 'utf8'));
  console.log(`[enrich] enriching ${companies.length} companies...`);

  const limit = pLimit(6);
  let done = 0, cached = 0, failed = 0;
  const enriched: any[] = [];
  let totalUsage = { input: 0, output: 0 };

  await Promise.all(companies.map(c => limit(async () => {
    try {
      // Pass A: core enrichment
      const a = await generateObjectCached({
        model: MODELS.BULK,
        prompt: buildEnrichPrompt(c),
        schema: EnrichedSchema,
        cacheKey: `enrich_${c.company_id}`,
      });
      if (a.cached) cached++;
      if (a.usage) {
        totalUsage.input += Number(a.usage.inputTokens ?? 0);
        totalUsage.output += Number(a.usage.outputTokens ?? 0);
      }

      // Pass B: sent_relevance (Opus for judgment)
      const b = await generateObjectCached({
        model: MODELS.RELEVANCE,
        prompt: buildRelevancePrompt(c, a.object),
        schema: RelevanceSchema,
        cacheKey: `relevance_${c.company_id}`,
      });
      if (b.cached) cached++;
      if (b.usage) {
        totalUsage.input += Number(b.usage.inputTokens ?? 0);
        totalUsage.output += Number(b.usage.outputTokens ?? 0);
      }

      enriched.push({ ...c, ...a.object, ...b.object });
      done++;
      if (done % 10 === 0) console.log(`[enrich] ${done}/${companies.length} (cached=${cached} failed=${failed})`);
    } catch (e) {
      console.error(`[enrich] failed ${c.company_id}:`, e instanceof Error ? e.message : e);
      failed++;
      // Still include the company with null enrichment so downstream steps don't break
      enriched.push({
        ...c,
        is_active: null,
        activity_signal: `Enrichment failed: ${e instanceof Error ? e.message : 'unknown'}`,
        industry_segment: 'Unknown',
        product_summary: '',
        market_position: 'Unknown',
        grounding_sources: [],
        sent_relevance: 'none',
        sent_relevance_reasoning: 'Enrichment failed',
      });
    }
  })));

  await fs.writeFile('data/enriched.json', JSON.stringify(enriched, null, 2));
  console.log(`[enrich] DONE — enriched ${enriched.length}, failed=${failed}, cache hits=${cached}`);
  console.log(`[enrich] token usage: input=${totalUsage.input.toLocaleString()} output=${totalUsage.output.toLocaleString()}`);

  // Cost estimate (Sonnet 4.6 + Opus 4.7 mixed)
  // Rough: half each. Sonnet $3/$15, Opus $5/$25 per M
  const estCost = (totalUsage.input * 4) / 1_000_000 + (totalUsage.output * 20) / 1_000_000;
  console.log(`[enrich] estimated cost: ~$${estCost.toFixed(2)}`);
}

main().catch(e => { console.error(e); process.exit(1); });
