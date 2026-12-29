import { newTotpSecret, timeStep, totpCode } from '../../src/server/totp.ts';
import assert from 'node:assert/strict';
import { randomBytes, createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { buildApp } from '../../src/server/http/app.ts';
import { TEST_USER, TEST_PASSWORD } from '../../test/helpers/appHarness.ts';

export async function connect(h, grant, host, renewalOnly = false) {
  assert(!process.env.PAPERLESS_AI_MCP_EMBEDDED && !process.env.PAPERLESS_AI_MCP_OAUTH);
  const tls = { key: fs.readFileSync(process.env.DISPOSABLE_TLS_KEY), cert: fs.readFileSync(process.env.NODE_EXTRA_CA_CERTS) };
  const origin = 'https://' + host + ':18474',
    resource = origin + '/mcp',
    redirectUri = 'https://' + host + ':18475/test-callback',
    clientId = 'local-test';
  const userId = h.ctx.repos.users.byUsername(TEST_USER).id;
  const secret = newTotpSecret();
  h.ctx.repos.users.setPendingTotp(userId, secret);
  h.ctx.repos.users.enableTotp(userId, timeStep() - 2, []);
  const config = {
    ...(renewalOnly !== true && process.env.DISPOSABLE_LONG_TOKEN === '1' ? { accessTokenSeconds: 900 } : {}),
    persist: true,
    allowDelete: process.env.DISPOSABLE_DELETE === '1',
    origin,
    redirectUri,
    clientId,
    userId,
    keyId: grant.id,
    keyPrefix: h.ctx.repos.apiKeys.get(grant.id).prefix,
  };
  let app, server, browser, receiver;
  const close = async () => {
    delete process.env.PAPERLESS_AI_MCP_EMBEDDED;
    await browser?.close();
    receiver?.close();
    server?.close();
    await app?.close();
  };
  try {
    process.env.PAPERLESS_AI_MCP_EMBEDDED = JSON.stringify(config);
    app = await buildApp(h, { staticDir: path.resolve('dist/public') });
    delete process.env.PAPERLESS_AI_MCP_EMBEDDED;
    await app.ready();
    server = https.createServer(tls, (req, res) => app.server.emit('request', req, res)).listen(18474, host);
    await once(server, 'listening');
    receiver = https.createServer(tls, (_req, res) => res.end('callback')).listen(18475, host);
    await once(receiver, 'listening');
    const meta = await (await fetch(origin + '/.well-known/oauth-authorization-server')).json();
    assert(
      meta.issuer === origin &&
        meta.authorization_endpoint === origin + '/oauth/authorize' &&
        meta.code_challenge_methods_supported.includes('S256'),
    );
    const protectedMeta = await (await fetch(origin + '/.well-known/oauth-protected-resource/mcp')).json();
    assert(protectedMeta.resource === resource && protectedMeta.authorization_servers[0] === origin);
    const pin = createHash('sha256')
      .update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('base64');
    browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + pin] });
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(7000);
    page.on('response', (response) => {
      if (response.status() === 200 && new URL(response.url()).pathname.startsWith('/oauth/interaction/'))
        assert(response.headers()['content-security-policy']?.endsWith("form-action 'self' " + redirectUri));
    });
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin + url.pathname === redirectUri) return route.continue();
      if (url.origin !== origin) return route.abort();
      return route.continue();
    });
    const random = () => randomBytes(32).toString('base64url');
    const post = async (url, args) => {
      assert(new URL(url).origin === origin);
      return fetch(url, { method: 'POST', redirect: 'error', body: new URLSearchParams({ client_id: clientId, ...args }) });
    };
    async function authorize(scope, deny = false, badVerifier = false, offline = true) {
      const state = random(),
        code_verifier = random();
      const query = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        resource,
        scope: offline ? 'offline_access ' + scope : scope,
        ...(renewalOnly ? {} : { prompt: 'consent' }),
        state,
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
      });
      const auth = meta.authorization_endpoint + '?' + query;
      if (deny) {
        for (const [name, value] of [
          ['resource', origin + '/wrong'],
          ['redirect_uri', origin + '/other'],
          ['scope', config.allowDelete ? 'mcp read admin' : 'mcp read delete'],
          ['client_id', 'other'],
          ['code_challenge_method', 'plain'],
        ]) {
          const bad = new URL(auth);
          bad.searchParams.set(name, value);
          assert((await fetch(bad, { redirect: 'manual' })).status === 400);
        }
      }
      await page.goto(auth);
      if (deny) {
        await page.locator('[autocomplete=username]').fill(TEST_USER);
        await page.locator('[autocomplete=current-password]').fill(TEST_PASSWORD);
        await page.locator('[autocomplete=current-password]').press('Enter');
        const factor = page.locator('[autocomplete=one-time-code]');
        await factor.waitFor();
        await factor.fill(totpCode(secret, timeStep()));
        await factor.press('Enter');
      }
      const button = page.getByRole('button', { name: deny ? 'Ablehnen' : 'Zulassen' });
      await button.waitFor();
      const consent = await page.locator('body').innerText();
      assert(consent.includes(clientId));
      assert.equal(consent.includes('Zugriff ohne erneute Anmeldung verlängern'), offline);
      if (deny) {
        const cookie = (await page.context().cookies(page.url())).map((c) => c.name + '=' + c.value).join('; ');
        const rejected = await fetch(page.url(), {
          method: 'POST',
          headers: { cookie, Origin: 'https://other.invalid' },
          body: new URLSearchParams({ choice: 'allow' }),
          redirect: 'manual',
        });
        assert(rejected.status === 403);
      }
      await button.click();
      await page.waitForURL(redirectUri + '**');
      const response = new URL(page.url()).searchParams;
      assert(response.get('state') === state && response.get('iss') === origin);
      if (deny) {
        assert(response.get('error') === 'access_denied' && !response.has('code'));
        return;
      }
      const code = response.get('code');
      assert(code);
      const exchange = { grant_type: 'authorization_code', code, code_verifier, redirect_uri: redirectUri, resource };
      if (badVerifier) {
        const invalid = await (await post(meta.token_endpoint, { ...exchange, code_verifier: random() })).json();
        assert(invalid.error === 'invalid_grant' && !invalid.access_token);
        return;
      }
      const tokens = await (await post(meta.token_endpoint, exchange)).json();
      assert(tokens.access_token && Boolean(tokens.refresh_token) === offline, 'Token exchange failed');
      return tokens;
    }
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    async function invoke(token, payload, modernCall = false) {
      const version = '2026-07-28';
      const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
      if (modernCall) {
        headers['mcp-protocol-version'] = version;
        headers['mcp-method'] = payload.method;
        headers['mcp-name'] = payload.params.name;
        payload = { ...payload, params: { ...payload.params, _meta: {
          'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
        } } };
      }
      const r = await fetch(resource, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(payload),
      });
      if (modernCall && r.ok) assert.equal(r.headers.get('x-paperless-mcp-outcome'), 'ok');
      const obj = await r.json();
      return { statusCode: r.status, json: () => obj };
    }
    await authorize('mcp read', true);
    console.log('PASS browser sign-in with TOTP, origin protection and denial');
    await authorize('mcp read', false, true);
    if (renewalOnly === 'burst') {
      try {
        // Simulate a client that refreshes five minutes before expiry. This is a model, not a client trace.
        let pair = await authorize('mcp read mcpFiles');
        let rotations = 0;
        const lifetime = pair.expires_in;
        assert.equal(lifetime, config.accessTokenSeconds ?? 300);
        let deadline = Date.now() + lifetime * 1000;
        for (let id = 1; id <= 44; id++) {
          if (deadline - Date.now() <= 300_000) {
            const next = await (await post(meta.token_endpoint, {
              grant_type: 'refresh_token', refresh_token: pair.refresh_token, resource,
            })).json();
            assert(next.access_token && next.refresh_token && next.refresh_token !== pair.refresh_token);
            assert.equal(next.expires_in, lifetime);
            pair = next;
            deadline = Date.now() + pair.expires_in * 1000;
            rotations++;
          }
          const image = id % 2 === 0;
          const response = await invoke(pair.access_token, {
            jsonrpc: '2.0', id, method: 'tools/call',
            params: { name: image ? 'get_document_thumbnail' : 'get_document', arguments: { id: 42 } },
          }, true);
          const rpc = response.json();
          assert.equal(response.statusCode, 200);
          assert.equal(rpc.id, id);
          assert(!rpc.error && !rpc.result.isError && rpc.result.resultType === 'complete');
          assert.equal(rpc.result.content[0].type, image ? 'image' : 'text');
        }
        console.log('Burst: access lifetime %d s, 44 calls, %d rotations', lifetime, rotations);
        assert.equal(rotations, lifetime <= 300 ? 44 : 0);
        assert((await post(meta.revocation_endpoint, { token: pair.refresh_token, token_type_hint: 'refresh_token' })).ok);
        assert.equal((await invoke(pair.access_token, list)).statusCode, 401);
        return;
      } finally {
        await close();
      }
    }
    if (renewalOnly) {
      try {
        assert(protectedMeta.scopes_supported.includes('offline_access'));
        const online = await authorize('mcp read', false, false, false);
        assert((await invoke(online.access_token, list)).statusCode === 200);
        const initial = await authorize('mcp read');
        assert(initial.expires_in > 0 && initial.expires_in <= 300);
        const before = (await invoke(initial.access_token, list)).json().result.tools.map((tool) => tool.name);
        assert(before.includes('search_documents') && !before.includes('upload_document'));
        console.log('PASS explicit offline consent, online-only control and initial tool list');
        await new Promise((resolve) => setTimeout(resolve, (initial.expires_in + 2) * 1000));
        const expired = await invoke(initial.access_token, list);
        assert.equal(expired.statusCode, 401);
        const rotate = async (refresh_token) =>
          (await post(meta.token_endpoint, { grant_type: 'refresh_token', refresh_token, resource })).json();
        const next = await rotate(initial.refresh_token);
        assert(next.access_token && next.refresh_token && next.refresh_token !== initial.refresh_token);
        const retry = await invoke(next.access_token, list);
        assert.equal(retry.statusCode, 200);
        assert.deepEqual(
          retry.json().result.tools.map((tool) => tool.name),
          before,
        );
        assert.equal((await rotate(initial.refresh_token)).error, 'invalid_grant');
        console.log('PASS real expiry, 401, automatic refresh, same permissions, replay denied');
      } finally {
        await close();
      }
      return;
    }
    const read = await authorize('mcp read');
    const tools = (await invoke(read.access_token, list)).json().result.tools;
    const version = '2026-07-28';
    const modern = await fetch(resource, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + read.access_token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version,
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({
        ...list,
        params: {
          _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} },
        },
      }),
    });
    assert.equal(modern.status, 200);
    const { result } = await modern.json();
    assert.equal(result.resultType, 'complete');
    assert.deepEqual(result.tools, tools);
    console.log('PASS identical OAuth tool visibility on modern and legacy HTTP');
    assert(!tools.some((x) => x.name === 'upload_document'));
    const denied = await invoke(read.access_token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'create_metadata', arguments: { kind: 'tags', name: 'Denied' } },
    });
    assert(denied.json().error || denied.json().result.isError);
    const tokens = await authorize(
      'mcp read write metadata mcpFiles mcpManage upload mcpNotes' + (config.allowDelete ? ' delete' : ''),
    );
    const refresh = async (refresh_token) =>
      (await post(meta.token_endpoint, { grant_type: 'refresh_token', refresh_token, resource })).json();
    await app.close();
    process.env.PAPERLESS_AI_MCP_EMBEDDED = JSON.stringify(config);
    app = await buildApp(h);
    delete process.env.PAPERLESS_AI_MCP_EMBEDDED;
    await app.ready();
    const renewed = await refresh(tokens.refresh_token);
    assert(renewed.refresh_token && renewed.refresh_token !== tokens.refresh_token && renewed.access_token);
    const names = (await invoke(renewed.access_token, list)).json().result.tools.map((x) => x.name);
    assert(names.includes('upload_document'));
    for (const name of ['delete_document_note', 'delete_document', 'delete_metadata'])
      assert.equal(names.includes(name), config.allowDelete);
    assert(!tools.some((x) => x.name.startsWith('delete_')));
    console.log('PASS embedded OAuth with PKCE, read-only denial and rotated writer');
    return {
      invoke: (payload) => invoke(renewed.access_token, payload, true),
      close: async () => {
        try {
          assert((await post(meta.revocation_endpoint, { token: renewed.refresh_token, token_type_hint: 'refresh_token' })).ok);
          assert((await refresh(renewed.refresh_token)).error === 'invalid_grant');
          assert((await invoke(renewed.access_token, list)).statusCode === 401);
          h.ctx.repos.apiKeys.revoke(grant.id);
          assert((await invoke(read.access_token, list)).statusCode === 401);
          console.log('PASS provider and local revocation');
        } finally {
          await close();
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
