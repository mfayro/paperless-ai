import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ImapFlow } from 'imapflow';
import { z } from 'zod';

const absolute = z.string().refine(isAbsolute);
const account = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(993),
  folder: z.string().min(1).default('INBOX'),
  username: z.string().min(1),
  credentialFile: absolute,
  auth: z.enum(['password', 'accessToken']).default('password'),
  limit: z.number().int().min(1).max(500).default(100),
});

export const intakeConfig = z.strictObject({
  root: absolute,
  accounts: z.array(account).min(1).max(8).refine(a => new Set(a.map(x => x.id)).size === a.length),
  intervalSeconds: z.number().int().min(10).max(3600).default(60),
  autoImport: z.boolean().default(false),
});
export type IntakeConfig = z.output<typeof intakeConfig>;
export type MailHit = { account: string; uidValidity: string; uid: number };

// Deliberately narrow: never search a mailbox for free-form OCR text.
export function references(text: string): string[] {
  const pattern = /\b(?:rechnung(?:s?[- ]?(?:nummer|nr\.?))?|invoice(?: number| no\.?)?|beleg(?:[- ]?(?:nummer|nr\.?))?)\s*[:#-]?\s*([a-z0-9][a-z0-9/-]{3,39})(?![a-z0-9/-])/gi;
  const found = new Set<string>();
  for (const [, ref] of text.normalize('NFKC').matchAll(pattern)) {
    if (/\d{4}/.test(ref) && !/^(?:19|20)\d{2}(?:[-/]\d\d[-/]\d\d)?$/.test(ref)) found.add(ref.toUpperCase());
  }
  return [...found];
}

export async function matchMail(accounts: IntakeConfig['accounts'], reference: string, signal: AbortSignal) {
  const hits: MailHit[] = [];
  for (const a of accounts) {
    signal.throwIfAborted();
    const secret = (await readFile(a.credentialFile, 'utf8')).trimEnd();
    if (!secret) throw new Error('Empty credential');
    const client = new ImapFlow({
      host: a.host, port: a.port, secure: true, tls: { rejectUnauthorized: true },
      auth: a.auth === 'accessToken' ? { user: a.username, accessToken: secret } : { user: a.username, pass: secret },
      logger: false, disableAutoIdle: true, disableCompression: true,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    });
    const close = () => client.close();
    client.on('error', close);
    signal.addEventListener('abort', close, { once: true });
    try {
      await client.connect();
      const box = await client.mailboxOpen(a.folder, { readOnly: true });
      if (!box.readOnly || !box.uidValidity) throw new Error('Mailbox unavailable');
      if (!box.exists) continue;
      const count = Math.min(box.exists, a.limit);
      const messages = await client.fetchAll(`${box.exists - count + 1}:${box.exists}`, { uid: true, envelope: true });
      if (messages.length !== count) throw new Error('Incomplete mailbox');
      for (const m of messages) {
        if (!m.uid || !m.envelope) throw new Error('Incomplete envelope');
        const tokens = m.envelope.subject?.normalize('NFKC').toUpperCase().match(/[A-Z0-9/-]+/g);
        if (tokens?.includes(reference)) hits.push({ account: a.id, uidValidity: String(box.uidValidity), uid: m.uid });
      }
    } finally {
      signal.removeEventListener('abort', close);
      close();
    }
  }
  return hits;
}
