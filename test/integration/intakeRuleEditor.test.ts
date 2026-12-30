import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, type Harness } from '../helpers/appHarness.js';
import { readMemory, selectRules } from '../../src/server/intake/rules.js';
import type { IntakeBoard } from '../../src/shared/intakeRules.js';

describe('Companion rule editor', () => {
  let h: Harness;
  let cookie: string;
  let path: string;
  let config: string;
  const url = '/api/intake-rules';
  const get = async () => (await h.inject({ method: 'GET', url, headers: { cookie } })).json() as IntakeBoard;
  const post = (revision: string, change: object) =>
    h.inject({ method: 'POST', url, headers: { cookie }, payload: { revision, change } });
  const item = {
    id: 'supplies',
    account: 'mail',
    sender: 'shop@example.invalid',
    scanContains: ['Example Shop'],
    action: { type: 'assign', fields: { tags: [8] } },
  };
  const change = { op: 'approve', create: true, item };
  const settings = {
    ruleEditor: true,
    accounts: [{ id: 'mail', host: 'mail.invalid', username: 'secret-user', credentialFile: '/secret' }],
  };
  beforeEach(async () => {
    h = await createHarness({ archive: 'paperless' });
    cookie = await h.login();
    h.paperless.addTag('Stationery', 8);
    path = join(h.dataDir, 'rules.json');
    config = join(h.dataDir, 'intake.json');
    await writeFile(path, JSON.stringify({ version: 1, rules: [] }), { mode: 0o600 });
    await writeFile(config, JSON.stringify({ ...settings, root: h.dataDir, rulesFile: path }));
    vi.stubEnv('PAPERLESS_AI_INTAKE_CONFIG', config);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await h.close();
  });

  it('proposes only added metadata from edits and requires explicit approval before use', async () => {
    h.paperless.addTag('Old', 3);
    h.paperless.addDocument({ id: 21, tags: [3], content: 'Private OCR content' });
    const updated = await h.inject({
      method: 'PATCH',
      url: '/api/documents/21',
      headers: { cookie },
      payload: { tags: ['Old', 'Stationery'] },
    });
    expect(updated.statusCode).toBe(200);
    const first = await get();
    expect(first.ideas).toMatchObject([{ document: 21, fields: { tags: [8] } }]);
    expect(JSON.stringify(first)).not.toMatch(/secret-user|Private OCR|\/secret/);
    const draft = await post(first.revision, { ...change, op: 'draft', idea: first.ideas[0].id });
    expect(draft.statusCode, draft.body).toBe(200);
    expect((await get()).ideas).toHaveLength(0);
    const matches = async () =>
      selectRules(await readMemory(path), { account: 'mail', sender: item.sender, uidValidity: '1', uid: 3 }, 'Example Shop');
    expect(await matches()).toHaveLength(0);
    expect((await post(first.revision, change)).statusCode).toBe(409);
    expect((await post(draft.json().revision, { ...change, create: false })).statusCode).toBe(200);
    expect(await matches()).toHaveLength(1);
    expect((await post((await get()).revision, { op: 'revoke', id: item.id })).statusCode).toBe(200);
    expect(await matches()).toHaveLength(0);
    expect(h.paperless.uploads).toHaveLength(0);
  });

  it('requires an admin session and CSRF header', async () => {
    const { revision } = await get();
    const user = h.ctx.repos.users.byUsername('admin')!;
    const key = h.ctx.repos.apiKeys.create(user.id, { name: 'test', scopes: ['admin', 'read'] });
    expect((await h.inject({ method: 'GET', url, headers: { 'x-api-key': key.key } })).statusCode).toBe(403);
    const created = await h.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie },
      payload: { username: 'member', password: 'testing-member-42' },
    });
    expect(created.statusCode).toBe(200);
    const member = await h.login('member', 'testing-member-42');
    expect((await h.inject({ method: 'GET', url, headers: { cookie: member } })).statusCode).toBe(403);
    expect((await h.inject({ method: 'POST', url, headers: { cookie: member }, payload: { revision, change } })).statusCode).toBe(
      403,
    );
    expect((await h.app.inject({ method: 'POST', url, headers: { cookie }, payload: { revision, change } })).statusCode).toBe(
      403,
    );
    expect((await readMemory(path)).rules).toHaveLength(0);
  });

  it('rejects invalid mappings, unexpected fields and concurrent updates', async () => {
    const { revision } = await get();
    for (const invalid of [{ account: 'unknown' }, { approved: true }, { action: { type: 'assign', fields: { tags: [99] } } }]) {
      expect((await post(revision, { ...change, item: { ...item, ...invalid } })).statusCode).toBe(400);
    }
    const pair = await Promise.all([post(revision, change), post(revision, change)]);
    expect(pair.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await readMemory(path)).rules).toHaveLength(1);
  });

  it('leaves disabled and built-in installations unchanged and protects malformed files', async () => {
    const { revision } = await get();
    await writeFile(config, JSON.stringify({ ...settings, root: h.dataDir, rulesFile: path, ruleEditor: false }));
    expect((await get()).enabled).toBe(false);
    expect((await post(revision, change)).statusCode).toBe(409);
    await writeFile(config, JSON.stringify({ ...settings, root: h.dataDir, rulesFile: path }));
    await writeFile(path, '{broken');
    expect((await post(revision, change)).statusCode).toBe(503);
    expect(await readFile(path, 'utf8')).toBe('{broken');
    h.ctx.config.update({ archive: { mode: 'builtin' } });
    expect((await get()).enabled).toBe(false);
  });
});
