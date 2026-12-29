import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHarness } from '../helpers/appHarness.js';
import { buildApp } from '../../src/server/http/app.js';
import { oauthStore } from '../../src/server/mcp/oauthStore.js';

it('keeps embedded OAuth disabled by default and rejects conflicting settings', async () => {
  const h = await createHarness();
  try {
    expect((await h.app.inject('/.well-known/oauth-authorization-server')).statusCode).toBe(404);
    vi.stubEnv('PAPERLESS_AI_MCP_EMBEDDED', '{"origin":"http://example.invalid"}');
    await expect(buildApp(h)).rejects.toThrow('Invalid or conflicting MCP OAuth configuration');
    vi.stubEnv(
      'PAPERLESS_AI_MCP_EMBEDDED',
      JSON.stringify({
        origin: 'https://example.invalid',
        redirectUri: 'https://client.invalid/callback',
        clientId: 'client',
        userId: 1,
        keyId: 2,
        keyPrefix: 'abcd1234',
      }),
    );
    const base = process.env.PAPERLESS_AI_MCP_EMBEDDED!;
    for (const accessTokenSeconds of [0, 299, 900.5, 901, '900', null]) {
      vi.stubEnv('PAPERLESS_AI_MCP_EMBEDDED', JSON.stringify({ ...JSON.parse(base), accessTokenSeconds }));
      await expect(buildApp(h)).rejects.toThrow('Invalid or conflicting MCP OAuth configuration');
    }
    vi.stubEnv('PAPERLESS_AI_MCP_EMBEDDED', base);
    vi.stubEnv('PAPERLESS_AI_MCP_OAUTH', '{}');
    await expect(buildApp(h)).rejects.toThrow('Invalid or conflicting MCP OAuth configuration');
  } finally {
    vi.unstubAllEnvs();
    await h.close();
  }
});

it('isolates OAuth records by policy, consumes codes once and revokes whole grants', async () => {
  const h = await createHarness();
  const token = 'synthetic-oauth-credential';
  let store = oauthStore(h.ctx, 'client-a', true);
  try {
    const code = store.adapter('AuthorizationCode');
    await code.upsert(token, { grantId: 'sample' }, 120);
    await code.consume(token);
    await expect(code.consume(token)).rejects.toThrow();
    expect((await code.find(token))?.consumed).toBeTruthy();
    await store.adapter('RefreshToken').upsert(token, { grantId: 'sample', jti: token }, 120);
    expect(readFileSync(join(h.ctx.dataDir, 'mcp-oauth.db')).includes(token)).toBe(false);
    store.close();
    store = oauthStore(h.ctx, 'client-b', true);
    expect(await store.adapter('RefreshToken').find(token)).toBeUndefined();
    store.close();
    store = oauthStore(h.ctx, 'client-a', true);
    expect((await store.adapter('RefreshToken').find(token))?.jti).toBe(token);
    await store.adapter('RefreshToken').revokeByGrantId('sample');
    expect(await store.adapter('RefreshToken').find(token)).toBeUndefined();
    expect(await store.adapter('AuthorizationCode').find(token)).toBeUndefined();
  } finally {
    store.close();
    await h.close();
  }
});
