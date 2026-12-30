import { mkdir, writeFile, readFile, readdir, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { createHarness, type Harness } from '../helpers/appHarness.js';
import { makePdf } from '../helpers/pdf.js';
import { ScanIntake } from '../../src/server/intake/worker.js';
import { intakeConfig } from '../../src/server/intake/mail.js';
import type { ReviewRow } from '../../src/shared/intakeReview.js';

let h: Harness, cookie: string, worker: ScanIntake, root: string;
const url = '/api/intake-review';
const signal = new AbortController().signal;
const text = 'Invoice 548632 sample paper dated May 20 with many blue pencils';
const get = (row?: ReviewRow, view = 'detail') =>
  h.inject({ method: 'GET', headers: { cookie }, url: row ? url + '?' + new URLSearchParams({ ...key(row), view }) : url });
const key = ({ id, revision, folder }: ReviewRow) => ({ id, revision, folder });
const list = async () => {
  const r = await get();
  expect(r.statusCode, r.body).toBe(200);
  return r.json().rows as ReviewRow[];
};
const decide = (row: ReviewRow, op = 'submit', fields: object = { tags: [8] }) =>
  h.inject({ method: 'POST', url, headers: { cookie }, payload: { ...key(row), fields, op } });
const put = async () => {
  await writeFile(join(root, 'incoming', 'sample.pdf'), makePdf([[text]]));
  await worker.once(signal);
  return (await list())[0];
};
beforeEach(async () => {
  h = await createHarness({ archive: 'paperless' });
  cookie = await h.login();
  h.paperless.addTag('Paper', 8);
  root = join(h.dataDir, 'spool');
  await mkdir(join(root, 'incoming'), { recursive: true });
  const config = intakeConfig.parse({
    root,
    reviewDesk: true,
    accounts: [{ id: 'one', host: 'mail.invalid', username: 'test', credentialFile: '/secret' }],
  });
  const file = join(h.dataDir, 'settings.json');
  await writeFile(file, JSON.stringify(config));
  vi.stubEnv('PAPERLESS_AI_INTAKE_CONFIG', file);
  h.ocrEngine.text = text;
  worker = new ScanIntake(h.ctx, h.ocr, config, async () => [
    { account: 'one', uidValidity: '1', uid: 3, evidence: ['subject'] },
  ]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await h.close();
});
it('shows a private review, defers and restores without reusing stale links', async () => {
  const row = await put();
  expect((await h.inject({ method: 'GET', url })).statusCode).toBe(401);
  expect(JSON.stringify(row)).not.toContain('548632');
  const detail = await get(row);
  expect(detail.headers['cache-control']).toBe('no-store');
  expect(detail.json()).toMatchObject({ text, mail: { uid: 3 }, canSubmit: true });
  expect((await get(row, 'image')).headers['content-type']).toContain('image/webp');
  expect((await decide(row, 'defer')).statusCode).toBe(200);
  expect((await decide(row)).statusCode).not.toBe(200);
  const [held] = await list();
  expect(held.folder).toBe('deferred');
  expect((await decide(held)).statusCode).toBe(409);
  expect((await decide(held, 'restore')).statusCode).toBe(200);
  expect((await list())[0].id).not.toBe(row.id);
  expect(h.paperless.uploads).toHaveLength(0);
});
it('applies corrected fields once and leaves verification to the worker', async () => {
  const row = await put();
  expect((await decide(row, 'submit', { tags: [888] })).statusCode).toBe(400);
  const result = await decide(row);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json().status).toBe('pending');
  expect((await decide(row)).statusCode).not.toBe(200);
  expect(h.paperless.uploads).toHaveLength(1);
  const id = h.paperless.uploads[0].documentId;
  h.paperless.intercept = (r) =>
    r.path === '/api/tasks/'
      ? { status: 200, body: [{ task_id: r.query.task_id, status: 'success', related_document_ids: [id] }] }
      : undefined;
  expect(await worker.once(signal)).toBe('imported');
  expect(await list()).toHaveLength(0);
  const duplicate = await put();
  expect(duplicate.folder).toBe('duplicates');
  expect((await decide(duplicate)).statusCode).toBe(409);
});
it('rechecks archive changes and rejects altered sources, traversal and links', async () => {
  const row = await put();
  h.paperless.addDocument({ id: 42, content: text });
  expect((await decide(row)).statusCode).toBe(409);
  const path = join(root, row.folder, row.id, 'source.pdf');
  await writeFile(path, 'changed');
  expect((await decide(row)).statusCode).toBe(409);
  await unlink(path);
  await symlink(join(root, row.folder, row.id, 'status.json'), path);
  expect((await get(row)).statusCode).not.toBe(200);
  expect((await get({ ...row, id: '..' })).statusCode).toBe(400);
  expect(h.paperless.uploads).toHaveLength(0);
});
it('never retries an uncertain manual upload', async () => {
  const row = await put();
  h.paperless.intercept = (r) => (r.path.includes('post_document') ? { status: 200, body: {} } : undefined);
  expect((await decide(row)).statusCode).toBe(503);
  expect(JSON.parse(await readFile(join(root, 'active', 'status.json'), 'utf8')).status).toBe('unconfirmed');
  expect(await readdir(join(root, 'review'))).toEqual([]);
  await expect(worker.once(signal)).rejects.toThrow();
  expect(h.paperless.calls('POST', '/api/documents/post_document/')).toHaveLength(1);
});
it('limits access to admin sessions, requires CSRF and rejects disabled access', async () => {
  const row = await put();
  const user = h.ctx.repos.users.byUsername('admin')!;
  const token = h.ctx.repos.apiKeys.create(user.id, { name: 'test', scopes: ['admin', 'read'] });
  expect((await h.inject({ method: 'GET', url, headers: { 'x-api-key': token.key } })).statusCode).toBe(403);
  const created = await h.inject({
    method: 'POST',
    url: '/api/users',
    headers: { cookie },
    payload: { username: 'member', password: 'testing-member-42' },
  });
  expect(created.statusCode).toBe(200);
  const member = await h.login('member', 'testing-member-42');
  expect((await h.inject({ method: 'GET', url, headers: { cookie: member } })).statusCode).toBe(403);
  expect(
    (await h.app.inject({ method: 'POST', url, headers: { cookie }, payload: { ...key(row), op: 'defer' } })).statusCode,
  ).toBe(403);
  vi.stubEnv('PAPERLESS_AI_INTAKE_CONFIG', '');
  expect((await get()).json()).toEqual({ enabled: false });
  expect((await decide(row)).statusCode).toBe(409);
});
it('shows a matching original and requires explicit comparison', async () => {
  h.paperless.addDocument({ id: 42, content: text });
  const row = await put();
  expect((await get(row)).json().existing).toMatchObject({ id: 42, text });
  expect((await decide(row)).statusCode).toBe(409);
  expect(h.paperless.uploads).toHaveLength(0);
});
it('explains incomplete coverage after an archive change', async () => {
  const row = await put();
  h.paperless.addDocument({ id: 42, content: '' });
  expect((await decide(row)).json().error).toBe('incomplete_archive');
  expect(h.paperless.uploads).toHaveLength(0);
});
