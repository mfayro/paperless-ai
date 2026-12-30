import { createHash } from 'node:crypto';
import type { AppContext } from '../context.js';
import { inspectFile } from '../archive/files.js';

type Candidate = { digest?: string; text: string };
type Match = { reason: 'identical_file' | 'same_text' | 'similar_text'; existing_id?: number; previous_index?: number };
type Row = { id: number; content: string; versions?: { checksum?: string }[] };
type Page = { count: number; next: string | null; results: Row[] };

// Ignore layout, but retain punctuation, signs and numbers. Only file equality can skip a file.
function profile(raw: string) {
  // Bound memory for adversarial text and unusually long OCR. Never compare a truncated prefix.
  const text = raw.length > 200_000 ? '' : raw.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
  const tokens = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const pairs = new Set<string>();
  for (let i = 1; i < tokens.length; i++) pairs.add(tokens[i - 1] + ' ' + tokens[i]);
  return { text, pairs };
}

function compare(a: ReturnType<typeof profile>, b: ReturnType<typeof profile>): Match['reason'] | undefined {
  if (!a.text || !b.text) return;
  if (a.text === b.text) return 'same_text';
  if (Math.min(a.pairs.size, b.pairs.size) < 7) return;
  let common = 0;
  for (const pair of a.pairs) if (b.pairs.has(pair)) common++;
  if (2 * common >= 0.7 * (a.pairs.size + b.pairs.size)) return 'similar_text';
}

export async function uploadCandidate({ data, name }: { data: Buffer; name: string }): Promise<Candidate> {
  const digest = createHash('sha256').update(data).digest('hex');
  let text = '';
  if (data.subarray(0, 5).toString() === '%PDF-') {
    const pdf = await inspectFile(data, 'application/pdf');
    if (pdf.pages && pdf.pages <= 1000) text = pdf.text;
  } else if (data.length <= 800_000 && /\.txt$/i.test(name)) text = data.toString('utf8');
  return { digest, text };
}

// One pass per request. Never cache OCR text across users or follow server-provided URLs.
export async function checkDuplicates(ctx: AppContext, files: Candidate[], signal?: AbortSignal, beforeId?: number) {
  const profiles = files.map(f => profile(f.text));
  const matches: (Match | undefined)[] = files.map(() => undefined);
  const api = ctx.paperless();
  let checked = 0;
  let expected: number | undefined;
  let last = 0;
  let checksums = (await api.connect()).apiVersion >= 10;
  let missingText = false;
  for (let page = 1; ; page++) {
    const rows = await api.req<Page>('/documents/', {
      query: { fields: 'id,versions,content', ordering: 'id', page_size: 50, page, truncate_content: false },
      signal,
    });
    expected ??= rows.count;
    if (expected !== rows.count || !Number.isSafeInteger(expected) || expected > 10000 || (!rows.results.length && rows.next))
      throw new Error('Incomplete duplicate check');
    for (const row of rows.results) {
      if (!Number.isSafeInteger(row.id) || row.id <= last || typeof row.content !== 'string') throw new Error('Incomplete duplicate check');
      checked++;
      last = row.id;
      if (beforeId && row.id >= beforeId) continue;
      const sums = row.versions?.map(v => v.checksum?.toLowerCase()) ?? [];
      if (!sums.length || sums.some(h => !h || !/^[a-f0-9]{64}$/.test(h))) checksums = false;
      const other = profile(row.content);
      if (!other.text) missingText = true;
      for (const [i, file] of files.entries()) {
        const previous = matches[i]?.reason;
        if (previous === 'identical_file') continue;
        if (file.digest && sums.includes(file.digest)) matches[i] = { reason: 'identical_file', existing_id: row.id };
        else if (previous !== 'same_text') {
          const reason = compare(profiles[i], other);
          if (reason && (!previous || reason === 'same_text')) matches[i] = { reason, existing_id: row.id };
        }
      }
    }
    if (!rows.next) break;
  }
  if (checked !== expected) throw new Error('Incomplete duplicate check');
  return files.map((_, i) => ({
    match: matches[i],
    coverage: { checked, checksums, text_available: !!profiles[i].text, missing_archive_text: missingText },
    againstEarlier(sent: number[]): Match | undefined {
      for (const j of sent) {
        const reason = compare(profiles[i], profiles[j]);
        if (reason) return { reason, previous_index: j };
      }
    },
  }));
}
