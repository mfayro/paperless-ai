/** Only run inside the disposable CI job. The URL and one-time credentials are created by its launcher. */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarness } from '../test/helpers/appHarness.js';
import { makePdf } from '../test/helpers/pdf.js';

const port = process.env.DISPOSABLE_NGX_PORT;
const password = process.env.PAPERLESS_ADMIN_PASSWORD;
assert(port && /^\d+$/.test(port) && password && /^[0-9a-f]{48}$/.test(password));
const url = 'http://127.0.0.1:' + port;
async function login(username: string, password: string) {
  const response = await fetch(url + '/api/token/', {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert(response.ok, 'Synthetic login failed: ' + response.status);
  const { token } = (await response.json()) as { token: string };
  assert(token);
  return token;
}
const token = await login('fixture', password);
const h = await createHarness({ config: { paperless: { url, token } } });
try {
  await h.login();
  const { key } = h.ctx.repos.apiKeys.create(h.ctx.repos.users.byUsername('admin')!.id, {
    name: 'disposable',
    scopes: ['mcp', 'read', 'write', 'metadata', 'mcpFiles', 'mcpNotes', 'mcpManage', 'upload'],
  });
  async function call(name: string, args: Record<string, unknown> = {}) {
    const r = await h.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer ' + key },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    const result = r.json().result;
    assert(r.statusCode === 200 && result && !result.isError, 'Tool failed: ' + name);
    return result;
  }
  const info = await call('get_instance_info');
  assert(info.structuredContent.statistics.documents_total === 0, 'Expected empty archive');
  const pdf = makePdf([['Synthetic invoice 317 for integration testing only.', 'Example document for a disposable database.']]);
  const upload = await call('upload_document', {
    filename: 'fixture.pdf',
    content_base64: pdf.toString('base64'),
    analyse: false,
  });
  const task_id = upload.structuredContent.task_id;
  assert(task_id, 'Missing task ID');
  let id: number | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    await delay(2000);
    const task = await call('get_task_status', { task_id }).catch(() => null);
    const state = task?.structuredContent;
    if (attempt % 10 === 0) console.log('Task state', ['PENDING', 'STARTED', 'SUCCESS', 'FAILURE', 'REVOKED'].includes(state?.status) ? state.status : 'unavailable');
    assert(state?.status !== 'FAILURE', 'Disposable ingestion failed');
    if (state?.status === 'SUCCESS' && state.document_id) {
      id = state.document_id;
      break;
    }
  }
  assert(id, 'No completed task');
  console.log('Synthetic upload and task lookup passed');
  const download = await call('download_document', { id, original: true });
  assert(download.content[0].resource.blob === pdf.toString('base64'), 'Original differs');
  assert((await call('get_document_thumbnail', { id })).content[0].type === 'image');
  assert((await call('get_document_content', { id })).structuredContent.content.includes('317'));
  assert.equal((await call('search_documents', { page: 1, page_size: 1 })).structuredContent.total, 1);
  assert.equal((await call('search_documents', { inbox_only: true })).structuredContent.total, 0);
  console.log('Original, thumbnail, text and inbox exclusion passed');
  await call('add_document_note', { document_id: id, note: 'Synthetic review' });
  const notes = (await call('list_document_notes', { document_id: id })).structuredContent.notes;
  assert(notes.length === 1 && notes[0].note === 'Synthetic review' && notes[0].user);
  const kind = 'tags';
  await call('create_metadata', { kind, name: 'Review' });
  await call('update_metadata', { kind, item: 'Review', new_name: 'Checked', color: '#abcdef' });
  const rows = (await call('list_metadata', { kind, name_contains: 'Checked' })).structuredContent.items;
  assert(rows.length === 1 && rows[0].name === 'Checked');
  const batch = await call('bulk_edit_documents', { action: 'modify_tags', document_ids: [id], add_tags: ['Checked'] });
  assert(batch.structuredContent.complete);
  assert((await h.ctx.paperless().getDocument(id)).tags.includes(rows[0].id));
  console.log('Note attribution, labels and batch read-back passed');
  assert.equal((await call('search_documents', { any_tags: ['Checked'] })).structuredContent.total, 1);
  assert.equal((await call('search_documents', { exclude_tags: ['Checked'] })).structuredContent.total, 0);
  await call('create_metadata', { kind: 'storage_paths', name: 'Shelf', path: 'shelf' });
  const moved = await call('bulk_edit_documents', { action: 'set_storage_path', document_ids: [id], value: 'Shelf' });
  assert(moved.structuredContent.complete);
  assert.equal((await call('search_documents', { storage_path: 'Shelf' })).structuredContent.total, 1);

  const readerPassword = process.env.FIXTURE_READER_PASSWORD;
  assert(readerPassword && /^[0-9a-f]{48}$/.test(readerPassword));
  const readerToken = await login('reader', readerPassword);
  const reader = await createHarness({ config: { paperless: { url, token: readerToken } } });
  try {
    await reader.login();
    const connection = await reader.ctx.paperless().connect().catch(() => null);
    assert(connection && !connection.user.isSuperuser && connection.user.username === 'reader', 'Reader negotiation failed');
    // Give the MCP key more rights than the underlying account to check both boundaries independently.
    const grant = reader.ctx.repos.apiKeys.create(reader.ctx.repos.users.byUsername('admin')!.id, {
      name: 'restricted backend',
      scopes: ['mcp', 'read', 'write', 'mcpFiles', 'mcpNotes'],
    });
    async function check(name: string, args: Record<string, unknown>, denied: boolean) {
      const r = await reader.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: 'Bearer ' + grant.key },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      });
      const result = r.json().result;
      assert(r.statusCode === 200 && result && Boolean(result.isError) === denied, 'Unexpected reader result: ' + name);
    }
    const setOwner = (owner: number | null) =>
      h.ctx.paperless().req('/documents/' + id + '/', { method: 'PATCH', body: { owner } });
    await setOwner(null);
    await check('get_document_content', { id }, false);
    await check('download_document', { id, original: true }, false);
    await check('add_document_note', { document_id: id, note: 'Denied' }, true);
    assert.equal((await call('list_document_notes', { document_id: id })).structuredContent.notes.length, 1);
    const users = await h.ctx.paperless().listAll<{ id: number; username: string }>('/users/');
    const admin = users.find((user) => user.username === 'fixture');
    assert(admin);
    await setOwner(admin.id);
    await check('get_document_content', { id }, true);
    await check('download_document', { id, original: true }, true);
    await check('list_document_notes', { document_id: id }, true);
    console.log('Restricted reader and owner isolation passed');
  } finally {
    await reader.close();
  }
} finally {
  await h.close();
}
