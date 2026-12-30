import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ImapFlow } from 'imapflow';
import { containsReference, inspectMessage, type Evidence, type ScanContext } from './content.js';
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
  matchContent: z.boolean().default(false),
  limit: z.number().int().min(1).max(500).default(100),
});

export const intakeConfig = z.strictObject({
  root: absolute,
  rulesFile: absolute.optional(),
  reviewDesk: z.boolean().default(false),
  ruleEditor: z.boolean().default(false),
  accounts: z.array(account).min(1).max(8).refine(a => new Set(a.map(x => x.id)).size === a.length),
  intervalSeconds: z.number().int().min(10).max(3600).default(60),
  autoImport: z.boolean().default(false),
});
export type IntakeConfig = z.output<typeof intakeConfig>;
export type MailHit = { account: string; uidValidity: string; uid: number; sender?: string; evidence?: Evidence[] };

async function connectClient(a: IntakeConfig['accounts'][number]) {
    const secret = (await readFile(a.credentialFile, 'utf8')).trimEnd();
    if (!secret) throw new Error('Empty credential');
    return new ImapFlow({
      host: a.host, port: a.port, secure: true, tls: { rejectUnauthorized: true },
      auth: a.auth === 'accessToken' ? { user: a.username, accessToken: secret } : { user: a.username, pass: secret },
      logger: false, disableAutoIdle: true, disableCompression: true,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    });
}

// Deliberately narrow: never search a mailbox for free-form OCR text.
export function references(text: string): string[] {
  const pattern = /\b(?:rechnung(?:s?[- ]?(?:nummer|nr\.?))?|invoice(?: number| no\.?)?|beleg(?:[- ]?(?:nummer|nr\.?))?)\s*[:#-]?\s*([a-z0-9][a-z0-9/-]{3,39})(?![a-z0-9/-])/gi;
  const found = new Set<string>();
  for (const [, ref] of text.normalize('NFKC').matchAll(pattern)) {
    if (/\d{4}/.test(ref) && !/^(?:19|20)\d{2}(?:[-/]\d\d[-/]\d\d)?$/.test(ref)) found.add(ref.toUpperCase());
  }
  return [...found];
}

export async function matchMail(accounts: IntakeConfig['accounts'], reference: string, signal: AbortSignal, scan?: ScanContext) {
  const budget = { bytes: 32 * 1024 * 1024, attachments: 50, ocr: 4 };
  const hits: MailHit[] = [];
  for (const a of accounts) {
    signal.throwIfAborted();
    if (!reference && !a.matchContent) continue;
    const client = await connectClient(a);
    // Finish bounded PEEK requests and close the socket before running potentially slow OCR.
    const batch: { hit: MailHit; evidence: Evidence[]; source?: Buffer }[] = [];
    const close = () => client.close();
    client.on('error', close);
    signal.addEventListener('abort', close, { once: true });
    try {
      await client.connect();
      const box = await client.mailboxOpen(a.folder, { readOnly: true });
      if (!box.readOnly || !box.uidValidity) throw new Error('Mailbox unavailable');
      if (!box.exists) continue;
      const count = Math.min(box.exists, a.limit);
      const messages = await client.fetchAll(`${box.exists - count + 1}:${box.exists}`, { uid: true, envelope: true, size: a.matchContent });
      if (messages.length !== count) throw new Error('Incomplete mailbox');
      for (const m of messages) {
        if (!m.uid || !m.envelope) throw new Error('Incomplete envelope');
        const evidence: Evidence[] = [];
        if (containsReference(m.envelope.subject, reference)) evidence.push('subject');
        let source: Buffer | undefined;
        if (a.matchContent) {
          signal.throwIfAborted();
          const size = m.size;
          if (!scan || !size || !Number.isSafeInteger(size) || size < 1 || size > Math.min(8 * 1024 * 1024, budget.bytes))
            throw new Error('Message limit');
          budget.bytes -= size;
          const item = await client.fetchOne(String(m.uid), { uid: true, source: { start: 0, maxLength: size } }, { uid: true });
          if (!item || item.uid !== m.uid || item.source?.length !== size) throw new Error('Incomplete message');
          source = item.source;
        }
        const from = m.envelope.from;
        const sender = from?.length === 1 ? from[0].address?.toLowerCase() : undefined;
        batch.push({ hit: { account: a.id, uidValidity: String(box.uidValidity), uid: m.uid, sender }, evidence, source });
      }
    } finally {
      signal.removeEventListener('abort', close);
      close();
    }
    for (const { hit, evidence, source } of batch) {
      signal.throwIfAborted();
      if (source && scan) evidence.push(...await inspectMessage(source, reference, scan, budget, signal));
      if (evidence.length) hits.push({ ...hit, evidence });
    }
  }
  return hits;
}

// Resolve only the stored message in its original mailbox generation. Never send raw MIME to the browser.
export async function previewMail(config: IntakeConfig, ref: MailHit, signal: AbortSignal) {
 const a=config.accounts.find(x=>x.id===ref.account);
 if(!a)throw new Error('Mailbox changed');
 const client=await connectClient(a);
 const close=()=>client.close();
 client.on('error',close);
 signal.addEventListener('abort',close,{once:true});
 try {
  await client.connect();
  const box=await client.mailboxOpen(a.folder,{readOnly:true});
  if(!box.readOnly || String(box.uidValidity)!==ref.uidValidity) throw new Error('Mailbox changed');
  const msg=await client.fetchOne(String(ref.uid),{uid:true,envelope:true,size:a.matchContent},{uid:true});
  if(!msg || msg.uid!==ref.uid || !msg.envelope)throw new Error('Message unavailable');
  const from=msg.envelope.from;
  const result:import('../../shared/intakeReview.js').MailPreview={
    sender:from?.length===1?from[0].address?.toLowerCase():undefined,
    subject:(msg.envelope.subject??'').slice(0,512),attachments:[]
  };
  if(!a.matchContent)return result;
  const size=msg.size;
  if(!size||size<1||size>8*1024*1024)throw new Error('Message limit');
  const full=await client.fetchOne(String(ref.uid),{uid:true,source:{start:0,maxLength:size}},{uid:true});
  if(!full||full.uid!==ref.uid||full.source?.length!==size)throw new Error('Incomplete message');
  close();
  const {simpleParser}=await import('mailparser');
  const parsed=await simpleParser(full.source,{skipImageLinks:true,skipTextToHtml:true,skipTextLinks:true,maxHtmlLengthToParse:500000});
  result.body=(parsed.text??'').slice(0,16000);
  if(parsed.attachments.length>50)throw new Error('Attachment limit');
  const {inspectFile,sniffType}=await import('../archive/files.js');
  let pdfBudget=4, imageBudget=4;
  for(const part of parsed.attachments){
    signal.throwIfAborted();
    const binary=sniffType(part.content);
    const type=binary??part.contentType;
    let preview:string|undefined;
    if(binary&&['image/jpeg','image/png','image/tiff'].includes(binary)&&imageBudget>0){
      imageBudget--;
      const sharp=(await import('sharp')).default;
      const webp=await sharp(part.content,{limitInputPixels:50000000}).resize({width:800,height:1000,fit:'inside',withoutEnlargement:true}).webp().toBuffer().catch(()=>null);
      if(webp&&webp.length<512000)preview=webp.toString('base64');
    }
    const text=type==='text/plain'?part.content.toString('utf8',0,4000):type==='application/pdf'&&pdfBudget-->0?
      (await inspectFile(part.content,type,10)).text.slice(0,4000):undefined;
    result.attachments.push({type,bytes:part.content.length,text,preview});
  }
  return result;
 } finally {signal.removeEventListener('abort',close);close()}
}
