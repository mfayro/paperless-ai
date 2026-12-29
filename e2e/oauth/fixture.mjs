// Disposable test only. The development interactions simulate a login and consent.
import Provider from 'oidc-provider';
import { buildApp } from '../../src/server/http/app.ts';
import { mcpOAuth } from '../../src/server/mcp/oauth.ts';
import https from 'node:https';
import fs from 'node:fs';
import { randomBytes, createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';

export async function connect(h, grant, loopback) {
  assert(loopback === [127, 0, 0, 1].join('.'));
  assert(process.env.DISPOSABLE_NGX_PORT && !process.env.PAPERLESS_AI_MCP_OAUTH);
  assert(process.env.NODE_EXTRA_CA_CERTS && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0');
  const issuer = 'https://' + loopback + ':18472',
    resource = 'https://' + loopback + ':18473/mcp',
    client_id = 'test-app',
    redirect_uri = 'https://client.example/callback',
    subject = 'subject1';
  const rand = () => randomBytes(32).toString('base64url');
  const jwk = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
  const provider = new Provider(issuer, {
    clients: [
      {
        client_id,
        redirect_uris: [redirect_uri],
        response_types: ['code'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'none',
      },
    ],
    jwks: { keys: [{ ...jwk, kid: 'test', use: 'sig', alg: 'RS256' }] },
    cookies: { keys: [rand()] },
    pkce: { required: () => true },
    rotateRefreshToken: true,
    features: {
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        useGrantedResource: () => true,
        getResourceServerInfo: (_, uri) => {
          assert(uri === resource);
          return {
            scope: 'mcp read write metadata mcpFiles mcpManage upload mcpNotes',
            audience: resource,
            accessTokenTTL: 300,
            accessTokenFormat: 'jwt',
            jwt: { sign: { alg: 'RS256' } },
          };
        },
      },
    },
  });

  const tls = { key: fs.readFileSync(process.env.DISPOSABLE_TLS_KEY), cert: fs.readFileSync(process.env.NODE_EXTRA_CA_CERTS) };
  const server = https.createServer(tls, provider.callback()).listen(18472, loopback);
  let endpoint, app;
  async function cleanup() {
    delete process.env.PAPERLESS_AI_MCP_OAUTH;
    endpoint?.close();
    server.close();
    await app?.close();
  }
  try {
    await once(server, 'listening');

    const cookies = new Map();
    async function request(url, form) {
      const u = new URL(url, issuer);
      assert(u.origin === issuer);
      const r = await fetch(u, {
        redirect: 'manual',
        headers: { cookie: [...cookies].map(([k, v]) => k + '=' + v).join('; ') },
        ...(form ? { method: 'POST', body: new URLSearchParams(form) } : {}),
      });
      for (const cookie of r.headers.getSetCookie()) {
        const [k, ...parts] = cookie.split(';')[0].split('=');
        const v = parts.join('=');
        cookies.set(k, v);
      }
      return r;
    }

    const userId = h.ctx.repos.users.byUsername('admin').id;

    const cfg = {
      issuer,
      jwks: issuer + '/jwks',
      resource,
      subject,
      clientId: client_id,
      userId,
      keyId: grant.id,
      keyPrefix: h.ctx.repos.apiKeys.get(grant.id).prefix,
    };

    process.env.PAPERLESS_AI_MCP_OAUTH = JSON.stringify(cfg);
    app = await buildApp(h);
    delete process.env.PAPERLESS_AI_MCP_OAUTH;
    await app.ready();
    endpoint = https.createServer(tls, (req, res) => app.server.emit('request', req, res)).listen(18473, loopback);
    await once(endpoint, 'listening');
    const discovery = await fetch(resource, { redirect: 'error', method: 'POST' });
    assert(discovery.status === 401 && discovery.headers.get('www-authenticate').includes('oauth-protected-resource'));
    const meta = await (await fetch(new URL('/.well-known/oauth-protected-resource/mcp', resource))).json();
    assert(meta.authorization_servers[0] === issuer && meta.resource === resource);
    const info = await (await request('/.well-known/openid-configuration')).json();
    assert(info.issuer === issuer && info.jwks_uri === cfg.jwks);
    async function invoke(token, payload) {
      const res = await fetch(resource, {
        redirect: 'error',
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify(payload),
      });
      const obj = await res.json();
      return { statusCode: res.status, json: () => obj };
    }
    async function authorize(scopes) {
      const state = rand();
      const code_verifier = rand(),
        code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
      let next =
        '/auth?' +
        new URLSearchParams({
          response_type: 'code',
          client_id,
          redirect_uri,
          resource,
          scope: 'openid offline_access ' + scopes,
          prompt: 'consent',
          code_challenge,
          code_challenge_method: 'S256',
          state,
        });
      for (let i = 0; i < 12 && !next.startsWith(redirect_uri); i++) {
        const r = await request(next);
        if (r.status === 200) {
          const body = await r.text();
          const action = body.match(/<form[^>]+action="([^"]+)"/)?.[1];
          const prompt = body.match(/name="prompt" value="(login|consent)"/)?.[1];
          assert(action && prompt, 'unexpected interaction');
          const sent = await request(action, prompt === 'login' ? { prompt, login: subject, password: rand() } : { prompt });
          next = sent.headers.get('location');
        } else next = r.headers.get('location');
        assert(next, 'no redirect ' + r.status);
      }
      assert(new URL(next).searchParams.get('state') === state && new URL(next).origin + new URL(next).pathname === redirect_uri);
      const code = new URL(next).searchParams.get('code');
      assert(code, 'no code');
      const tokens = await (
        await request('/token', { grant_type: 'authorization_code', code, code_verifier, client_id, redirect_uri, resource })
      ).json();
      assert(tokens.access_token && tokens.refresh_token, 'missing tokens ' + tokens.error);

      return tokens;
    }
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const read = await authorize('mcp read');
    const tools = (await invoke(read.access_token, list)).json().result.tools;
    assert(!tools.some((x) => x.name === 'upload_document' || x.name === 'update_document'));
    const denied = await invoke(read.access_token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'create_metadata', arguments: { kind: 'tags', name: 'Denied' } },
    });
    assert(denied.json().error || denied.json().result.isError);
    assert(!(await h.ctx.paperless().listAll('/tags/')).some((tag) => tag.name === 'Denied'));
    console.log('PASS HTTPS discovery, PKCE, read-only denial');
    const tokens = await authorize('mcp read write metadata mcpFiles mcpManage upload mcpNotes');
    const oauth = mcpOAuth(JSON.stringify(cfg));
    const refresh = async (refresh_token) =>
      (await request('/token', { client_id, grant_type: 'refresh_token', refresh_token, resource })).json();
    const renewed = await refresh(tokens.refresh_token);
    assert(
      renewed.refresh_token &&
        tokens.refresh_token !== renewed.refresh_token &&
        (await oauth.resolve(h.ctx, renewed.access_token)),
      'refresh failed',
    );

    const names = (await invoke(renewed.access_token, list)).json().result.tools.map((x) => x.name);
    assert(names.includes('upload_document') && !names.includes('delete_document_note'));
    console.log('PASS rotated writer access');
    return {
      invoke: (payload) => invoke(renewed.access_token, payload),
      close: async () => {
        try {
          assert(
            (await request('/token/revocation', { client_id, token: renewed.refresh_token, token_type_hint: 'refresh_token' }))
              .ok,
            'revoke endpoint',
          );
          assert((await refresh(renewed.refresh_token)).error === 'invalid_grant', 'refresh after revoke');
          assert(await oauth.resolve(h.ctx, renewed.access_token), 'signed token');
          h.ctx.repos.apiKeys.revoke(grant.id);
          assert(!(await oauth.resolve(h.ctx, renewed.access_token)), 'local revoke');
          console.log('PASS rotation, revocation of refresh, residual access and immediate local revoke');

          assert((await invoke(renewed.access_token, list)).statusCode === 401);
        } finally {
          await cleanup();
        }
      },
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
