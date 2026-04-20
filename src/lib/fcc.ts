const BASE = 'https://publicapi.fcc.gov/ecfs';
const API_KEY = process.env.FCC_ECFS_API_KEY;
if (!API_KEY) throw new Error('FCC_ECFS_API_KEY not set');

async function get(path: string, params: Record<string, string | number>): Promise<any> {
  const usp = new URLSearchParams({ api_key: API_KEY!, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
  const url = `${BASE}${path}?${usp}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url);
      if (res.status === 429 || res.status >= 500) {
        await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      if (!res.ok) throw new Error(`FCC ${res.status}: ${await res.text()}`);
      return res.json();
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
    }
  }
}

export async function searchProceedings(query: string, limit = 250): Promise<any[]> {
  const out: any[] = [];
  let offset = 0;
  while (true) {
    const d = await get('/proceedings', { q: query, limit, offset });
    const batch = d.proceeding ?? [];
    out.push(...batch);
    if (batch.length < limit) break;
    offset += limit;
    if (offset > 5000) break; // higher safety cap
  }
  return out;
}

export async function getFilingsForProceeding(proceedingName: string): Promise<any[]> {
  const out: any[] = [];
  let offset = 0;
  const limit = 100;
  while (true) {
    const d = await get('/filings', { 'proceedings.name': proceedingName, limit, offset, sort: 'date_submission,ASC' });
    const batch = d.filing ?? [];
    out.push(...batch);
    if (batch.length < limit) break;
    offset += limit;
    if (offset > 1000) break;
  }
  return out;
}

export function normalizeFiling(raw: any): any {
  const procs = raw.proceedings ?? [];
  const primaryProc = procs[0] ?? {};
  return {
    submission_id: String(raw.id_submission ?? ''),
    proceeding_name: primaryProc.name ?? '',
    proceeding_description: primaryProc.description ?? '',
    filer_name: raw.filers?.[0]?.name ?? null,
    author_names: (raw.authors ?? []).map((a: any) => a.name).filter(Boolean),
    law_firms: (raw.lawfirms ?? []).map((l: any) => l.name).filter((n: string) => n && n !== 'FCC'),
    submission_type: raw.submissiontype?.description ?? '',
    filing_status: raw.filingstatus?.description ?? '',
    bureau: raw.bureaus?.[0]?.code ?? null,
    date_submission: raw.date_submission ?? null,
    date_received: raw.date_received ?? null,
    date_disseminated: raw.date_disseminated ?? null,
    delegated_authority_number: raw.delegated_authority_number ?? null,
    documents: (raw.documents ?? []).map((doc: any) => ({
      filename: doc.filename ?? '',
      src: doc.src ?? '',
      description: doc.description ?? null,
    })),
  };
}
