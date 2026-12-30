import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { intakeConfig, references, type MailHit } from '../../src/server/intake/mail.js';
import { ScanIntake } from '../../src/server/intake/worker.js';
import { createHarness, type Harness } from '../helpers/appHarness.js';

describe('Companion scanner intake', () => {
  let h: Harness;
  let root: string;
  const message = { account: 'one', uidValidity: '45', uid: 12 };
  const lookup = vi.fn(async (): Promise<MailHit[]> => [message]);
  const text = 'Invoice 45432 from Example Shop for blue paper and printer toner total 135 EUR';
  const signal = new AbortController().signal;
  const worker = (autoImport = true) => new ScanIntake(h.ctx, h.ocr, intakeConfig.parse({
    root, autoImport, accounts: [{ id: 'one', host: 'mail.invalid', username: 'test', credentialFile: join(root, 'key') }],
  }), lookup);
  const put = (name = 'scan.png') => writeFile(join(root, 'incoming', name), 'synthetic');
  beforeEach(async () => {
    h = await createHarness({ archive: 'paperless' });
    root = join(h.dataDir, 'spool');
    await mkdir(join(root, 'incoming'), { recursive: true });
    lookup.mockClear();
    h.ocrEngine.text = text;
    await put();
  });
  afterEach(() => h.close());

  it('associates a message without storing text or submitting in review mode', async () => {
    expect(await worker(false).once(signal)).toBe('matched');
    expect(lookup).toHaveBeenCalledWith(expect.anything(), '45432', signal);
    const [item] = await readdir(join(root, 'review'));
    const dir = join(root, 'review', item);
    expect(await readFile(join(dir, 'source.png'), 'utf8')).toBe('synthetic');
    const json = await readFile(join(dir, 'status.json'), 'utf8');
    expect(JSON.parse(json).mail).toEqual(message);
    expect(json).not.toContain('45432');
    expect(h.paperless.uploads).toHaveLength(0);
  });

  it('checks the task and original across restarts without a second POST', async () => {
    expect(await worker().once(signal)).toBe('pending');
    const id = h.paperless.uploads[0].documentId;
    h.paperless.intercept = r => r.path === '/api/tasks/' ? {
      status: 200, body: [{ task_id: r.query.task_id, status: 'success', related_document_ids: [id] }],
    } : undefined;
    expect(await worker().once(signal)).toBe('imported');
    await put('again.png');
    expect(await worker().once(signal)).toBe('identical_file');
    expect(h.paperless.uploads).toHaveLength(1);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('blocks further work after an ambiguous response', async () => {
    h.paperless.intercept = r => r.path.includes('post_document') ? { status: 200, body: {} } : undefined;
    await expect(worker().once(signal)).rejects.toThrow();
    await put();
    await expect(worker().once(signal)).rejects.toThrow();
    expect(h.paperless.calls('POST', '/api/documents/post_document/')).toHaveLength(1);
  });

  it('holds same and similar texts before any mailbox query', async () => {
    h.paperless.addDocument({ id: 21, content: text.toUpperCase() });
    expect(await worker().once(signal)).toBe('same_text');
    h.ocrEngine.text = text.replace('135', '155');
    await put();
    expect(await worker().once(signal)).toBe('similar_text');
    expect(lookup).not.toHaveBeenCalled();
    expect(h.paperless.uploads).toHaveLength(0);
  });

  it('holds unavailable, ambiguous and missing mail', async () => {
    lookup.mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce([message, message]).mockResolvedValueOnce([]);
    for (const reason of ['mail_error','ambiguous_mail','no_mail']) {
      await put();
      expect(await worker().once(signal)).toBe(reason);
    }
    expect(h.paperless.uploads).toHaveLength(0);
  });

  it('rejects low confidence, unreadable scans, incomplete archives and multiple references', async () => {
    h.ocrEngine.error = new Error('unreadable');
    expect(await worker().once(signal)).toBe('ocr_error');
    h.ocrEngine.error = null;
    await put();
    h.ocrEngine.text = '';
    expect(await worker().once(signal)).toBe('uncertain_ocr');
    await put();
    h.ocrEngine.text = text + ' Invoice 88991';
    expect(await worker().once(signal)).toBe('unclear_reference');
    await put();
    h.ocrEngine.text = text;
    h.paperless.addDocument({ id: 10, content: '' });
    expect(await worker().once(signal)).toBe('incomplete_archive');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('ignores links and partial files, rejects oversized uploads and leaves built-in mode alone', async () => {
    await symlink(join(root, 'missing'), join(root, 'incoming', 'link.png'));
    await put('scan.pdf.part');
    h.ctx.config.update({ archive: { builtin: { maxUploadMb: 1 } } });
    await writeFile(join(root, 'incoming', 'scan.png'), Buffer.alloc(1024 * 1024 + 1));
    expect(await worker().once(signal)).toBe('invalid_file');
    expect(await worker().once(signal)).toBeUndefined();
    await put();
    h.ctx.config.update({ archive: { mode: 'builtin' } });
    expect(await worker().once(signal)).toBeUndefined();
    expect(h.ocrEngine.calls).toHaveLength(0);
  });

  it('does not trust an archive task pointing to a different original', async () => {
    expect(await worker().once(signal)).toBe('pending');
    h.paperless.addDocument({ id: 99, content: 'Unrelated' });
    h.paperless.intercept = r => r.path === '/api/tasks/' ? {
      status: 200, body: [{ task_id: r.query.task_id, status: 'success', related_document_ids: [99] }],
    } : undefined;
    await expect(worker().once(signal)).rejects.toThrow('Unconfirmed original');
    expect(await readdir(join(root, 'completed'))).toHaveLength(0);
    expect(h.paperless.uploads).toHaveLength(1);
  });

  it('does not submit if the scan changes while matching mail', async () => {
    lookup.mockImplementationOnce(async () => {
      await writeFile(join(root, 'active', 'source.png'), 'different');
      return [message];
    });
    expect(await worker().once(signal)).toBe('changed');
    expect(h.paperless.uploads).toHaveLength(0);
  });

  it('extracts labelled numbers only', () => {
    expect(references('Rechnungsnummer: AB-10595\nRechnung 45678')).toEqual(['AB-10595', '45678']);
    expect(references('Rechnung Nr. 4711')).toEqual(['4711']);
    expect(references('Rechnung 2026')).toEqual([]);
    expect(references('Date 2026-03-01 and amount 123456')).toEqual([]);
  });
});
