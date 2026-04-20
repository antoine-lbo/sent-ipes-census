import fs from 'node:fs/promises';
import { searchProceedings, getFilingsForProceeding, normalizeFiling } from './lib/fcc.ts';

/**
 * Strategy: every IPES application gets its own WC docket. Each docket's
 * proceeding.description starts with "Interconnected VoIP Numbering
 * Authorization Application Filed By [COMPANY] Pursuant To Section 52.15(g)(3)".
 * Searching proceedings for that phrase gives us the full applicant census in
 * one query. ~458 matches in WC Bureau.
 */

const QUERIES = [
  'Interconnected VoIP Numbering Authorization Application',
  'VoIP Numbering Authorization',
  'Section 52.15(g)',
  'Section 52.15(g)(3)',
  'numbering authorization application filed',
];

function extractCompanyFromDescription(desc: string): string | null {
  if (!desc) return null;
  if (/discontinue/i.test(desc)) return null;
  if (/comments\s+invited/i.test(desc)) return null;
  // Primary: "Filed By {COMPANY} Pursuant To Section 52.15(g)..."
  // Uses [\s\S] and non-greedy + tolerant whitespace around Pursuant to handle
  // edge cases like "CommunicationsPursuant" (missing space in FCC description).
  const m = desc.match(/Filed\s+By\s+([\s\S]+?)\s*Pursuant\s*To/i);
  if (m) {
    const name = m[1].trim().replace(/\.$/, '');
    if (name.length > 0 && name.length < 200) return name;
  }
  // Older format with no "Pursuant To" trailer: "...FILED BY {COMPANY}."
  const m2 = desc.match(/VOIP NUMBERING AUTHORIZATION APPLICATION FILED\s+BY\s+([\s\S]+?)(?:Pursuant\s*To|\.?\s*$)/i);
  if (m2) {
    const name = m2[1].trim().replace(/\.$/, '');
    if (name.length > 0 && name.length < 200) return name;
  }
  return null;
}

async function main() {
  console.log('[extract] searching FCC ECFS proceedings for IPES applications...');
  const seen = new Map<string, any>();
  for (const q of QUERIES) {
    const procs = await searchProceedings(q);
    console.log(`[extract] query=${JSON.stringify(q)} returned ${procs.length} proceedings`);
    for (const p of procs) {
      if (!p.name) continue;
      if (p.bureau_code && p.bureau_code !== 'WC') continue;
      if (seen.has(p.name)) continue;
      const applicant = extractCompanyFromDescription(p.description ?? '');
      if (!applicant) continue; // filter INBOX-52.15 catch-all and non-applicant proceedings
      seen.set(p.name, { ...p, extracted_company: applicant });
    }
  }
  console.log(`[extract] unique IPES proceedings: ${seen.size}`);

  const allFilings: any[] = [];
  const procList = [...seen.values()];
  const pLimit = (await import('p-limit')).default;
  const limit = pLimit(6);
  let done = 0;
  await Promise.all(procList.map(p => limit(async () => {
    try {
      const filings = await getFilingsForProceeding(p.name);
      for (const f of filings) {
        allFilings.push({
          proceeding_applicant: p.extracted_company,
          proceeding_description: p.description,
          ...normalizeFiling(f),
        });
      }
      done++;
      if (done % 25 === 0) console.log(`[extract] pulled filings for ${done}/${procList.length} proceedings (${allFilings.length} filings so far)`);
    } catch (e) {
      console.error(`[extract] failed proceeding ${p.name}:`, e);
    }
  })));

  console.log(`[extract] total filings: ${allFilings.length}`);
  await fs.mkdir('data/raw', { recursive: true });
  await fs.writeFile('data/raw/filings.json', JSON.stringify(allFilings, null, 2));
  await fs.writeFile('data/raw/proceedings.json', JSON.stringify([...seen.values()], null, 2));
  console.log(`[extract] wrote data/raw/filings.json + data/raw/proceedings.json`);
}

main().catch(e => { console.error(e); process.exit(1); });
