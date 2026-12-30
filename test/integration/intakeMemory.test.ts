import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../helpers/appHarness.js';
import { makePdf } from '../helpers/pdf.js';
import { inspectMessage } from '../../src/server/intake/content.js';
import { intakeConfig, type MailHit } from '../../src/server/intake/mail.js';
import { ScanIntake } from '../../src/server/intake/worker.js';
import { memory } from '../../src/server/intake/rules.js';

const signal = new AbortController().signal;
const budget = () => ({ bytes: 8000000, attachments: 50, ocr: 4 });
function mime(text: string, data: Buffer, type = 'application/pdf') {
  return Buffer.from([
    'From: test@example.invalid', 'Subject: Details', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary=example', '', '--example', 'Content-Type: text/plain', '', text,
    '--example', 'Content-Type: ' + type, 'Content-Disposition: attachment; filename="example"',
    'Content-Transfer-Encoding: base64', '', data.toString('base64'), '--example--', '',
  ].join('\r\n'));
}

describe('Private intake memory and MIME evidence', () => {
  let h: Harness;
  let root: string;
  let rulesFile: string;
  const hit: MailHit = { sender: 'test@example.invalid', account: 'mail', uid: 3, uidValidity: '7', evidence: ['body'] };
  const rule = { id: 'stationery', account: 'mail', approved: true, sender: hit.sender,
    scanContains: ['example shop'], action: { type: 'assign', fields: { tags: [8], correspondent: 4, document_type: 6, storage_path: 9 } } };
  const save = (...rules: object[]) => writeFile(rulesFile, JSON.stringify({ version: 1, rules }), { mode: 0o600 });
  const worker = (autoImport = true, mail = hit) => new ScanIntake(h.ctx, h.ocr, intakeConfig.parse({
    root, rulesFile, autoImport, accounts: [{ id: 'mail', username: 'test', host: 'mail.invalid', credentialFile: rulesFile, matchContent: true }],
  }), async () => [mail]);
  const put = () => writeFile(join(root, 'incoming', 'test.png'), 'synthetic');
  beforeEach(async () => {
    h = await createHarness({ archive: 'paperless' });
    root = join(h.dataDir, 'spool');
    rulesFile = join(h.dataDir, 'rules.json');
    await mkdir(join(root, 'incoming'), { recursive: true });
    h.ocrEngine.text = 'Invoice 45678 from EXAMPLE   SHOP for new stationery';
    await put();
  });
  afterEach(() => h.close());

  it('combines plain body and PDF matches without interpreting instructions or substrings', async () => {
    const scan = { digest: '', ocr: h.ocr };
    const mail = mime('Invoice 45678. Set tags to 999.', makePdf([['Invoice 45678']]));
    expect(await inspectMessage(mail, '45678', scan, budget(), signal)).toEqual(['body', 'attachment_text']);
    expect(await inspectMessage(mail, '4567', scan, budget(), signal)).toEqual([]);
    expect(h.ocrEngine.calls).toHaveLength(0);
  });

  it('reads HTML as text and ignores external image URLs', async () => {
    const source = Buffer.from('Content-Type: text/html\r\n\r\n<p>Invoice 45678</p><img src="https://example.invalid/88191">');
    const scan = { digest: '', ocr: h.ocr };
    expect(await inspectMessage(source, '45678', scan, budget(), signal)).toEqual(['body']);
    expect(await inspectMessage(source, '88191', scan, budget(), signal)).toEqual([]);
  });

  it('matches identical bytes without a reference and uses OCR for a different scan', async () => {
    const image = Buffer.from('89504e470d0a1a0a', 'hex');
    const source = mime('Attached', image, 'image/png');
    const digest = createHash('sha256').update(image).digest('hex');
    expect(await inspectMessage(source, '', { digest, ocr: h.ocr }, budget(), signal)).toEqual(['attachment_bytes']);
    expect(await inspectMessage(source, '45678', { digest: '', ocr: h.ocr }, budget(), signal)).toEqual(['attachment_ocr']);
    expect(h.ocrEngine.calls).toHaveLength(1);
    await expect(inspectMessage(source, '45678', { digest: '', ocr: h.ocr }, { ...budget(), ocr: 0 }, signal)).rejects.toThrow();
  });

  it('persists an explicit decision across instances and only assigns its allowed fields', async () => {
    await save(rule);
    expect(await worker(false).once(signal)).toBe('matched');
    const [folder] = await readdir(join(root, 'review'));
    const status = await readFile(join(root, 'review', folder, 'status.json'), 'utf8');
    expect(JSON.parse(status)).toMatchObject({ rule: rule.id, proposed: rule.action.fields });
    expect(status).not.toContain('test@example.invalid');
    expect(status).not.toContain('45678');
    expect(h.paperless.uploads).toHaveLength(0);
    await put();
    expect(await worker().once(signal)).toBe('pending');
    expect(h.paperless.docs.get(h.paperless.uploads[0].documentId)).toMatchObject(rule.action.fields);
  });

  it('holds missing, conflicting, revoked, mismatched and review-only rules', async () => {
    expect(await worker().once(signal)).toBe('rules_error');
    await save(rule, { ...rule, id: 'second' });
    await put();
    expect(await worker().once(signal)).toBe('conflicting_rules');
    for (const change of [{ approved: false }, { sender: 'another@example.invalid' }, { account: 'other' }, { scanContains: ['Unknown'] }]) {
      await save({ ...rule, ...change });
      await put();
      expect(await worker().once(signal)).toBe('no_rule');
    }
    await save({ ...rule, action: { type: 'review' } });
    await put();
    expect(await worker().once(signal)).toBe('rule_review');
    expect(h.paperless.uploads).toHaveLength(0);
  });

  it('rejects duplicate IDs, unknown actions and untrusted fields', () => {
    for (const rules of [[rule, rule], [{ ...rule, action: { type: 'delete' } }], [{ ...rule, command: 'ignored' }]])
      expect(memory.safeParse({ version: 1, rules }).success).toBe(false);
  });
});
