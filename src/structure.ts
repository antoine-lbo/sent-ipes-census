import fs from 'node:fs/promises';
import { resolveDocUrl } from './download-docs.ts';

/**
 * Group raw filings into a primary company record per IPES applicant.
 * - Each proceeding maps to one applicant (per ECFS proceeding.description pattern).
 * - A company can appear in multiple proceedings if it filed separate applications
 *   under different names or for different number resources.
 * - We use the proceeding's extracted applicant as the canonical identifier
 *   and fuzzy-merge aliases (same company, slight name variant).
 */

function normalizeCompanyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\u2019/g, "'")
    .replace(/[.,]/g, '')
    .replace(/\s+(llc|l\.l\.c|lc|inc|incorporated|corp|corporation|ltd|limited|plc|pllc|llp|co|company)$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeLawFirm(name: string): string {
  return name
    .replace(/P\.L\.L\.C\./g, 'PLLC')
    .replace(/P\.C\./g, 'PC')
    .replace(/L\.L\.P\./g, 'LLP')
    .trim();
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

/**
 * Derive application status from filing sequence per proceeding.
 * - Has ORDER with "granted"/"authorization" → granted
 * - Has ORDER with "denied" → denied
 * - Has WITHDRAWAL → withdrawn
 * - Has revocation PN → revoked
 * - Application filed but no outcome → pending
 */
function deriveStatus(filings: any[]): { status: string; signal: string } {
  const orders = filings.filter(f => f.submission_type === 'ORDER');
  const withdrawals = filings.filter(f => f.submission_type === 'WITHDRAWAL');
  const pns = filings.filter(f => f.submission_type === 'PUBLIC NOTICE');
  const latest = [...filings].sort((a, b) => (b.date_disseminated ?? '').localeCompare(a.date_disseminated ?? ''))[0];

  // Check order content
  for (const o of orders) {
    const txt = `${o.proceeding_description} ${o.documents?.map((d: any) => d.filename).join(' ')}`.toLowerCase();
    if (/revok|revocation/.test(txt)) {
      return { status: 'revoked', signal: `Revocation order on ${o.date_disseminated?.slice(0, 10)} (${o.delegated_authority_number ?? o.submission_id})` };
    }
    if (/grant|granted|authorization/.test(txt)) {
      return { status: 'granted', signal: `Grant order on ${o.date_disseminated?.slice(0, 10)} (${o.delegated_authority_number ?? o.submission_id})` };
    }
    if (/den(ied|y|ial)/.test(txt)) {
      return { status: 'denied', signal: `Denial order on ${o.date_disseminated?.slice(0, 10)}` };
    }
  }

  if (withdrawals.length > 0) {
    return { status: 'withdrawn', signal: `Withdrawal filed on ${withdrawals[0].date_submission?.slice(0, 10)}` };
  }

  // Look for grant indicators in public notices
  for (const pn of pns) {
    const txt = `${pn.proceeding_description}`.toLowerCase();
    if (/grant|authorization/.test(txt) && pns.length > 1) {
      // Implicit grant if public notices cycle completed
      return { status: 'granted', signal: `Public notices issued, presumed granted (last PN ${pn.date_disseminated?.slice(0, 10)})` };
    }
  }

  // If there are 2+ public notices (initial + final), usually means granted
  if (pns.length >= 2 && orders.length === 0) {
    return { status: 'granted', signal: `${pns.length} public notices on file, no denial or revocation (implicit grant)` };
  }

  if (orders.length > 0) {
    return { status: 'granted', signal: `Order filed ${orders[0].date_disseminated?.slice(0, 10)} (likely grant)` };
  }

  return { status: 'pending', signal: `No order or withdrawal filed yet; latest activity ${latest?.date_disseminated?.slice(0, 10) ?? 'unknown'}` };
}

async function main() {
  const filings: any[] = JSON.parse(await fs.readFile('data/raw/filings.json', 'utf8'));

  // Group by proceeding_applicant → company_id (normalized)
  const byCompany = new Map<string, any>();

  for (const f of filings) {
    const applicant = f.proceeding_applicant || f.filer_name || 'Unknown';
    const companyId = normalizeCompanyName(applicant);
    if (!companyId) continue;

    if (!byCompany.has(companyId)) {
      byCompany.set(companyId, {
        company_id: companyId,
        company_name: applicant,
        aliases: new Set<string>(),
        all_dockets: new Set<string>(),
        attorneys: new Set<string>(),
        law_firms: new Set<string>(),
        contact_names: new Set<string>(),
        primary_document_urls: new Set<string>(),
        filings: [],
      });
    }
    const c = byCompany.get(companyId)!;
    // Aliases: only from the applicant's own filings. Reject bureau names,
    // public commenters, and any name that shares zero significant words with
    // the canonical applicant.
    const ALIAS_TYPES = new Set(['APPLICATION', 'AMENDMENT', 'SUPPLEMENT', 'WITHDRAWAL']);
    const NOISE_RX = /(bureau|fcc|wireline|consumer\s+and\s+governmental|department\s+of\s+justice|public\s+notice|^order$|^petition$|^reply\s+|^comments?\s+(of|on)|^letter\s+from)/i;
    const STOPWORDS = new Set(['the', 'and', 'for', 'inc', 'llc', 'corp', 'ltd', 'pllc', 'llp', 'co', 'company']);
    const applicantWords = new Set(applicant.toLowerCase().split(/[^a-z0-9]+/).filter((w: string) => w.length >= 4 && !STOPWORDS.has(w)));
    const sharesApplicantWord = (name: string) => {
      const words = name.toLowerCase().split(/[^a-z0-9]+/).filter((w: string) => w.length >= 4 && !STOPWORDS.has(w));
      return words.some((w: string) => applicantWords.has(w));
    };
    // Reject person-name patterns (First Last, ALL CAPS owner names)
    const looksLikePersonName = (name: string) => {
      const parts = name.trim().split(/\s+/);
      if (parts.length < 2 || parts.length > 4) return false;
      return parts.every(p => /^[A-Z][a-z]+$/.test(p) || /^[A-Z]+$/.test(p));
    };
    c.aliases.add(applicant);
    if (ALIAS_TYPES.has(f.submission_type) && f.filer_name && f.filer_name !== applicant) {
      const cand = f.filer_name.trim();
      if (cand.length >= 2 && cand.length <= 80 && !NOISE_RX.test(cand) && !looksLikePersonName(cand) && sharesApplicantWord(cand)) {
        c.aliases.add(cand);
      }
    }
    c.all_dockets.add(f.proceeding_name);
    for (const a of f.author_names ?? []) {
      if (a && !/wireline|FCC|wireless|bureau/i.test(a)) c.attorneys.add(a);
    }
    for (const lf of f.law_firms ?? []) {
      if (lf) c.law_firms.add(normalizeLawFirm(lf));
    }
    for (const doc of f.documents ?? []) {
      // Transform SPA wrapper URLs to binary URLs so clicking these returns a real doc,
      // same fix as downloads. See resolveDocUrl() docstring.
      if (doc.src) c.primary_document_urls.add(resolveDocUrl(doc.src));
    }
    // Also normalize URLs inside the per-filing documents array so downstream
    // consumers of companies.json get binary URLs too.
    const normalizedFiling = {
      ...f,
      documents: (f.documents ?? []).map((doc: any) => ({
        ...doc,
        src: doc.src ? resolveDocUrl(doc.src) : doc.src,
      })),
    };
    c.filings.push(normalizedFiling);
  }

  // Build company records
  const companies: any[] = [];
  for (const c of byCompany.values()) {
    const sortedFilings = [...c.filings].sort((a, b) => (a.date_submission ?? '').localeCompare(b.date_submission ?? ''));
    const firstDate = sortedFilings[0]?.date_submission ?? null;
    const latestDate = sortedFilings.at(-1)?.date_submission ?? null;
    const { status, signal } = deriveStatus(c.filings);
    // Primary docket: the one with an APPLICATION filing (or most filings)
    const dockets = [...c.all_dockets];
    const dockFilingCount = new Map<string, number>();
    let primaryDocket = dockets[0];
    for (const d of dockets) {
      const count = c.filings.filter((f: any) => f.proceeding_name === d).length;
      dockFilingCount.set(d, count);
      const hasApp = c.filings.some((f: any) => f.proceeding_name === d && f.submission_type === 'APPLICATION');
      if (hasApp) primaryDocket = d;
    }
    const hasAnyApplicationFiling = c.filings.some((f: any) => f.submission_type === 'APPLICATION');
    if (!hasAnyApplicationFiling) {
      // fallback: docket with most filings
      primaryDocket = dockets.sort((a, b) => (dockFilingCount.get(b) ?? 0) - (dockFilingCount.get(a) ?? 0))[0];
    }
    companies.push({
      no_application_filing_found: !hasAnyApplicationFiling,
      company_id: c.company_id,
      company_name: c.company_name,
      aliases: [...c.aliases],
      primary_docket: primaryDocket,
      all_dockets: dockets,
      first_filing_date: firstDate,
      latest_filing_date: latestDate,
      application_status: status,
      application_status_signal: signal,
      attorneys: [...c.attorneys],
      law_firms: [...c.law_firms],
      contact_names: [...c.contact_names],
      primary_document_urls: [...c.primary_document_urls],
      filings: sortedFilings,
    });
  }

  companies.sort((a, b) => (b.latest_filing_date ?? '').localeCompare(a.latest_filing_date ?? ''));

  await fs.writeFile('data/companies.json', JSON.stringify(companies, null, 2));
  console.log(`[structure] wrote ${companies.length} companies to data/companies.json`);

  // Status distribution
  const statusCount: Record<string, number> = {};
  for (const c of companies) statusCount[c.application_status] = (statusCount[c.application_status] ?? 0) + 1;
  console.log(`[structure] status distribution:`, statusCount);

  // Top law firms
  const firmCount = new Map<string, Set<string>>();
  for (const c of companies) {
    for (const lf of c.law_firms) {
      if (!firmCount.has(lf)) firmCount.set(lf, new Set());
      firmCount.get(lf)!.add(c.company_id);
    }
  }
  const topFirms = [...firmCount.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 10);
  console.log(`[structure] top law firms by # companies:`);
  for (const [lf, cos] of topFirms) console.log(`  ${lf}: ${cos.size}`);
}

main().catch(e => { console.error(e); process.exit(1); });
