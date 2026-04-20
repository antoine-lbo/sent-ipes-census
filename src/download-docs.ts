import fs from 'node:fs/promises';
import path from 'node:path';
import pLimit from 'p-limit';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Chrome/122.0.0.0 Safari/537.36';

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

/**
 * FCC's /filings list endpoint returns document src URLs in two shapes:
 *   (a) direct binaries: https://docs.fcc.gov/public/attachments/DA-*.pdf
 *   (b) SPA wrappers:    https://www.fcc.gov/ecfs/document/{id}/1  (HTML shell)
 * The (b) form has a plural-path sibling that IS the real binary:
 *                        https://www.fcc.gov/ecfs/documents/{id}/1
 * We transform (b) to plural before fetching. Validated against a sample
 * returning content-type application/octet-stream and the correct magic bytes.
 */
export function resolveDocUrl(src: string): string {
  const m = src.match(/^(https?:\/\/www\.fcc\.gov\/ecfs)\/document\/(\d+)\/(\d+)$/);
  if (m) return `${m[1]}/documents/${m[2]}/${m[3]}`;
  return src;
}

/** Pick a clean filename with the correct extension. */
export function safeFilename(prefix: string, filenameHint: string | null, fallbackUrl: string): string {
  const base = filenameHint && filenameHint.trim() ? filenameHint : path.basename(new URL(fallbackUrl).pathname || 'doc');
  const ext = (path.extname(base).slice(1) || 'pdf').toLowerCase();
  const stem = path.basename(base, path.extname(base));
  return `${prefix}__${slug(stem)}.${ext}`.replace(/\s+/g, '_').slice(0, 220);
}

/** Read first 4 bytes, return a simple tag of what the file actually IS. */
export function sniffMagic(buf: Buffer): 'pdf' | 'docx_zip' | 'doc_ole' | 'html' | 'other' {
  if (buf.length < 4) return 'other';
  const hex = buf.subarray(0, 4).toString('hex');
  const ascii = buf.subarray(0, 4).toString('ascii');
  if (ascii === '%PDF') return 'pdf';
  if (hex === '504b0304') return 'docx_zip';
  if (hex === 'd0cf11e0') return 'doc_ole';
  if (/^<!doc|^<htm/i.test(ascii)) return 'html';
  return 'other';
}

async function downloadAndValidate(url: string, destPath: string): Promise<'ok' | 'skip' | 'fail_html' | 'fail_other'> {
  try {
    const existing = await fs.readFile(destPath);
    if (sniffMagic(existing) !== 'html' && existing.length > 100) return 'skip';
  } catch {}
  try {
    const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA } });
    if (!res.ok) return 'fail_other';
    const buf = Buffer.from(await res.arrayBuffer());
    const tag = sniffMagic(buf);
    if (tag === 'html') return 'fail_html';
    if (buf.length < 100) return 'fail_other';
    await fs.writeFile(destPath, buf);
    return 'ok';
  } catch {
    return 'fail_other';
  }
}

async function main() {
  const companies: any[] = JSON.parse(await fs.readFile('data/companies.json', 'utf8'));
  await fs.mkdir('filings', { recursive: true });

  const limit = pLimit(10);
  let ok = 0, skip = 0, fail_html = 0, fail_other = 0, total = 0;

  const jobs: Promise<void>[] = [];
  for (const c of companies) {
    const coSlug = slug(c.company_name);
    const coDir = path.join('filings', coSlug);
    await fs.mkdir(coDir, { recursive: true });

    await fs.writeFile(path.join(coDir, 'manifest.json'), JSON.stringify({
      company_name: c.company_name,
      company_id: c.company_id,
      primary_docket: c.primary_docket,
      all_dockets: c.all_dockets,
      application_status: c.application_status,
      application_status_signal: c.application_status_signal,
      law_firms: c.law_firms,
      attorneys: c.attorneys,
      filing_count: c.filings.length,
      no_application_filing_found: c.no_application_filing_found ?? false,
    }, null, 2));

    for (const f of c.filings) {
      for (const doc of f.documents ?? []) {
        if (!doc.src) continue;
        total++;
        const prefix = `${f.proceeding_name}__${f.submission_type}__${f.submission_id}`;
        const safeName = safeFilename(prefix, doc.filename, doc.src);
        const dest = path.join(coDir, safeName);
        const url = resolveDocUrl(doc.src);
        jobs.push(limit(async () => {
          const r = await downloadAndValidate(url, dest);
          if (r === 'ok') ok++;
          else if (r === 'skip') skip++;
          else if (r === 'fail_html') fail_html++;
          else fail_other++;
          if ((ok + skip + fail_html + fail_other) % 100 === 0) {
            console.log(`[download] ${ok + skip + fail_html + fail_other}/${total} (ok=${ok} skip=${skip} html_fail=${fail_html} other_fail=${fail_other})`);
          }
        }));
      }
    }
  }

  await Promise.all(jobs);
  console.log(`[download] DONE total=${total} ok=${ok} skipped=${skip} html_fail=${fail_html} other_fail=${fail_other}`);
  if (fail_html > 50) {
    console.warn(`[download] WARNING ${fail_html} files came back as HTML SPA. URL transform may be missing a pattern.`);
  }
}

// Only run when invoked directly (not when imported as a library)
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error(e); process.exit(1); });
}
