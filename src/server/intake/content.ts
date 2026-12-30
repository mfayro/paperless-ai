import { createHash } from 'node:crypto';
import { simpleParser } from 'mailparser';
import { inspectFile, sniffType } from '../archive/files.js';
import type { OcrService } from '../ocr/service.js';

export type Evidence = 'subject' | 'body' | 'attachment_text' | 'attachment_ocr' | 'attachment_bytes';
export interface ScanContext {
  digest: string;
  ocr: Pick<OcrService, 'readFile'>;
}
export interface Budget {
  bytes: number;
  attachments: number;
  ocr: number;
}

export function containsReference(text: string | undefined, reference: string) {
  return !!reference && !!text?.normalize('NFKC').toUpperCase().match(/[A-Z0-9/-]+/g)?.includes(reference);
}

// Parse MIME locally. Never render HTML, follow links, unpack archives or save filenames.
export async function inspectMessage(source: Buffer, reference: string, scan: ScanContext,
  budget: Budget, signal: AbortSignal): Promise<Evidence[]> {
  signal.throwIfAborted();
  const msg = await simpleParser(source, {
    skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true, maxHtmlLengthToParse: 500000,
  });
  const evidence = new Set<Evidence>();
  if (containsReference(msg.text, reference)) evidence.add('body');
  for (const part of msg.attachments) {
    signal.throwIfAborted();
    if (--budget.attachments < 0) throw new Error('Attachment limit');
    const data = part.content;
    if (createHash('sha256').update(data).digest('hex') === scan.digest) {
      evidence.add('attachment_bytes');
      continue;
    }
    if (!reference || part.contentDisposition === 'inline') continue;
    const type = sniffType(data);
    if (!type && part.contentType === 'text/plain') {
      if (containsReference(data.toString('utf8'), reference)) evidence.add('attachment_text');
      continue;
    }
    if (!type || !['application/pdf', 'image/jpeg', 'image/png', 'image/tiff'].includes(type)) continue;
    if (type === 'application/pdf') {
      const pdf = await inspectFile(data, type, 10);
      if (!pdf.pages || pdf.pages > 10) throw new Error('PDF limit');
      if (pdf.text.trim()) {
        if (containsReference(pdf.text, reference)) evidence.add('attachment_text');
        continue;
      }
    }
    if (--budget.ocr < 0) throw new Error('OCR limit');
    const result = await scan.ocr.readFile(data, { label: 'Attachment', signal, maxPages: 10 });
    if (!result.totalPages || result.totalPages !== result.pages.length ||
        result.pages.some(p => !p.text.trim() || !(p.meanScore >= 0.8))) throw new Error('Incomplete OCR');
    if (containsReference(result.text, reference)) evidence.add('attachment_ocr');
  }
  return [...evidence];
}
