import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, it, vi } from 'vitest';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createHarness } from '../helpers/appHarness.js';
import { buildApp } from '../../src/server/http/app.js';
import { mcpOAuth } from '../../src/server/mcp/oauth.js';

it('rejects invalid OAuth configuration without printing it', () => {
  expect(() => mcpOAuth('{"issuer":"http://bad.invalid"}')).toThrow(/^Invalid PAPERLESS_AI_MCP_OAUTH configuration$/);
});
it('binds MCP bearer access to a single subject, client, audience and live grant', async () => {
  const h = await createHarness();
  try {
    await h.login();
    const userId = h.ctx.repos.users.byUsername('admin')!.id;
    const grant = h.ctx.repos.apiKeys.create(userId, { name: 'synthetic', scopes: ['mcp', 'read', 'write', 'mcpNotes'] });
    const cfg = {
      issuer: 'https://issuer.example/',
      jwks: 'https://issuer.example/keys',
      resource: 'https://archive.example/mcp',
      clientId: 'client',
      subject: 'subject',
      userId,
      keyId: grant.id,
      keyPrefix: h.ctx.repos.apiKeys.get(grant.id)!.prefix,
    };
    vi.stubEnv('PAPERLESS_AI_MCP_OAUTH', JSON.stringify(cfg));
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = await exportJWK(publicKey);
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      String(input) === cfg.jwks ? Response.json({ keys: [{ ...jwk, kid: 'test' }] }) : original(input, init),
    );
    const app = await buildApp(h);
    try {
      const now = Math.floor(Date.now() / 1000);
      const sign = (overrides: Record<string, unknown> = {}, typ = 'at+jwt') =>
        new SignJWT({
          iss: cfg.issuer,
          sub: cfg.subject,
          client_id: cfg.clientId,
          aud: cfg.resource,
          scope: 'mcp read mcpNotes delete',
          exp: now + 300,
          iat: now,
          jti: 'id',
          ...overrides,
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'test', typ })
          .sign(privateKey);
      const list = (token?: string) =>
        app.inject({
          method: 'POST',
          url: '/mcp',
          headers: token ? { authorization: 'Bearer ' + token } : {},
          payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        });
      expect((await list()).headers['www-authenticate']).toContain(
        'https://archive.example/.well-known/oauth-protected-resource/mcp',
      );
      for (const suffix of ['', '/mcp'])
        expect((await app.inject('/.well-known/oauth-protected-resource' + suffix)).json()).toMatchObject({
          resource: cfg.resource,
          authorization_servers: [cfg.issuer],
        });
      h.paperless.addDocument({ id: 42, content: 'Testinhalt' });
      const valid = await sign();
      const res = await list(valid);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().result.tools).toContainEqual(expect.objectContaining({
        name: 'list_document_notes', _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mcp', 'read', 'mcpNotes'] }] },
      }));
      const names = res.json().result.tools.map((x: { name: string }) => x.name);
      expect(names).toContain('list_document_notes');
      expect(names).not.toContain('delete_document_note');
      expect(names).not.toContain('add_document_note');
      expect((await app.inject({ url: '/api/documents', headers: { authorization: 'Bearer ' + valid } })).statusCode).toBe(401);
      for (const change of [
        { aud: 'other' },
        { iss: 'other' },
        { client_id: 'other' },
        { sub: 'other' },
        { exp: now - 1 },
        { exp: now + 1800 },
        { scope: 'mcp' },
      ]) {
        expect((await list(await sign(change))).statusCode).toBe(401);
      }
      expect((await list(await sign({}, 'JWT'))).statusCode).toBe(401);
      const wrongKey = await generateKeyPair('RS256');
      const unrelated = await new SignJWT({
        iss: cfg.issuer,
        sub: cfg.subject,
        client_id: cfg.clientId,
        aud: cfg.resource,
        scope: 'mcp read',
        exp: now + 300,
        iat: now,
        jti: 'other',
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test', typ: 'at+jwt' })
        .sign(wrongKey.privateKey);
      expect((await list(unrelated)).statusCode).toBe(401);
      const refreshed = await sign({ jti: 'refreshed', scope: 'mcp read write mcpNotes' });
      const updated = (await list(refreshed)).json().result.tools.map((x: { name: string }) => x.name);
      expect(updated).toContain('add_document_note');
      expect(updated).not.toContain('delete_document_note');
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const client = new Client({ name: 'synthetic-oauth-client', version: '1' });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(address + '/mcp'), {
          requestInit: { headers: { Authorization: 'Bearer ' + valid } },
        }));
        const read = await client.callTool({ name: 'get_document_content', arguments: { id: 42, max_length: 4 } });
        expect(read.structuredContent).toMatchObject({ content: 'Test', next_offset: 4 });
        await expect(client.callTool({ name: 'add_document_note', arguments: { document_id: 42, note: 'blocked' } })).rejects.toThrow(/Unknown tool/);
        expect(h.paperless.calls('POST', '/api/documents/42/notes/')).toHaveLength(0);
      } finally {
        await client.close();
      }
      expect((await list(grant.key)).statusCode).toBe(200);
      h.ctx.repos.apiKeys.revoke(grant.id);
      expect((await list(valid)).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await h.close();
  }
});
