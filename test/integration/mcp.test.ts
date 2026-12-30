/**
 * The MCP server (/mcp) with the official MCP client over HTTP, the stdio bridge, and the finer API
 * key permissions (delete, metadata, mcp, rate limit) in the whole API.
 */
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHarness, type Harness } from '../helpers/appHarness.js';
import { makePdf } from '../helpers/pdf.js';
import { LocalBackend } from '../../src/server/archive/backend.js';
import { SYSTEM_SCOPE, type ApiScope } from '../../src/server/access/scope.js';
import { handleMessage } from '../../src/server/mcp/protocol.js';
import { bridgeOptions, runBridge } from '../../src/server/mcp/bridge.mjs';

let h: Harness;
let cookie: string;

beforeEach(async () => {
  h = await createHarness({ archive: 'builtin' });
  cookie = await h.login();
});
afterEach(() => h.close());

const local = () => h.ctx.archive() as LocalBackend;

async function addDocument(title: string, text: string, hints: { tags?: string[]; correspondent?: string; created?: string } = {}) {
  const lines = [text, 'Sehr geehrte Damen und Herren, anbei erhalten Sie die Unterlagen zu Ihrem Vorgang.', 'Mit freundlichen Grüßen, Ihre Verwaltung'];
  const res = await local().ingest(SYSTEM_SCOPE, { data: makePdf([lines]), filename: `${title}.pdf` }, 'upload', { title, skipAnalysis: true, ...hints });
  expect(res.status).toBe('stored');
  return res.documentId!;
}

async function newKey(scopes: ApiScope[], extra: Record<string, unknown> = {}): Promise<string> {
  const res = await h.inject({ method: 'POST', url: '/api/me/api-keys', headers: { cookie }, payload: { name: `Agent ${scopes.join('+')}`, scopes, ...extra } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().key as string;
}

async function listen(): Promise<string> {
  await h.app.listen({ port: 0, host: '127.0.0.1' });
  return `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;
}

async function connect(base: string, key: string): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { type: string; text: string }[] };
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as ToolResult;

const rpc = (key: string, body: unknown, headers: Record<string, string> = {}) =>
  h.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, payload: JSON.stringify(body) });

describe('MCP server', () => {
  it('speaks MCP with the official client and offers the tools the key may use', async () => {
    const base = await listen();
    const reader = await connect(base, await newKey(['mcp', 'read']));
    expect(reader.getServerVersion()).toMatchObject({ name: 'paperless-ai', title: 'Paperless-AI' });
    expect(reader.getInstructions()).toContain('search_documents');
    const readTools = (await reader.listTools()).tools.map((t) => t.name).sort();
    expect(readTools).toEqual(['get_document', 'list_labels', 'list_libraries', 'search_documents']);
    const search = (await reader.listTools()).tools.find((t) => t.name === 'search_documents')!;
    expect(search.annotations).toMatchObject({ readOnlyHint: true });
    expect(search.inputSchema).toMatchObject({ type: 'object', properties: { query: { type: 'string' } } });
    expect(search.inputSchema.properties).not.toHaveProperty('any_tags');
    expect((await call(reader, 'search_documents', { exclude_tags: ['Done'] })).isError).toBe(true);
    // A tool beyond the key's permissions does not exist for it.
    await expect(reader.callTool({ name: 'delete_document', arguments: { id: 1 } })).rejects.toThrow(/Unknown tool/);
    await reader.close();

    const all = await connect(base, await newKey(['mcp', 'read', 'write', 'delete', 'metadata', 'upload', 'chat']));
    expect((await all.listTools()).tools.map((t) => t.name).sort()).toEqual(
      ['ask_documents', 'delete_document', 'find_similar_passages', 'get_document', 'list_labels', 'list_libraries', 'search_documents', 'update_document', 'upload_document'].sort(),
    );
    await all.ping();
    await all.close();
  });

  it('searches, reads and lists labels', async () => {
    const strom = await addDocument('Stromrechnung März', 'Stadtwerke Strom Abrechnung über 89,50 Euro für März', { tags: ['Rechnung', 'Strom'], correspondent: 'Stadtwerke', created: '2024-03-31' });
    await addDocument('Mietvertrag', 'Mietvertrag für die Wohnung in der Hauptstraße', { tags: ['Vertrag'], created: '2021-03-01' });
    const c = await connect(await listen(), await newKey(['mcp', 'read']));

    const found = (await call(c, 'search_documents', { query: 'strom', tags: ['Rechnung'] })).structuredContent!;
    expect(found.total).toBe(1);
    expect((found.documents as Record<string, unknown>[])[0]).toMatchObject({ id: strom, title: 'Stromrechnung März', created: '2024-03-31', correspondent: 'Stadtwerke', tags: expect.arrayContaining(['Rechnung', 'Strom']), url: expect.stringContaining(String(strom)) });
    const byDate = (await call(c, 'search_documents', { created_from: '2021-01-01', created_to: '2021-12-31' })).structuredContent!;
    expect((byDate.documents as { title: string }[]).map((d) => d.title)).toEqual(['Mietvertrag']);
    const syntax = (await call(c, 'search_documents', { query: 'correspondent:stadtwerke' })).structuredContent!;
    expect(syntax.total).toBe(1);
    expect(syntax.understood_as).toEqual([expect.stringContaining('Stadtwerke')]);

    const doc = (await call(c, 'get_document', { id: strom, max_chars: 100 })).structuredContent!;
    expect(doc).toMatchObject({ id: strom, title: 'Stromrechnung März', text: expect.stringContaining('Stadtwerke'), next_text_offset: 100 });
    expect((doc.text as string).length).toBe(100);
    const rest = (await call(c, 'get_document', { id: strom, text_offset: 100, max_chars: 100_000 })).structuredContent!;
    expect(rest.next_text_offset).toBeUndefined();
    expect((await call(c, 'get_document', { id: 9999 })).isError).toBe(true);

    const tags = (await call(c, 'list_labels', { kind: 'tags' })).structuredContent!;
    expect((tags.items as { name: string }[]).map((t) => t.name).sort()).toEqual(['Rechnung', 'Strom', 'Vertrag']);
    const invalid = await call(c, 'search_documents', { limit: 500 });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0].text).toMatch(/limit/);
    await c.close();
  });

  it('changes documents within the rights of the key', async () => {
    const id = await addDocument('Brief', 'Ein Brief vom Finanzamt über die Steuererklärung', { tags: ['Post'] });
    await h.inject({ method: 'POST', url: '/api/custom-fields', headers: { cookie }, payload: { name: 'Betrag', dataType: 'monetary', currency: 'EUR' } });
    const base = await listen();
    const writer = await connect(base, await newKey(['mcp', 'read', 'write']));
    // No new labels without the right to manage them.
    const refused = await call(writer, 'update_document', { id, add_tags: ['Steuer'] });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/Steuer.*may not create labels/s);
    const ok = await call(writer, 'update_document', { id, title: 'Brief vom Finanzamt', created: '2024-05-02', remove_tags: ['post'] });
    expect(ok.isError, ok.content[0].text).toBeFalsy();
    expect(ok.structuredContent).toMatchObject({ changed: expect.arrayContaining(['title', 'created', 'tags']), document: { title: 'Brief vom Finanzamt', created: '2024-05-02', tags: [] } });
    await writer.close();

    const curator = await connect(base, await newKey(['mcp', 'read', 'write', 'metadata']));
    const tagged = await call(curator, 'update_document', { id, add_tags: ['Steuer'], correspondent: 'Finanzamt', custom_fields: { Betrag: '12.50' } });
    expect(tagged.isError, tagged.content[0].text).toBeFalsy();
    expect(tagged.structuredContent!.document).toMatchObject({ tags: ['Steuer'], correspondent: 'Finanzamt' });
    const doc = await local().getDocument(SYSTEM_SCOPE, id);
    expect(doc.custom_fields).toEqual([{ field: expect.any(Number), value: 'EUR12.50' }]);
    // In the change log under the key's user, and undoable there.
    const activity = (await h.inject({ method: 'GET', url: `/api/documents/${id}/activity`, headers: { cookie } })).json() as { actor: string | null; undo: unknown; details: { field: string; after: unknown }[] }[];
    expect(activity.find((a) => a.actor === 'admin' && a.details.some((d) => d.field === 'Correspondent' && d.after === 'Finanzamt'))?.undo).toBeTruthy();
    // Nothing to do: no change, no error.
    expect((await call(curator, 'update_document', { id, add_tags: ['Steuer'] })).structuredContent).toMatchObject({ changed: [] });
    await curator.close();
  });

  it('deletes and uploads with their own permissions', async () => {
    const id = await addDocument('Alt', 'Ein altes Schreiben, das weg kann, mit genug Text für die Erkennung');
    const c = await connect(await listen(), await newKey(['mcp', 'read', 'delete', 'upload']));
    expect((await call(c, 'delete_document', { id })).structuredContent).toMatchObject({ deleted: id, in_trash: true });
    await expect(local().getDocument(SYSTEM_SCOPE, id)).rejects.toThrow();
    const pdf = makePdf([['Neue Rechnung der Stadtwerke mit ausreichend Text für die Texterkennung', 'Betrag 42,00 Euro']]);
    const up = await call(c, 'upload_document', { filename: 'rechnung.pdf', content_base64: Buffer.from(pdf).toString('base64'), title: 'Neue Rechnung', analyse: false });
    expect(up.isError, up.content[0].text).toBeFalsy();
    expect(up.structuredContent).toMatchObject({ status: 'stored', document_id: expect.any(Number) });
    expect((await local().getDocument(SYSTEM_SCOPE, up.structuredContent!.document_id as number)).title).toBe('Neue Rechnung');
    expect((await call(c, 'upload_document', { filename: 'leer.pdf', content_base64: '====' })).isError).toBe(true);
    await c.close();
  });

  it('answers questions from the documents', async () => {
    await addDocument('Stromrechnung', 'Stadtwerke Strom Abrechnung über 89,50 Euro für März 2024', { correspondent: 'Stadtwerke', created: '2024-03-31' });
    h.llm.reply((req) =>
      req.system.startsWith('You prepare searches') ? JSON.stringify({ query: 'Strom Abrechnung', keywords: ['strom'] }) : { content: 'Die Stromrechnung betrug 89,50 Euro [1].' },
    );
    await h.rag.sync();
    const c = await connect(await listen(), await newKey(['mcp', 'chat']));
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(['ask_documents', 'find_similar_passages']);
    const res = await call(c, 'ask_documents', { question: 'Wie hoch war die Stromrechnung?' });
    expect(res.isError, res.content[0].text).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ answer: 'Die Stromrechnung betrug 89,50 Euro [1].', sources: [expect.objectContaining({ title: 'Stromrechnung', correspondent: 'Stadtwerke' })] });
    await c.close();
  });

  it('distinguishes an internal dispatch failure without exposing the exception', async () => {
    const response = await handleMessage({ jsonrpc: '2.0', id: 41, method: 'tools/call' }, async () => {
      throw new Error('confidential test detail');
    });
    expect(response).toEqual({ jsonrpc: '2.0', id: 41, error: { code: -32603, message: 'Internal MCP dispatch error' } });
  });

  it('discovers and invokes tools without a handshake and validates the mirrored headers before dispatch', async () => {
    const key = await newKey(['mcp', 'read']);
    const version = '2026-07-28';
    const _meta = { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} };
    const request = (method: string, params = {}, headers = {}) =>
      rpc(key, { jsonrpc: '2.0', id: 17, method, params: { _meta, ...params } }, { 'mcp-method': method, 'mcp-protocol-version': version, ...headers });
    const discovery = await request('server/discover');
    expect(discovery.statusCode).toBe(200);
    expect(discovery.json().result).toMatchObject({
      resultType: 'complete',
      supportedVersions: [version, '2025-11-25', '2025-06-18', '2025-03-26'],
      capabilities: { tools: {} },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'paperless-ai' } },
    });
    const tools = (await request('tools/list')).json().result.tools.map((tool: {name: string}) => tool.name);
    expect(tools).toContain('search_documents');
    expect(tools).not.toContain('upload_document');
    const name = 'search_documents';
    const params = {name, arguments: {query:'test'}};
    for (const header of [name, '=?base64?' + Buffer.from(name).toString('base64') + '?=']) {
      const result = await request('tools/call', params, {'mcp-name':header});
      expect(result.json().result).toMatchObject({resultType:'complete', structuredContent:{total:0}});
      expect(result.headers['x-paperless-mcp-outcome']).toBe('ok');
    }
    const badLimit = await request('tools/call', { name, arguments: { limit: 500 } }, { 'mcp-name': name });
    expect(badLimit.headers['x-paperless-mcp-outcome']).toBe('tool-error');
    const invalidName = await rpc(key, { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: { toString: null } } });
    expect(invalidName.json().error.code).toBe(-32602);
    expect(invalidName.headers['x-paperless-mcp-outcome']).toBe('rpc-error');
    for (const headers of [{}, {'mcp-name':'upload_document'}, {'mcp-name':name,'mcp-method':'tools/list'}, {'mcp-name':name,'mcp-protocol-version':'2025-11-25'}]) {
      const res = await request('tools/call', params, headers);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe(-32020);
    }
    const incomplete = await request('tools/list', {_meta:{'io.modelcontextprotocol/protocolVersion':version}});
    expect(incomplete.statusCode).toBe(400);
    expect(incomplete.json().error.code).toBe(-32602);
    const unsupported = await request('tools/list', {_meta:{..._meta,'io.modelcontextprotocol/protocolVersion':'2099-01-01'}}, {'mcp-protocol-version':'2099-01-01'});
    expect(unsupported.json()).toMatchObject({id:17,error:{code:-32022,data:{requested:'2099-01-01',supported:discovery.json().result.supportedVersions}}});
    expect((await request('unknown')).statusCode).toBe(404);
    expect((await request('tools/call',{name:'upload_document'}, {'mcp-name':'upload_document'})).json().error.code).toBe(-32602);
    expect((await rpc(key, [{jsonrpc:'2.0',method:'tools/list',id:1,params:{_meta}}])).statusCode).toBe(400);
  });

  it('refuses what is not for agents and answers in JSON-RPC', async () => {
    const reader = await newKey(['read']);
    const agent = await newKey(['mcp', 'read']);
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'curl', version: '1' } } };
    // Without a key, without the MCP permission, with a session: no.
    const anon = await h.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(init) });
    expect(anon.statusCode).toBe(401);
    expect(anon.headers['www-authenticate']).toMatch(/^Bearer/);
    expect((await rpc(reader, init)).statusCode).toBe(403);
    const session = await h.inject({ method: 'POST', url: '/mcp', headers: { cookie, 'content-type': 'application/json' }, payload: JSON.stringify(init) });
    expect(session.statusCode).toBe(403);
    // Web pages of other origins (DNS rebinding) – no.
    expect((await rpc(agent, init, { origin: 'http://evil.example' })).statusCode).toBe(403);

    const ok = await rpc(agent, init);
    expect(ok.json()).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'paperless-ai' } } });
    // An unknown version: the newest of the server.
    expect((await rpc(agent, { ...init, params: { ...init.params, protocolVersion: '1999-01-01' } })).json().result.protocolVersion).toBe('2025-11-25');
    // Notifications: 202 without a body.
    const note = await rpc(agent, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.statusCode).toBe(202);
    expect(note.body).toBe('');
    // Errors of JSON-RPC.
    expect((await rpc(agent, { jsonrpc: '2.0', id: 2, method: 'nonsense' })).json().error.code).toBe(-32601);
    const broken = await h.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${agent}`, 'content-type': 'application/json' }, payload: '{"jsonrpc":' });
    expect(broken.statusCode).toBe(400);
    expect(broken.json().error.code).toBe(-32700);
    expect((await rpc(agent, { jsonrpc: '2.0', id: 3, method: 'ping' }, { 'mcp-protocol-version': '1999-01-01' })).statusCode).toBe(400);
    // A batch (protocol 2025-03-26).
    const batch = (await rpc(agent, [{ jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 'b', method: 'tools/list' }])).json();
    expect(batch.map((a: { id: string }) => a.id)).toEqual(['a', 'b']);
    // No server stream, no sessions.
    expect((await h.inject({ method: 'GET', url: '/mcp', headers: { authorization: `Bearer ${agent}` } })).statusCode).toBe(405);
    expect((await h.inject({ method: 'DELETE', url: '/mcp', headers: { authorization: `Bearer ${agent}` } })).statusCode).toBe(405);
  });

  it('keeps to the rate limit of the key', async () => {
    const key = await newKey(['mcp', 'read'], { rateLimit: 2 });
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    expect((await rpc(key, ping)).statusCode).toBe(200);
    expect((await rpc(key, ping)).statusCode).toBe(200);
    const third = await rpc(key, ping);
    expect(third.statusCode).toBe(429);
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);
    // Also in the rest of the API, and shown with the key.
    expect((await h.inject({ method: 'GET', url: '/api/documents', headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(429);
    const keys = (await h.inject({ method: 'GET', url: '/api/me/api-keys', headers: { cookie } })).json() as { rateLimit: number | null }[];
    expect(keys.map((k) => k.rateLimit)).toContain(2);
  });
});

describe('MCP server with Paperless-ngx as the archive', () => {
  it('searches, reads and changes documents there', async () => {
    const ngx = await createHarness();
    try {
      const tag = ngx.paperless.addTag('Rechnung');
      const corr = ngx.paperless.addCorrespondent('Stadtwerke');
      const doc = ngx.paperless.addDocument({ title: 'Stromrechnung', content: 'Stadtwerke Strom Abrechnung März', tags: [tag.id], correspondent: corr.id, created: '2024-03-31' });
      const login = await ngx.login();
      const key = (await ngx.inject({ method: 'POST', url: '/api/me/api-keys', headers: { cookie: login }, payload: { name: 'Agent', scopes: ['mcp', 'read', 'write'] } })).json().key as string;
      await ngx.app.listen({ port: 0, host: '127.0.0.1' });
      const c = await connect(`http://127.0.0.1:${(ngx.app.server.address() as AddressInfo).port}`, key);
      expect((await c.listTools()).tools.map((t) => t.name)).not.toContain('list_libraries');
      const found = (await call(c, 'search_documents', { tags: ['Rechnung'] })).structuredContent!;
      expect(found.documents).toEqual([expect.objectContaining({ id: doc.id, title: 'Stromrechnung', correspondent: 'Stadtwerke', tags: ['Rechnung'] })]);
      expect((await call(c, 'get_document', { id: doc.id })).structuredContent).toMatchObject({ title: 'Stromrechnung', text: expect.stringContaining('Stadtwerke') });
      expect((await call(c, 'search_documents', { unknown_filter: true })).isError).toBe(true);
      expect((await call(c, 'search_documents', { page: 1, cursor: 'p2' })).isError).toBe(true);
      expect((await call(c, 'search_documents', { page_size: 1, limit: 2 })).isError).toBe(true);
      expect((await call(c, 'get_document', { id: doc.id, include_content: false })).structuredContent).not.toHaveProperty('text');
      const changed = await call(c, 'update_document', { id: doc.id, title: 'Stromrechnung März' });
      expect(changed.isError, changed.content[0].text).toBeFalsy();
      expect(ngx.paperless.docs.get(doc.id)?.title).toBe('Stromrechnung März');
      await c.close();
    } finally {
      await ngx.close();
    }
  });

  it('copes with broken select options of custom fields (#1144)', async () => {
    const ngx = await createHarness();
    try {
      // Paperless-ngx only checks the options of select fields: a boolean field can carry [null].
      const done = ngx.paperless.addCustomField('Erledigt', 'boolean', { select_options: [null], default_currency: null });
      const kind = ngx.paperless.addCustomField('Art', 'select', { select_options: [null, { id: 'a1', label: 'Strom' }, { id: 'a2', label: 'Gas' }] });
      const tag = ngx.paperless.addTag('Rechnung');
      const doc = ngx.paperless.addDocument({
        title: 'Stromrechnung',
        content: 'Stadtwerke Strom Abrechnung März',
        tags: [tag.id],
        custom_fields: [
          { field: done.id, value: true },
          { field: kind.id, value: 'a1' },
        ],
      });
      const login = await ngx.login();
      const key = (await ngx.inject({ method: 'POST', url: '/api/me/api-keys', headers: { cookie: login }, payload: { name: 'Agent', scopes: ['mcp', 'read', 'write'] } })).json().key as string;
      await ngx.app.listen({ port: 0, host: '127.0.0.1' });
      const c = await connect(`http://127.0.0.1:${(ngx.app.server.address() as AddressInfo).port}`, key);

      const tags = await call(c, 'list_labels', { kind: 'tags' });
      expect(tags.isError, tags.content[0].text).toBeFalsy();
      expect(tags.structuredContent!.items).toEqual([expect.objectContaining({ name: 'Rechnung' })]);
      const fields = (await call(c, 'list_labels', { kind: 'custom_fields' })).structuredContent!;
      expect(fields.items).toEqual(
        expect.arrayContaining([{ id: done.id, name: 'Erledigt', documents: 1, type: 'boolean' }, expect.objectContaining({ name: 'Art', options: ['Strom', 'Gas'] })]),
      );
      const found = await call(c, 'search_documents', { tags: ['Rechnung'] });
      expect(found.isError, found.content[0].text).toBeFalsy();
      expect(found.structuredContent!.documents).toEqual([expect.objectContaining({ id: doc.id })]);
      const read = await call(c, 'get_document', { id: doc.id });
      expect(read.isError, read.content[0].text).toBeFalsy();
      expect(read.structuredContent!.custom_fields).toEqual([
        { name: 'Erledigt', type: 'boolean', value: true, data_type:'boolean', field_id:done.id },
        { name: 'Art', type: 'select', value: 'Strom', data_type:'select', field_id:kind.id },
      ]);
      // Setting a select field by its label still finds the option.
      const changed = await call(c, 'update_document', { id: doc.id, custom_fields: { Art: 'Gas' } });
      expect(changed.isError, changed.content[0].text).toBeFalsy();
      expect(ngx.paperless.docs.get(doc.id)?.custom_fields).toEqual([
        { field: done.id, value: true },
        { field: kind.id, value: 'a2' },
      ]);
      // The web UI gets clean options as well.
      const meta = (await ngx.inject({ method: 'GET', url: '/api/metadata', headers: { cookie: login } })).json() as { customFields: { name: string; extra_data: unknown }[] };
      expect(meta.customFields.find((f) => f.name === 'Erledigt')?.extra_data).toEqual({ select_options: [], default_currency: null });
      await c.close();
    } finally {
      await ngx.close();
    }
  });
});

describe('stdio bridge', () => {
  it('passes the messages of a local MCP client to the server and back', async () => {
    await addDocument('Stromrechnung', 'Stadtwerke Strom Abrechnung über 89,50 Euro', { tags: ['Rechnung'] });
    const base = await listen();
    const key = await newKey(['mcp', 'read']);
    expect(bridgeOptions(['--url', `${base}/`, '--key', key], {})).toEqual({ url: `${base}/mcp`, key });
    expect(bridgeOptions([], { PAPERLESS_AI_URL: `${base}/mcp`, PAPERLESS_AI_API_KEY: key })).toEqual({ url: `${base}/mcp`, key });

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on('data', (b: Buffer) => lines.push(...b.toString().split('\n').filter(Boolean)));
    const done = runBridge({ url: `${base}/mcp`, key, input, output, log: () => undefined });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hermes', version: '1' } } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_documents', arguments: { query: 'strom' } } })}\n`);
    input.write(JSON.stringify({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'search_documents', arguments: { query: 'strom' },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
    }) + '\n');
    input.write('not json\n');
    input.end();
    expect(await done).toBe(0);
    const answers = lines.map((l) => JSON.parse(l) as { id: number | null; result?: { structuredContent?: { total: number }; protocolVersion?: string }; error?: { code: number } });
    expect(answers.find((a) => a.id === 1)?.result?.protocolVersion).toBe('2025-06-18');
    expect(answers.find((a) => a.id === 2)?.result?.structuredContent?.total).toBe(1);
    expect(answers.find((a) => a.id === null)?.error?.code).toBe(-32700);
    expect(answers.find((a) => a.id === 3)?.result?.structuredContent?.total).toBe(1);
    expect(answers).toHaveLength(4);
  });

  it('turns HTTP errors into JSON-RPC errors and can be downloaded', async () => {
    const base = await listen();
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on('data', (b: Buffer) => lines.push(...b.toString().split('\n').filter(Boolean)));
    const done = runBridge({ url: `${base}/mcp`, key: 'pai_wrongkey_xxxxxxxxxxxxxxxxxxxxxxxxxxxx', input, output, log: () => undefined });
    input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`);
    await done;
    expect(JSON.parse(lines[0])).toMatchObject({ id: 7, error: { message: expect.stringMatching(/401.*API key/) } });
    expect(await runBridge({ url: '', key: '', input: new PassThrough(), output: new PassThrough(), log: () => undefined })).toBe(2);

    const file = await h.inject({ method: 'GET', url: '/mcp/bridge.mjs' });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toMatch(/javascript/);
    expect(file.body).toContain('export async function runBridge');
  });
});

describe('finer API key permissions', () => {
  it('needs delete for deleting and metadata for managing labels', async () => {
    const id = await addDocument('Brief', 'Ein Brief mit genug Text für die Erkennung des Inhalts');
    const writer = { authorization: `Bearer ${await newKey(['read', 'write'])}` };
    const deleter = { authorization: `Bearer ${await newKey(['read', 'delete'])}` };
    const curator = { authorization: `Bearer ${await newKey(['read', 'metadata'])}` };
    // Deleting: only with delete (also in bulk and in the API for Paperless-ngx apps).
    expect((await h.inject({ method: 'DELETE', url: `/api/documents/${id}`, headers: writer })).statusCode).toBe(403);
    expect((await h.inject({ method: 'POST', url: '/api/documents/bulk', headers: writer, payload: { ids: [id], action: 'delete' } })).statusCode).toBe(403);
    expect((await h.inject({ method: 'DELETE', url: `/ngx/api/documents/${id}/`, headers: writer })).statusCode).toBe(403);
    expect((await h.inject({ method: 'POST', url: '/ngx/api/documents/bulk_edit/', headers: writer, payload: { documents: [id], method: 'delete' } })).statusCode).toBe(403);
    // Changing a document still works with write.
    expect((await h.inject({ method: 'PATCH', url: `/api/documents/${id}`, headers: writer, payload: { title: 'Brief 2' } })).statusCode).toBe(200);
    expect((await h.inject({ method: 'DELETE', url: `/api/documents/${id}`, headers: deleter })).statusCode).toBe(200);
    // Labels: only with metadata.
    expect((await h.inject({ method: 'POST', url: '/api/tags', headers: writer, payload: { name: 'Neu' } })).statusCode).toBe(403);
    expect((await h.inject({ method: 'POST', url: '/ngx/api/tags/', headers: writer, payload: { name: 'Neu' } })).statusCode).toBe(403);
    expect((await h.inject({ method: 'POST', url: '/api/tags', headers: curator, payload: { name: 'Neu' } })).statusCode).toBe(200);
  });
});

describe('Paperless-ngx companion tools', () => {
  async function companionClient(scopes: ApiScope[]) {
    await h.close();
    h = await createHarness({ archive: 'paperless' });
    cookie = await h.login();
    h.paperless.addDocument({
      id: 42,
      content: 'abcdef',
      file: { data: Buffer.from('source'), contentType: 'text/plain' },
      archive: Buffer.from('archive'),
    });
    return connect(await listen(), await newKey(scopes));
  }
  it('describes tag arrays and corrects misplaced value before any side effects', async () => {
    const c = await companionClient(['mcp', 'read', 'write', 'mcpManage']);
    try {
      const tool = (await c.listTools()).tools.find(x => x.name === 'bulk_edit_documents')!;
      expect(JSON.stringify(tool.inputSchema.properties)).toContain('Never use for tags');
      const edit = (args: object) => call(c, 'bulk_edit_documents', { document_ids: [42], ...args });
      for (const action of ['add_tags', 'remove_tags', 'modify_tags']) {
        const bad = await edit({ action, value: 'Example' });
        expect(bad.isError).toBe(true);
        expect(bad.content[0].text).toContain('Omit value');
      }
      expect((await edit({ action: 'set_correspondent', add_tags: ['Example'] })).content[0].text).toContain('Use value');
      expect(h.paperless.calls('PATCH')).toHaveLength(0);
    } finally { await c.close(); }
  });

  it('distinguishes renamed originals, normalized PDF text and revised amounts before creating metadata', async () => {
    const c = await companionClient(['mcp','read','upload','mcpManage','metadata']);
    try {
      const text = 'Invoice 394 from Example Shop for repair of the desk on March 2 total 129 EUR';
      h.paperless.addDocument({ id: 43, content: text });
      const common = { tags: ['Do not create'], create_missing_metadata: true };
      const revision = { file_name: 'revision.txt', text_content: text.replace('129','149') };
      const files = [
        { ...common, file_name: 'renamed', text_content: 'source' },
        { ...common, file_name: 'scan.pdf', content_base64: Buffer.from(makePdf([[text.toUpperCase()]])).toString('base64') },
        { ...common, ...revision },
        { file_name: 'other', text_content: 'A completely different document' },
        { file_name: 'copy', text_content: 'A completely  different document' },
      ];
      expect((await call(c, 'upload_documents', { files })).structuredContent).toMatchObject({
        submitted: 1, results: [
          { status: 'duplicate', existing_id: 42, reason: 'identical_file' },
          { status: 'review_required', existing_id: 43, reason: 'same_text' },
          { status: 'review_required', existing_id: 43, reason: 'similar_text' },
          { status: 'pending' },
          { status: 'review_required', previous_index: 3 },
        ],
      });
      expect(h.paperless.calls('POST','/api/tags/')).toHaveLength(0);
      const send = (args: object) => call(c, 'upload_document', { wait_for_completion: false, ...args });
      expect((await send({ ...files[0], reviewed_against: 42 })).structuredContent).toMatchObject({ status: 'duplicate' });
      expect((await send({ ...revision, reviewed_against: 42 })).structuredContent).toMatchObject({ status: 'review_required' });
      expect((await send({ ...revision, reviewed_against: 43 })).structuredContent).toMatchObject({ status: 'forwarded' });
      expect(h.paperless.uploads).toHaveLength(2);
    } finally { await c.close(); }
  });

  it('reports missing text and unavailable checksums and checks later pages', async () => {
    const c = await companionClient(['mcp','read','upload','mcpManage']);
    try {
      for (let id = 43; id <= 94; id++) h.paperless.addDocument({ id, content: 'Archive entry ' + id });
      const file = { filename: 'test.txt', text_content: 'Archive entry 94' };
      expect((await call(c, 'upload_document', file)).structuredContent).toMatchObject({ status: 'review_required', existing_id: 94 });
      h.paperless.documentVersions = false;
      const image = { filename: 'scan.png', content_base64: 'YWJj' };
      expect((await call(c, 'upload_document', image)).structuredContent).toMatchObject({
        status: 'forwarded', coverage: { text_available: false, checksums: false, checked: 53 },
      });
    } finally { await c.close(); }
  });

  it('does not send files if the archive lookup fails or is incomplete', async () => {
    const c = await companionClient(['mcp','read','upload','mcpManage']);
    try {
      const file = { file_name: 'test', text_content: 'example' };
      h.paperless.intercept = r => r.path === '/api/documents/' ? { status: 200, body: { count: 1, results: [], next: null } } : undefined;
      expect((await call(c, 'upload_documents', { files: [file] })).isError).toBe(true);
      expect(h.paperless.uploads).toHaveLength(0);
    } finally { await c.close(); }
  });

  it('can pause automatic analysis after OCR, comparing only older documents', async () => {
    const c = await companionClient(['mcp','read']);
    const previous = process.env.PAPERLESS_AI_SCAN_DUPLICATES;
    try {
      process.env.PAPERLESS_AI_SCAN_DUPLICATES = 'true';
      const text = 'Test invoice example for a new receipt on Monday';
      h.paperless.addDocument({ id: 43, content: text });
      h.paperless.addDocument({ id: 44, content: text.toUpperCase(), file: { data: Buffer.from('scan'), contentType: 'text/plain' } });
      expect(await h.engine.run({ documentId: 44, source: 'scan' })).toBe('skipped');
      expect(h.ctx.repos.documents.get(44)?.reason).toContain('same_text (#43)');
      expect(h.paperless.calls('PATCH')).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.PAPERLESS_AI_SCAN_DUPLICATES;
      else process.env.PAPERLESS_AI_SCAN_DUPLICATES = previous;
      await c.close();
    }
  });

  it('hides and rejects upload_documents without the required scopes', async () => {
    for (const scopes of [['mcp','read','upload'], ['mcp','read','mcpManage'], ['mcp','upload','mcpManage']] as ApiScope[][]) {
      const c = await companionClient(scopes);
      try {
        expect((await c.listTools()).tools.map(x => x.name)).not.toContain('upload_documents');
        if (!scopes.includes('read')) {
          expect((await c.listTools()).tools.map(x => x.name)).not.toContain('upload_document');
          await expect(call(c, 'upload_document', { filename: 'a', text_content: 'source' })).rejects.toThrow();
        }
        await expect(call(c, 'upload_documents', { files: [{ file_name: 'a', text_content: 'one' }] })).rejects.toThrow();
        expect(h.paperless.uploads).toHaveLength(0);
      } finally { await c.close(); }
    }
  });

  it('preflights the entire batch before uploads and label creation', async () => {
    const c = await companionClient(['mcp','read','upload','mcpManage','metadata']);
    try {
      h.ctx.config.update({ archive: { builtin: { maxUploadMb: 1 } } });
      const first = { file_name: 'a', text_content: 'one', tags: ['New'], create_missing_metadata: true };
      const send = (files: object[]) => call(c, 'upload_documents', { files });
      for (const files of [[], Array(11).fill(first), [first, { ...first, typo: true }]])
        expect((await send(files)).isError).toBe(true);
      for (const second of [
        { file_name: '../b', text_content: 'two' }, { file_name: 'b' },
        { file_name: 'b', content_base64: '====' }, { file_name: 'b', content_base64: 'b25l' },
        { file_name: 'b', text_content: 'two', content_base64: 'dHdv' },
        { file_name: 'b', text_content: 'x'.repeat(1024 * 1024) },
      ]) expect((await send([first, second])).structuredContent).toMatchObject({ submitted: 0, index: 1, complete: false });
      expect(h.paperless.uploads).toHaveLength(0);
      expect(h.paperless.calls('POST','/api/tags/')).toHaveLength(0);
    } finally { await c.close(); }
  });

  it('tracks separate uploads, metadata and partial failures without retrying POST', async () => {
    const c = await companionClient(['mcp','read','upload','mcpManage']);
    try {
      const tag = h.paperless.addTag('Review');
      let posts = 0;
      h.paperless.intercept = r => {
        if (r.path === '/api/documents/post_document/' && ++posts === 2) return { status: 200, body: { message: 'private-error' } };
        if (r.path === '/api/tasks/') {
          const id = Number(String(r.query.task_id).split('-')[1]);
          const status = id === h.paperless.uploads[0].documentId ? 'SUCCESS' : 'FAILURE';
          return { status: 200, body: [{ task_id: r.query.task_id, status, related_document_ids: [id] }] };
        }
      };
      const reply = await call(c, 'upload_documents', { wait_for_completion: true, files: [
        { file_name: 'a', text_content: 'one', title: 'First', tags: ['Review'] },
        { file_name: 'b', text_content: 'two', tags: ['Missing'], create_missing_metadata: true },
        { file_name: 'c', text_content: 'three' },
        { file_name: 'd.txt', content_base64: 'Zm91cg==' },
      ] });
      const [first, second] = h.paperless.uploads;
      expect(reply.structuredContent).toMatchObject({
        complete: false, submitted: 2, counts: { success: 1, failed: 1, unknown: 1, not_sent: 1, pending: 0 },
        results: [
          { index: 0, file_name: 'a.txt', task_id: 'task-' + first.documentId, document_id: first.documentId, status: 'success' },
          { index: 1, status: 'not_sent', reason: 'metadata' },
          { index: 2, status: 'unknown', reason: 'submission_unconfirmed', retry_upload: false },
          { index: 3, task_id: 'task-' + second.documentId, status: 'failed' },
        ],
      });
      expect(posts).toBe(3);
      expect(h.paperless.docs.get(first.documentId)).toMatchObject({ title: 'First', tags: [tag.id] });
      expect(JSON.stringify(reply)).not.toContain('private-error');
    } finally { await c.close(); }
  });

  it('returns task IDs immediately by default and preserves them after a shared timeout', async () => {
    const c = await companionClient(['mcp','read','upload','mcpManage']);
    try {
      const files = Array.from({ length: 10 }, (_, i) => ({ file_name: 'doc'+i, text_content: 'text'+i }));
      const queued = await call(c, 'upload_documents', { files });
      expect(queued.structuredContent).toMatchObject({ submitted: 10, complete: false, counts: { pending: 10 } });
      expect(h.paperless.calls('GET', '/api/tasks/')).toHaveLength(0);
      h.paperless.intercept = r => r.path === '/api/tasks/'
        ? { status: 200, body: [{ task_id: r.query.task_id, status: 'STARTED' }] } : undefined;
      const waited = await call(c, 'upload_documents', { files: [{ file_name: 'last', text_content: 'last' }],
        wait_for_completion: true, timeout_seconds: 1 });
      expect(waited.structuredContent).toMatchObject({ results: [{ task_id: 'task-' + h.paperless.uploads[10].documentId, status: 'pending', retry_upload: false }] });
      expect(h.paperless.uploads).toHaveLength(11);
    } finally { await c.close(); }
  });

  it('offers all 93 requested input names across 18 companion tools', async () => {
    const c = await companionClient([
      'mcp',
      'read',
      'write',
      'mcpManage',
      'mcpFiles',
      'mcpNotes',
      'metadata',
      'upload',
      'delete',
    ]);
    try {
      const tools = (await c.listTools()).tools;
      const expected = {
        add_document_note: ['document_id', 'note'],
        bulk_edit_documents: [
          'action',
          'add_tags',
          'create_missing_metadata',
          'document_ids',
          'remove_tags',
          'value',
        ],
        create_metadata: [
          'case_insensitive',
          'color',
          'data_type',
          'is_inbox_tag',
          'kind',
          'match',
          'matching_algorithm',
          'name',
          'parent_tag',
          'path',
          'select_options',
        ],
        delete_document: ['id'],
        delete_document_note: ['document_id', 'note_id'],
        delete_metadata: ['item', 'kind'],
        download_document: ['id', 'original'],
        get_document: ['id', 'include_content'],
        get_document_content: ['id', 'max_length', 'offset'],
        get_document_thumbnail: ['id'],
        get_instance_info: [],
        get_task_status: ['task_id'],
        list_document_notes: ['document_id'],
        list_metadata: ['kind', 'name_contains'],
        search_documents: [
          'added_from',
          'added_to',
          'any_tags',
          'archive_serial_number',
          'correspondent',
          'created_from',
          'created_to',
          'document_type',
          'exclude_tags',
          'inbox_only',
          'page',
          'page_size',
          'query',
          'similar_to_document_id',
          'sort',
          'storage_path',
          'tags',
          'title_contains',
        ],
        update_document: [
          'add_tags',
          'archive_serial_number',
          'clear',
          'correspondent',
          'create_missing_metadata',
          'created',
          'custom_fields',
          'document_type',
          'id',
          'remove_custom_fields',
          'remove_tags',
          'storage_path',
          'tags',
          'title',
        ],
        update_metadata: [
          'case_insensitive',
          'color',
          'is_inbox_tag',
          'item',
          'kind',
          'match',
          'matching_algorithm',
          'new_name',
          'parent_tag',
          'path',
          'select_options',
        ],
        upload_document: [
          'archive_serial_number',
          'content_base64',
          'correspondent',
          'create_missing_metadata',
          'created',
          'custom_fields',
          'document_type',
          'file_name',
          'storage_path',
          'tags',
          'text_content',
          'timeout_seconds',
          'title',
          'wait_for_completion',
        ],
      };
      for (const [name, keys] of Object.entries(expected)) {
        const tool = tools.find((t) => t.name === name);
        const fields = Object.keys(tool?.inputSchema.properties ?? {});
        expect(fields).toEqual(expect.arrayContaining(keys));
        expect(tool).toBeDefined();
      }
    } finally {
      await c.close();
    }
  });

  it('reads back stale note responses once and limits embedded notes to authorized readers', async () => {
    const c = await companionClient(['mcp', 'read', 'write', 'mcpNotes']);
    try {
      h.paperless.intercept = (r) => {
        if (r.method === 'POST' && r.path.endsWith('/notes/')) {
          h.paperless.docs.get(42)!.notes.push({ id: 9, note: 'fresh', created: '2026-01-01', user: 1 });
          return { status: 200, body: [] };
        }
      };
      expect((await call(c, 'add_document_note', { document_id: 42, note: 'fresh' })).structuredContent).toMatchObject({
        notes: [{ id: 9, note: 'fresh' }],
      });
      expect((await call(c, 'get_document', { id: 42 })).structuredContent).toMatchObject({ notes: [{ id: 9 }] });
      h.paperless.intercept = (r) => (r.method === 'GET' && r.path.endsWith('/notes/') ? { status: 403, body: {} } : undefined);
      expect((await call(c, 'add_document_note', { document_id: 42, note: 'second' })).isError).toBe(true);
      expect(h.paperless.calls('POST', '/api/documents/42/notes/')).toHaveLength(2);
    } finally {
      await c.close();
    }
  });

  it('returns paths and legacy pagination and forwards exact Paperless queries', async () => {
    const c = await companionClient(['mcp', 'read']);
    try {
      h.paperless.addStoragePath('Shelf', 9);
      h.paperless.docs.get(42)!.storage_path = 9;
      const item = (await call(c, 'get_document', { id: 42, include_content: false })).structuredContent!;
      expect(item).toMatchObject({ storage_path: 'Shelf', storage_path_id: 9 });
      for (const field of ['notes', 'text', 'document_text', 'content']) expect(item).not.toHaveProperty(field);
      expect(h.paperless.calls('GET', '/api/documents/42/notes/')).toHaveLength(0);
      const page = (await call(c, 'search_documents', {})).structuredContent!;
      expect(page).toMatchObject({
        page: 1,
        page_size: 25,
        has_more: false,
        documents: [{ storage_path: 'Shelf', storage_path_id: 9 }],
      });
      for (const sort of ['correspondent', 'document_type', 'page_count', 'archive_serial_number']) {
        await call(c, 'search_documents', {
          page_size: 100,
          sort: '-' + sort,
          query_mode: 'paperless',
          query: 'title:sample AND other',
        });
        expect(h.paperless.calls('GET', '/api/documents/').at(-1)?.query).toMatchObject({
          query: 'title:sample AND other',
          page_size: '100',
          ordering: '-' + sort + (['correspondent', 'document_type'].includes(sort) ? '__name' : ''),
        });
      }
      expect((await call(c, 'search_documents', { page_size: 101 })).isError).toBe(true);
    } finally {
      await c.close();
    }
  });

  it('supports document links and refuses lossy manual values', async () => {
    const c = await companionClient(['mcp', 'read', 'write']);
    try {
      h.paperless.addDocument({ id: 43 });
      const link = h.paperless.addCustomField('Ref', 'documentlink');
      h.paperless.addCustomField('Count', 'integer');
      h.paperless.addCustomField('Code', 'string');
      const edit = (custom_fields: Record<string, unknown>) => call(c, 'update_document', { id: 42, custom_fields });
      for (const bad of [{ Ref: 42 }, { Ref: [43, 999] }, { Count: 1.2 }, { Code: 'a'.repeat(129) }])
        expect((await edit(bad)).isError).toBe(true);
      expect(h.paperless.patches(42)).toHaveLength(0);
      expect((await edit({ Ref: 43 })).isError).toBeFalsy();
      expect(h.paperless.docs.get(42)?.custom_fields).toEqual([{ field: link.id, value: [43] }]);
    } finally {
      await c.close();
    }
  });

  it('gates destructive batches and validates the whole request before side effects', async () => {
    const c = await companionClient(['mcp', 'read', 'write', 'mcpManage']);
    try {
      const run = (args: Record<string, unknown>) => call(c, 'bulk_edit_documents', { document_ids: [42], ...args });
      for (const a of [
        { action: 'delete', confirm: true },
        { action: 'reprocess' },
        { action: 'add_tags', add_tags: ['new'], create_missing_metadata: true },
      ])
        expect((await run(a)).isError).toBe(true);
      expect(h.paperless.calls('DELETE')).toHaveLength(0);
      expect(h.paperless.calls('POST', '/api/tags/')).toHaveLength(0);
      expect(h.paperless.calls('POST', '/api/documents/bulk_edit/')).toHaveLength(0);
      expect(h.paperless.calls('POST', '/api/documents/reprocess/')).toHaveLength(0);
      h.paperless.intercept = (r) =>
        ['/api/documents/reprocess/', '/api/documents/bulk_edit/'].includes(r.path) ? { status: 200, body: {} } : undefined;
      expect((await run({ action: 'reprocess', confirm: true })).structuredContent).toMatchObject({ accepted: true });
    } finally {
      await c.close();
    }
  });

  it('creates labels once and accepts explicit deletion only with a delete grant', async () => {
    const c = await companionClient(['mcp', 'read', 'write', 'mcpManage', 'metadata', 'delete']);
    try {
      h.paperless.addDocument({ id: 43 });
      const run = (args: Record<string, unknown>) => call(c, 'bulk_edit_documents', { document_ids: [42, 43], ...args });
      expect(
        (await run({ action: 'add_tags', add_tags: ['new'], create_missing_metadata: true })).structuredContent,
      ).toMatchObject({ complete: true });
      expect(h.paperless.calls('POST', '/api/tags/')).toHaveLength(1);
      expect((await run({ action: 'remove_tags', remove_tags: ['new'] })).structuredContent).toMatchObject({ complete: true });
      expect((await run({ action: 'delete' })).isError).toBe(true);
      expect((await run({ action: 'delete', confirm: true })).structuredContent).toMatchObject({ complete: true });
    } finally {
      await c.close();
    }
  });

  it('exposes only scoped search evidence and safe task summaries', async () => {
    const c = await companionClient(['mcp', 'read', 'upload', 'mcpManage']);
    try {
      h.paperless.intercept = (r) => {
        if (r.path === '/api/documents/')
          return {
            status: 200,
            body: {
              count: 1,
              next: null,
              results: [
                {
                  id: 42,
                  title: 'One',
                  tags: [],
                  __search_hit__: { score: 1.2, highlights: '<span>visible</span>', note_highlights: 'sensitive note' },
                },
              ],
            },
          };
        if (r.path === '/api/tasks/')
          return {
            status: 200,
            body: {
              results: [
                {
                  task_id: 't',
                  input_data: { filename: 'private/f.pdf' },
                  result_data: { message: 'unfiltered internal detail' },
                  related_document_ids: [42],
                  status: 'success',
                },
              ],
            },
          };
      };
      const found = await call(c, 'search_documents', { query: 'visible' });
      expect(found.structuredContent).toMatchObject({ documents: [{ score: 1.2, excerpt: 'visible' }] });
      expect(JSON.stringify(found)).not.toContain('sensitive note');
      const status = await call(c, 'get_task_status', { task_id: 't' });
      expect(status.structuredContent).toMatchObject({ document_id: 42, file_name: 'f.pdf', result: 'Processing completed' });
      expect(JSON.stringify(status)).not.toMatch(/unfiltered|private/);
      expect((await call(c, 'get_instance_info')).structuredContent).toMatchObject({ statistics: { documents_inbox: 0 } });
    } finally {
      await c.close();
    }
  });

  it('combines exact filters across pages and rejects ambiguous or invalid references before listing', async () => {
    const c = await companionClient(['mcp', 'read']);
    try {
      const tag = h.paperless.addTag('Review');
      const done = h.paperless.addTag('Done');
      const other = h.paperless.addTag('Review later');
      h.paperless.addStoragePath('Shelf', 9);
      for (const id of [43, 44]) h.paperless.addDocument({ id, tags: [tag.id], storage_path: 9 });
      h.paperless.addDocument({ id: 45, tags: [tag.id, done.id], storage_path: 9 });
      h.paperless.addDocument({ id: 46, tags: [other.id], storage_path: 9 });
      h.paperless.addDocument({ id: 47, tags: [tag.id] });
      const args = { any_tags: [String(tag.id)], exclude_tags: ['Done'], storage_path: 'Shelf', limit: 1 };
      const first = (await call(c, 'search_documents', args)).structuredContent!;
      expect(first).toMatchObject({ total: 2, next_cursor: 'p2' });
      const last = (await call(c, 'search_documents', { ...args, cursor: first.next_cursor })).structuredContent!;
      expect(last.next_cursor).toBeNull();
      const ids = [first, last].map((page) => (page.documents as { id: number }[])[0].id);
      expect(ids.sort()).toEqual([43, 44]);
      expect((await call(c, 'search_documents', { tags: ['Review', 'Done'] })).structuredContent).toMatchObject({ total: 1 });
      await call(c, 'search_documents', { similar_to_document_id: 42 });
      expect(h.paperless.calls('GET', '/api/documents/').at(-1)?.query).toMatchObject({ more_like_id: '42' });
      h.paperless.addTag(String(tag.id));
      const count = h.paperless.calls('GET', '/api/documents/').length;
      for (const bad of [
        args, { cursor: 'p0' }, { cursor: 'bad' }, { tags: ['Rev'] }, { exclude_tags: ['Unknown'] },
        { storage_path: 'missing' }, { library: 'other' }, { similar_to_document_id: 999 },
        { query: 'example', similar_to_document_id: 42 },
      ]) expect((await call(c, 'search_documents', bad)).isError).toBe(true);
      expect(h.paperless.calls('GET', '/api/documents/')).toHaveLength(count);
      expect(h.paperless.calls('DELETE')).toHaveLength(0);
    } finally {
      await c.close();
    }
  });

  it('updates paths, removes fields and refuses partial writes on invalid fields', async () => {
    const c = await companionClient(['mcp', 'read', 'write']);
    try {
      h.paperless.addStoragePath('Shelf', 9);
      const field = h.paperless.addCustomField('Code', 'string');
      const edit = (args: Record<string, unknown>) => call(c, 'update_document', { id: 42, ...args });
      expect((await edit({ storage_path: 'Shelf', custom_fields: { Code: 'ok' } })).isError).toBeFalsy();
      expect(h.paperless.docs.get(42)).toMatchObject({ storage_path: 9, custom_fields: [{ field: field.id, value: 'ok' }] });
      expect((await edit({ clear: ['storage_path'], remove_custom_fields: [String(field.id)] })).isError).toBeFalsy();
      expect(h.paperless.docs.get(42)).toMatchObject({ storage_path: null, custom_fields: [] });
      expect((await edit({ clear: ['tags'], add_tags: ['A'] })).isError).toBe(true);
      expect((await edit({ create_missing_metadata: true, tags: ['Unknown'] })).isError).toBe(true);
      expect(h.paperless.calls('POST', '/api/tags/')).toHaveLength(0);
      const count = h.paperless.patches(42).length;
      h.paperless.intercept = r => r.method === 'PATCH' ? { status: 400, body: { custom_fields: ['invalid'] } } : undefined;
      expect((await edit({ title: 'Never', custom_fields: { Code: 'rejected' } })).isError).toBe(true);
      expect(h.paperless.patches(42)).toHaveLength(count + 1);
    } finally { await c.close(); }
  });

  it('keeps option identities and requires explicit permission for label creation', async () => {
    const c = await companionClient(['mcp', 'read', 'write', 'metadata', 'mcpManage']);
    try {
      const field = h.paperless.addCustomField('Stage', 'select', { select_options: [{ id: 'existing', label: 'Open' }] });
      const base = { kind: 'custom_fields', item: 'Stage' };
      expect((await call(c, 'update_metadata', { ...base, select_options: ['Closed'] })).isError).toBe(true);
      expect((await call(c, 'update_metadata', { ...base, select_options: ['Open', 'Closed'] })).isError).toBeFalsy();
      expect(h.paperless.calls('PATCH', '/api/custom_fields/' + field.id + '/')[0].body).toMatchObject({
        extra_data: { select_options: [{ id: 'existing', label: 'Open' }, { label: 'Closed' }] },
      });
      const args = { kind: 'custom_fields', name: 'Mode', data_type: 'select', select_options: ['A', 'B'] };
      expect((await call(c, 'create_metadata', args)).isError).toBeFalsy();
      const tag = { kind: 'tags', name: 'Review', matching_algorithm: 'exact', match: 'Example', case_insensitive: false };
      expect((await call(c, 'create_metadata', tag)).isError).toBeFalsy();
      expect(h.paperless.calls('POST', '/api/tags/')[0].body).toMatchObject({ matching_algorithm: 3, match: 'Example', is_insensitive: false });
      expect((await call(c, 'update_metadata', { kind: 'tags', item: 'Review', matching_algorithm: 'none', match: '', case_insensitive: true })).isError).toBeFalsy();
      expect(h.paperless.calls('PATCH')[1].body).toMatchObject({ matching_algorithm: 0, match: '', is_insensitive: true });
      const edit = { id: 42, add_tags: ['New'] };
      expect((await call(c, 'update_document', edit)).isError).toBe(true);
      expect((await call(c, 'update_document', { ...edit, create_missing_metadata: true })).isError).toBeFalsy();
    } finally { await c.close(); }
  });

  it('sends multipart metadata once and preserves the task ID on timeout or ambiguous results', async () => {
    const c = await companionClient(['mcp', 'read', 'upload', 'mcpManage', 'metadata']);
    try {
      h.paperless.addStoragePath('Shelf', 9);
      const field = h.paperless.addCustomField('Code', 'string');
      const args = { file_name: 'example', text_content: 'Grüße', timeout_seconds: 1, storage_path: '9',
        archive_serial_number: 27, custom_fields: { Code: 'X' }, create_missing_metadata: true, tags: ['New'] };
      const upload = (values: Record<string, unknown>) => call(c, 'upload_document', { ...args, ...values });
      expect((await upload({ content_base64: 'VGVzdA==' })).isError).toBe(true);
      expect((await upload({ timeout_seconds: 301 })).isError).toBe(true);
      expect((await upload({ storage_path: 'Unknown' })).isError).toBe(true);
      expect(h.paperless.uploads).toHaveLength(0);
      let status = 'SUCCESS';
      h.paperless.intercept = r => r.path === '/api/tasks/' ? { status: 200, body: [{ task_id: r.query.task_id, status, related_document_ids: [43] }] } : undefined;
      expect((await upload({ wait_for_completion: true })).structuredContent).toMatchObject({ status, document_id: 43 });
      const first = h.paperless.uploads[0];
      expect(first.filename).toBe('example.txt');
      expect(h.paperless.docs.get(first.documentId)).toMatchObject({
        storage_path: 9, archive_serial_number: 27, custom_fields: [{ field: field.id, value: 'X' }],
      });
      status = 'STARTED';
      expect((await upload({ text_content: 'Second' })).structuredContent).toMatchObject({ status: 'pending', retry_upload: false });
      h.paperless.intercept = null;
      expect((await upload({ text_content: 'Third' })).structuredContent).toMatchObject({ status: 'unknown', retry_upload: false });
      expect((await upload({ text_content: 'Fourth', wait_for_completion: false })).structuredContent).toMatchObject({ status: 'forwarded' });
      expect(h.paperless.uploads).toHaveLength(4);
    } finally { await c.close(); }
  });

  it('rejects unsupported companion write fields before any partial change or upload', async () => {
    const c = await companionClient(['mcp', 'read', 'write', 'upload']);
    try {
      const title = h.paperless.docs.get(42)?.title;
      const posts = h.paperless.calls('POST').length;
      const edit = await call(c, 'update_document', { id: 42, title: 'Neuer Titel', unknown_path: 'A' });
      const upload = await call(c, 'upload_document', {
        filename: 'test.txt', content_base64: 'VGVzdA==', analyse: false, unknown_wait: true,
      });
      expect(edit.isError).toBe(true);
      expect(upload.isError).toBe(true);
      expect(h.paperless.docs.get(42)?.title).toBe(title);
      expect(h.paperless.calls('POST')).toHaveLength(posts);
    } finally {
      await c.close();
    }
  });

  it('keeps existing tags on incremental edits and refuses incomplete metadata', async () => {
    const c = await companionClient(['mcp', 'read', 'write']);
    try {
      const one = h.paperless.addTag('One');
      const two = h.paperless.addTag('Two');
      h.paperless.addDocument({ id: 43, tags: [one.id] });
      h.paperless.addDocument({ id: 44, tags: [one.id, 9999] });
      expect((await call(c, 'update_document', { id: 43, add_tags: ['Two'] })).isError).toBeFalsy();
      expect(h.paperless.docs.get(43)?.tags).toEqual([one.id, two.id]);
      expect((await call(c, 'update_document', { id: 44, remove_tags: ['One'] })).isError).toBe(true);
      expect(h.paperless.docs.get(44)?.tags).toEqual([one.id, 9999]);
    } finally {
      await c.close();
    }
  });

  it('paginates text without granting notes or file access to existing keys', async () => {
    const c = await companionClient(['mcp', 'read', 'write', 'delete']);
    try {
      expect((await call(c, 'get_document_content', { id: 42, offset: 2, max_length: 2 })).structuredContent).toMatchObject({
        content: 'cd',
        next_offset: 4,
        total_length: 6,
      });
      for (const name of [
        'list_document_notes',
        'add_document_note',
        'delete_document_note',
        'download_document',
        'get_document_thumbnail',
      ]) {
        await expect(c.callTool({ name, arguments: { id: 42, document_id: 42 } })).rejects.toThrow(/Unknown tool/);
      }
    } finally {
      await c.close();
    }
  });
  it('restarts a broken preview stream once and never returns partial bytes', async () => {
    const c = await companionClient(['mcp', 'read', 'mcpFiles']);
    try {
      let reads = 0;
      const truncated = {
        status: 200,
        body: Buffer.from('partial'),
        headers: { 'Content-Type': 'image/webp', 'Content-Length': '4096', Connection: 'close' },
      };
      h.paperless.intercept = (r) => {
        if (r.path.endsWith('/thumb/') && ++reads !== 2) return truncated;
      };
      const recovered = await call(c, 'get_document_thumbnail', { id: 42 });
      expect(recovered.content[0]).toMatchObject({ type: 'image', data: Buffer.from('THUMB-42').toString('base64') });
      expect(reads).toBe(2);
      const broken = await call(c, 'get_document_thumbnail', { id: 42 });
      expect(broken.isError).toBe(true);
      expect(reads).toBe(4);
      expect(JSON.stringify(broken)).not.toContain('partial');
      h.paperless.intercept = (r) => {
        if (r.path.endsWith('/thumb/')) {
          reads++;
          return { status: 403, body: {} };
        }
      };
      expect((await call(c, 'get_document_thumbnail', { id: 42 })).isError).toBe(true);
      expect(reads).toBe(5);
    } finally {
      await c.close();
    }
  });

  it('returns embedded originals, archive and preview, rejects non-images and oversized streams', async () => {
    const c = await companionClient(['mcp', 'read', 'mcpFiles']);
    try {
      for (const original of [true, false]) {
        expect((await call(c, 'download_document', { id: 42, original })).content[0]).toMatchObject({
          type: 'resource',
          resource: { blob: Buffer.from(original ? 'source' : 'archive').toString('base64') },
        });
      }
      expect((await call(c, 'get_document_thumbnail', { id: 42 })).content[0]).toMatchObject({
        type: 'image',
        mimeType: 'image/webp',
      });
      h.paperless.thumbContentType = 'text/html';
      expect((await call(c, 'get_document_thumbnail', { id: 42 })).isError).toBe(true);
      h.paperless.addDocument({ id: 43, archive: Buffer.alloc(25 * 1024 * 1024 + 1) });
      expect((await call(c, 'download_document', { id: 43 })).isError).toBe(true);
      expect((await call(c, 'download_document', { id: 404 })).isError).toBe(true);
    } finally {
      await c.close();
    }
  });
  it('requires write and delete separately and changes only the requested note', async () => {
    const c = await companionClient(['mcp', 'read', 'mcpNotes', 'write']);
    const args = { document_id: 42 };
    try {
      expect((await call(c, 'add_document_note', { ...args, note: '  ' })).isError).toBe(true);
      expect((await call(c, 'add_document_note', { ...args, note: ' Test ' })).structuredContent).toMatchObject({
        notes: [{ id: 1, note: 'Test' }],
      });
      await expect(c.callTool({ name: 'delete_document_note', arguments: { ...args, note_id: 1 } })).rejects.toThrow(
        /Unknown tool/,
      );
    } finally {
      await c.close();
    }
    const d = await connect(
      `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`,
      await newKey(['mcp', 'read', 'mcpNotes', 'delete']),
    );
    try {
      await expect(d.callTool({ name: 'add_document_note', arguments: { ...args, note: 'bad' } })).rejects.toThrow(
        /Unknown tool/,
      );
      expect((await call(d, 'delete_document_note', { ...args, note_id: 2 })).isError).toBe(true);
      expect((await call(d, 'list_document_notes', args)).structuredContent).toMatchObject({ notes: [{ note: 'Test' }] });
      expect((await call(d, 'delete_document_note', { ...args, note_id: 1 })).structuredContent).toMatchObject({ deleted: true });
      expect((await call(d, 'list_document_notes', args)).structuredContent).toMatchObject({ notes: [] });
    } finally {
      await d.close();
    }
  });
  it('keeps companion file and note tools unavailable without read permission', async () => {
    const c = await companionClient(['mcp', 'mcpFiles', 'mcpNotes', 'write', 'delete']);
    try {
      const names = (await c.listTools()).tools.map((tool) => tool.name);
      expect(names.filter((name) => /note|thumbnail|download|content/.test(name))).toEqual([]);
      await expect(c.callTool({ name: 'add_document_note', arguments: { document_id: 42, note: 'blocked' } })).rejects.toThrow(/Unknown tool/);
    } finally {
      await c.close();
    }
  });

  it('resolves metadata, handles partial batch results and verifies uploaded task IDs', async () => {
    const c = await companionClient(['mcp', 'read', 'write', 'mcpManage', 'metadata', 'upload', 'delete']);
    try {
      h.paperless.addStoragePath('Shelf', 9);
      expect((await call(c, 'get_instance_info')).structuredContent).toMatchObject({ statistics: { documents_total: 1 } });
      expect((await call(c, 'get_task_status', { task_id: 'sample-task' })).structuredContent).toEqual({
        task_id: 'sample-task',
        result:'Processing completed',
        status: 'SUCCESS',
        document_id: 42,
      });
      expect((await call(c, 'get_task_status', { task_id: 'new-task' })).structuredContent).toEqual({
        task_id: 'new-task',
        result:'Processing completed',
        status: 'SUCCESS',
        document_id: 43,
        document_ids: [43],
      });
      expect((await call(c, 'get_task_status', { task_id: 'different' })).isError).toBe(true);
      const kind = 'tags';
      const created = await call(c, 'create_metadata', { kind, name: 'Review' });
      expect(created.structuredContent).toMatchObject({ created: { name: 'Review' } });
      expect(
        (await call(c, 'update_metadata', { kind, item: 'Review', new_name: 'Checked', color: '#abcdef' })).structuredContent,
      ).toMatchObject({ updated: { name: 'Checked', color: '#abcdef' } });
      expect((await call(c, 'update_metadata', { kind, item: 'Checked', parent_tag: 'Checked' })).isError).toBe(true);
      expect((await call(c, 'list_metadata', { kind, name_contains: 'CHECK' })).structuredContent).toMatchObject({ count: 1 });
      const edit = { document_ids: [42, 999], action: 'modify_tags', add_tags: ['Checked'] };
      expect((await call(c, 'bulk_edit_documents', edit)).structuredContent).toMatchObject({
        complete: false,
        results: [
          { document_id: 42, ok: true },
          { document_id: 999, ok: false },
        ],
      });
      expect((await call(c, 'bulk_edit_documents', { ...edit, document_ids: [42, 42] })).isError).toBe(true);
      expect(
        (await call(c, 'bulk_edit_documents', { document_ids: [42], action: 'set_storage_path', value: 'Shelf' }))
          .structuredContent,
      ).toMatchObject({ complete: true });
      expect(h.paperless.docs.get(42)?.storage_path).toBe(9);
      expect((await call(c, 'delete_metadata', { kind, item: 'Checked' })).isError).toBe(true);
      expect((await call(c, 'delete_metadata', { kind, item: 'Checked', confirm: true })).structuredContent).toMatchObject({
        deleted: true,
      });
    } finally {
      await c.close();
    }
  });

  it('does not silently grant management tools to existing keys', async () => {
    const c = await companionClient(['mcp', 'read', 'write', 'upload', 'metadata', 'delete']);
    try {
      for (const name of ['create_metadata', 'update_metadata', 'delete_metadata', 'bulk_edit_documents', 'get_task_status']) {
        await expect(c.callTool({ name, arguments: {} })).rejects.toThrow(/Unknown tool/);
      }
    } finally {
      await c.close();
    }
  });
});
