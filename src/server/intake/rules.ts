import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import type { MailHit } from './mail.js';

const key = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);
const id = z.number().int().positive();
const fields = z.strictObject({
  tags: z.array(id).max(25).refine(a => new Set(a).size === a.length).optional(),
  document_type: id.optional(),
  correspondent: id.optional(),
  storage_path: id.optional(),
}).refine(f => !!(f.tags?.length || f.document_type || f.correspondent || f.storage_path));

const rule = z.strictObject({
  id: key,
  approved: z.boolean().default(false),
  account: key,
  sender: z.email().toLowerCase(),
  scanContains: z.array(z.string().trim().min(4).max(120)).min(1).max(8),
  action: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('review') }),
    z.strictObject({ type: z.literal('assign'), fields }),
  ]),
});
export const memory = z.strictObject({
  version: z.literal(1),
  rules: z.array(rule).max(200).refine(list => new Set(list.map(r => r.id)).size === list.length),
});

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

// Only operator-approved data from a dedicated local file. No model or mail text can write rules.
export async function readMemory(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 256 * 1024 || stat.mode & 0o022) throw new Error('Invalid rule file');
    const raw = await file.readFile('utf8');
    return { ...memory.parse(JSON.parse(raw)), revision: createHash('sha256').update(raw).digest('hex') };
  } finally { await file.close(); }
}

export function selectRules(book: z.output<typeof memory>, hit: MailHit, scan: string) {
  const text = normalize(scan);
  return book.rules.filter(r => r.approved && r.account === hit.account && r.sender === hit.sender &&
    r.scanContains.every(phrase => text.includes(normalize(phrase))));
}
