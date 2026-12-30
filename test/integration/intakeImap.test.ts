import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchMail, intakeConfig } from '../../src/server/intake/mail.js';
import { FakeOcrEngine } from '../helpers/fakeOcr.js';

const io = vi.hoisted(() => ({
  closed: false,
  source: vi.fn(),
  open: vi.fn(),
  list: vi.fn(),
  connect: vi.fn(),
  secret: vi.fn(),
}));
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), readFile: io.secret,
}));
vi.mock('imapflow', () => ({
  ImapFlow: class {
    connect = io.connect;
    mailboxOpen = io.open;
    fetchAll = io.list;
    fetchOne = io.source;
    on() { return this; }
    close() { io.closed = true; }
  },
}));

const signal = new AbortController().signal;
const accounts = intakeConfig.parse({ root: '/spool', accounts: [
  { id: 'one', host: 'mail.invalid', username: 'test', credentialFile: '/secret', matchContent: true, limit: 2 },
] }).accounts;
const image = Buffer.from('Content-Type: image/png\r\nContent-Disposition: attachment\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=');
const body = Buffer.from('Content-Type: text/plain\r\n\r\nInvoice 55555');
const envelope = { subject: 'Order', from: [{ address: 'TEST@example.invalid' }] };
const rows = [{ uid: 3, envelope, size: image.length }, { uid: 4, envelope, size: body.length }];

describe('Read-only mail retrieval', () => {
  beforeEach(() => {
    io.closed = false;
    io.secret.mockResolvedValue('fixture');
    io.open.mockResolvedValue({ readOnly: true, uidValidity: 1n, exists: 4 });
    io.list.mockResolvedValue(rows);
    io.source.mockImplementation(async (id: string) => ({ uid: Number(id), source: id === '3' ? image : body }));
  });
  afterEach(() => vi.resetAllMocks());

  it('finishes bounded UID reads and closes IMAP before running OCR', async () => {
    const engine = new FakeOcrEngine();
    engine.text = 'Invoice 55555';
    const ocr = { async readFile(bytes: Uint8Array) {
      expect(io.closed).toBe(true);
      expect(io.source).toHaveBeenCalledTimes(2);
      return engine.run(bytes, { dpi: 150, maxPages: 10 });
    } };
    const hits = await matchMail(accounts, '55555', signal, { digest: '', ocr });
    expect(io.open).toHaveBeenCalledWith('INBOX', { readOnly: true });
    expect(io.list).toHaveBeenCalledWith('3:4', { uid: true, envelope: true, size: true });
    expect(io.source).toHaveBeenCalledWith('3', { uid: true, source: { start: 0, maxLength: image.length } }, { uid: true });
    expect(hits).toMatchObject([{ uid: 3, sender: 'test@example.invalid', evidence: ['attachment_ocr'] }, { uid: 4, evidence: ['body'] }]);
  });

  it('never fetches content by default', async () => {
    expect(await matchMail([{ ...accounts[0], matchContent: false }], '55555', signal)).toEqual([]);
    expect(io.source).not.toHaveBeenCalled();
  });

  it('rejects oversize messages and incomplete retrieval', async () => {
    const scan = { digest: '', ocr: { readFile: vi.fn() } };
    io.list.mockResolvedValueOnce([{ ...rows[0], size: 9000000 }, rows[1]]);
    await expect(matchMail(accounts, '55555', signal, scan)).rejects.toThrow('Message limit');
    expect(io.source).not.toHaveBeenCalled();
    io.source.mockResolvedValueOnce({ uid: 3, source: Buffer.alloc(1) });
    await expect(matchMail(accounts, '55555', signal, scan)).rejects.toThrow('Incomplete message');
    expect(io.closed).toBe(true);
  });
});
