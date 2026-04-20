import fs from 'node:fs/promises';
import path from 'node:path';
import pLimit from 'p-limit';

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

async function downloadOne(url: string, destPath: string): Promise<'ok' | 'skip' | 'fail'> {
  try {
    await fs.access(destPath);
    return 'skip'; // already downloaded
  } catch {}
  try {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) return 'fail';
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.writeFile(destPath, buf);
    return 'ok';
  } catch {
    return 'fail';
  }
}

async function main() {
  const companies: any[] = JSON.parse(await fs.readFile('data/companies.json', 'utf8'));
  await fs.mkdir('filings', { recursive: true });

  const limit = pLimit(10);
  let ok = 0, skip = 0, fail = 0, total = 0;

  const jobs: Promise<void>[] = [];
  for (const c of companies) {
    const slug = slugify(c.company_name);
    const coDir = path.join('filings', slug);
    await fs.mkdir(coDir, { recursive: true });

    // Write a manifest.json per company so the folder is self-describing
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
    }, null, 2));

    for (const f of c.filings) {
      for (const doc of f.documents ?? []) {
        if (!doc.src) continue;
        total++;
        const ext = path.extname(doc.filename || '.pdf') || '.pdf';
        const safeName = `${f.proceeding_name}__${f.submission_type}__${f.submission_id}__${slugify(doc.filename || 'doc')}${ext.includes('.') ? '' : ext}`.replace(/\s+/g, '_').slice(0, 220);
        const dest = path.join(coDir, safeName);
        jobs.push(limit(async () => {
          const r = await downloadOne(doc.src, dest);
          if (r === 'ok') ok++;
          else if (r === 'skip') skip++;
          else fail++;
          if ((ok + skip + fail) % 100 === 0) {
            console.log(`[download] ${ok + skip + fail}/${total} (ok=${ok} skip=${skip} fail=${fail})`);
          }
        }));
      }
    }
  }

  await Promise.all(jobs);
  console.log(`[download] DONE — total=${total} ok=${ok} skipped=${skip} failed=${fail}`);
}

main().catch(e => { console.error(e); process.exit(1); });
