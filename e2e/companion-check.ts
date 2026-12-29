/** Only run against a fresh disposable fixture. The URL and one-time credentials are created by its launcher. */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarness } from '../test/helpers/appHarness.js';
import { makePdf } from '../test/helpers/pdf.js';

assert(!process.env.DISPOSABLE_OAUTH || ['1', 'embedded'].includes(process.env.DISPOSABLE_OAUTH));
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
  const grant = h.ctx.repos.apiKeys.create(h.ctx.repos.users.byUsername('admin')!.id, {
    name: 'disposable',
    scopes: [
      'mcp',
      'read',
      'write',
      'metadata',
      'mcpFiles',
      'mcpNotes',
      'mcpManage',
      'upload',
      ...(process.env.DISPOSABLE_DELETE === '1' ? ['delete' as const] : []),
    ],
  });
  const fixture = process.env.DISPOSABLE_OAUTH === 'embedded' ? './oauth/embedded.mjs' : './oauth/fixture.mjs';
  const session = process.env.DISPOSABLE_OAUTH ? await (await import(fixture)).connect(h, grant, new URL(url).hostname) : null;
  try {
    let sequence = 0;
    async function call(name: string, args: Record<string, unknown> = {}) {
      const payload = { jsonrpc: '2.0', id: ++sequence, method: 'tools/call', params: { name, arguments: args } };
      const r = session
        ? await session.invoke(payload)
        : await h.inject({
            method: 'POST',
            url: '/mcp',
            headers: { authorization: 'Bearer ' + grant.key },
            payload,
          });
      const response = r.json();
      assert.equal(response.id, payload.id);
      assert(!response.error, 'RPC error ' + response.error?.code + ' for ' + name);
      const result = response.result;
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
      if (attempt % 10 === 0)
        console.log(
          'Task state',
          ['PENDING', 'STARTED', 'SUCCESS', 'FAILURE', 'REVOKED'].includes(state?.status) ? state.status : 'unavailable',
        );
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
    if (process.env.DISPOSABLE_LONG_TOKEN === '1') {
      const expected = (await call('get_document_thumbnail', { id })).content[0];
      assert(expected.data && expected.mimeType.startsWith('image/'));
      for (let i = 0; i < 12; i++) {
        await Promise.all(Array.from({ length: 4 }, async (): Promise<void> => {
          assert.deepEqual((await call('get_document_thumbnail', { id })).content[0], expected);
        }));
      }
      console.log('48 concurrent thumbnail reads passed');
    }
    const posted = await call('add_document_note', { document_id: id, note: 'Synthetic review' });
    assert.equal(posted.structuredContent.notes[0].note, 'Synthetic review');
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

    await call('create_metadata', { kind: 'custom_fields', name: 'Code', data_type: 'string' });
    await call('create_metadata', {
      kind: 'custom_fields',
      name: 'Stage',
      data_type: 'select',
      select_options: ['Open', 'Done'],
    });
    const options = async () => {
      const fields = await h.ctx
        .paperless()
        .listAll<{ name: string; extra_data: { select_options: { id: string; label: string }[] } }>('/custom_fields/');
      return fields.find((f) => f.name === 'Stage')!.extra_data.select_options;
    };
    const initial = await options();
    assert(initial[0].id && initial[0].label === 'Open');
    await call('update_metadata', { kind: 'custom_fields', item: 'Stage', select_options: ['Open', 'Done', 'Archived'] });
    const expanded = await options();
    assert(expanded.length === 3 && expanded[0].id === initial[0].id && expanded[2].id);
    console.log('Select option identity passed');
    await call('create_metadata', {
      kind,
      name: 'Marker',
      matching_algorithm: 'exact',
      match: 'Example',
      case_insensitive: false,
    });
    const marker = async () =>
      (
        await h.ctx
          .paperless()
          .listAll<{ name: string; matching_algorithm: number; is_insensitive: boolean; match: string }>('/tags/')
      ).find((t) => t.name === 'Marker')!;
    const before = await marker();
    assert(before.matching_algorithm === 3 && !before.is_insensitive && before.match === 'Example');
    await call('update_metadata', { kind, item: 'Marker', matching_algorithm: 'none', match: '', case_insensitive: true });
    const after = await marker();
    assert(after.matching_algorithm === 0 && after.is_insensitive && after.match === '');
    console.log('Matching rule read-back passed');
    const second = await call('upload_document', {
      file_name: 'second.txt',
      text_content: 'Second disposable document 318. Synthetic plain text for testing.',
      title: 'second',
      archive_serial_number: 27,
      storage_path: 'Shelf',
      tags: ['Created'],
      correspondent: 'Example sender',
      document_type: 'Example type',
      create_missing_metadata: true,
      custom_fields: { Code: 'Initial' },
      wait_for_completion: true,
      timeout_seconds: 100,
      analyse: false,
    });
    const secondId = second.structuredContent.document_id;
    assert(second.structuredContent.status === 'SUCCESS' && secondId && secondId !== id);
    assert.equal(second.structuredContent.document.storage_path, 'Shelf');
    assert.equal(second.structuredContent.file_name, 'second.txt');
    const exact = await call('search_documents', {
      query_mode: 'paperless',
      query: 'title:second',
      page_size: 100,
      sort: 'correspondent',
    });
    assert(exact.structuredContent.documents.some((item: { id: number }) => item.id === secondId));
    const details = (await call('get_document', { id: secondId })).structuredContent;
    assert.equal(details.storage_path, 'Shelf');
    assert.equal(details.storage_path_id, second.structuredContent.document.storage_path_id);
    const page = (await call('search_documents', { page_size: 100, sort: '-page_count', storage_path: 'Shelf' }))
      .structuredContent;
    assert(page.documents.some((d: { id: number; storage_path: string }) => d.id === secondId && d.storage_path === 'Shelf'));
    assert.equal((await call('list_metadata', { kind: 'storage_paths' })).structuredContent.items[0].path, 'shelf');
    console.log('Fresh note, path and upload details passed');
    const readBack = () => h.ctx.paperless().getDocument(secondId);
    const created = await readBack();
    assert(created.archive_serial_number === 27 && created.storage_path && created.correspondent && created.document_type);
    assert(created.tags.length === 1 && created.custom_fields?.some((f) => f.value === 'Initial'));
    console.log('Completed text upload with metadata passed');
    await call('update_document', { id: secondId, title: 'Reviewed', add_tags: ['Checked'], custom_fields: { Code: 'Changed' } });
    const reviewed = await readBack();
    assert(
      reviewed.title === 'Reviewed' && reviewed.tags.length === 2 && reviewed.custom_fields?.some((f) => f.value === 'Changed'),
    );
    await call('update_document', {
      id: secondId,
      clear: ['storage_path', 'correspondent', 'document_type', 'archive_serial_number'],
      remove_custom_fields: ['Code'],
    });
    const cleared = await readBack();
    assert(
      cleared.storage_path === null &&
        cleared.correspondent === null &&
        cleared.document_type === null &&
        cleared.archive_serial_number === null,
    );
    assert(cleared.custom_fields?.length === 0 && cleared.tags.length === 2);
    console.log('Update and selective clearing passed');

    await call('create_metadata', { kind: 'custom_fields', name: 'Reference', data_type: 'documentlink' });
    await call('update_document', { id: secondId, custom_fields: { Reference: [id] } });
    assert((await readBack()).custom_fields?.some((f) => Array.isArray(f.value) && f.value.includes(id)));
    const batchCreate = await call('bulk_edit_documents', {
      action: 'add_tags',
      document_ids: [id, secondId],
      add_tags: ['New batch'],
      create_missing_metadata: true,
    });
    assert(batchCreate.structuredContent.complete);
    const pathCreate = await call('bulk_edit_documents', {
      action: 'set_storage_path',
      document_ids: [id, secondId],
      value: 'New shelf',
      storage_path_template: 'new-shelf',
      create_missing_metadata: true,
    });
    assert(pathCreate.structuredContent.complete);
    assert.equal((await call('get_document', { id: secondId })).structuredContent.storage_path, 'New shelf');
    console.log('Document links, batch creation and path template passed');

    const readerPassword = process.env.FIXTURE_READER_PASSWORD;
    assert(readerPassword && /^[0-9a-f]{48}$/.test(readerPassword));
    const readerToken = await login('reader', readerPassword);
    const reader = await createHarness({ config: { paperless: { url, token: readerToken } } });
    try {
      await reader.login();
      const connection = await reader.ctx
        .paperless()
        .connect()
        .catch(() => null);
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
    const job = await call('bulk_edit_documents', { action: 'reprocess', document_ids: [id], confirm: true });
    assert(job.structuredContent.accepted);
    if (job.structuredContent.task_id) {
      let complete = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        await delay(1000);
        const status = await call('get_task_status', { task_id: job.structuredContent.task_id });
        if (status.structuredContent.status === 'SUCCESS') {
          complete = true;
          break;
        }
      }
      assert(complete, 'Reprocessing did not finish in time');
    }
    console.log('Reprocessing accepted');
    if (process.env.DISPOSABLE_DELETE === '1') {
      assert(session);
      await call('delete_document_note', { document_id: id, note_id: notes[0].id });
      assert.equal((await call('list_document_notes', { document_id: id })).structuredContent.notes.length, 0);
      await call('delete_metadata', { kind: 'tags', item: 'New batch', confirm: true });
      const removed = await call('bulk_edit_documents', { action: 'delete', document_ids: [secondId], confirm: true });
      assert(removed.structuredContent.complete);
      assert.equal((await call('search_documents', {})).structuredContent.total, 1);
      console.log('Disposable opt-in delete grant and read-back passed');
    }
  } finally {
    await session?.close();
  }
} finally {
  await h.close();
}
