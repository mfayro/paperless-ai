import { checkDuplicates, uploadCandidate } from '../processing/duplicates.js';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { canEdit, hasScope } from '../access/scope.js';
import type { ArchiveDocument, DocumentPatch } from '../backend/types.js';
import { applyPlannedUpdate, convertCustomFieldValue, planManualUpdate } from '../processing/applier.js';
import { taskStatus } from './companion.js';
import type { ToolContext } from './tools.js';

const label = z.string().trim().min(1).max(256);
const labels = z.array(label).max(200);
const id = z.number().int().positive();
const common = {
  title: z.string().trim().min(1).max(512).optional(),
  created: z.iso.date().optional(),
  tags: labels.optional(),
  correspondent: label.optional(),
  document_type: label.optional(),
  storage_path_template: z.string().trim().min(1).max(1024).optional(),
  storage_path: label.optional().describe('Existing storage path name or ID'),
  archive_serial_number: z.number().int().nonnegative().optional(),
  custom_fields: z
    .record(label, z.union([z.string().max(10000), z.number(), z.boolean(), z.array(id).min(1).max(100), z.null()]))
    .optional(),
  create_missing_metadata: z
    .boolean()
    .default(false)
    .describe('Create missing labels only with metadata and mcpManage permissions'),
};
export const editInput = z.strictObject({
  ...common,
  id,
  correspondent: common.correspondent.nullable(),
  document_type: common.document_type.nullable(),
  archive_serial_number: common.archive_serial_number.nullable(),
  add_tags: labels.optional(),
  remove_tags: labels.optional(),
  remove_custom_fields: labels.optional(),
  clear: z
    .array(z.enum(['correspondent', 'document_type', 'storage_path', 'archive_serial_number', 'tags', 'custom_fields']))
    .max(6)
    .optional(),
});
const review = {
  reviewed_against: id.optional().describe('Only after explicit user review: ID of the matching document to keep alongside this revised copy. Never overrides identical bytes.'),
};
export const uploadInput = z.strictObject({
  ...common,
  ...review,
  filename: label.optional(),
  file_name: label.optional(),
  text_content: z.string().min(1).optional(),
  content_base64: z.string().min(4).optional(),
  wait_for_completion: z.boolean().optional().describe('Requires read and mcpManage. Keep the task ID on timeout.'),
  timeout_seconds: id.max(300).default(90),
  analyse: z.boolean().optional(),
});
type Fields = z.output<typeof editInput>;
type Ref = { id: number; name: string };

function find<T extends Ref>(rows: T[], value: string) {
  const found = rows.filter((r) => String(r.id) === value || r.name.toLowerCase() === value.toLowerCase());
  if (found.length > 1) throw new Error();
  return found[0];
}

async function prepare(t: ToolContext, a: Omit<Fields, 'id'>, doc?: ArchiveDocument) {
  const patch: DocumentPatch = {};
  const clear = new Set(a.clear);
  for (const key of clear) {
    if (
      a[key] !== undefined ||
      (key === 'tags' && (a.add_tags || a.remove_tags)) ||
      (key === 'custom_fields' && a.remove_custom_fields)
    )
      throw new Error();
    if (key === 'custom_fields') patch.custom_fields = [];
    else if (key === 'tags') patch.tags = [];
    else patch[key] = null;
  }
  if (a.archive_serial_number !== undefined) patch.archive_serial_number = a.archive_serial_number;
  if (a.custom_fields || a.remove_custom_fields) {
    if (!doc && Object.values(a.custom_fields ?? {}).some((v) => v === null || v === '')) throw new Error();
    const fields = new Map((doc?.custom_fields ?? []).map((f) => [f.field, f.value]));
    const defs = (await t.ctx.metadata().snapshot()).customFields;
    const seen = new Set<number>();
    const entries: [string, unknown][] = [...Object.entries(a.custom_fields ?? {})];
    for (const name of a.remove_custom_fields ?? []) entries.push([name, null]);
    for (const [name, raw] of entries) {
      const field = find(defs, name);
      if (!field || seen.has(field.id)) throw new Error();
      seen.add(field.id);
      if (raw === null || raw === '') {
        fields.delete(field.id);
        continue;
      }
      if (field.data_type === 'documentlink') {
        const ids = z
          .array(id)
          .min(1)
          .max(100)
          .parse(Array.isArray(raw) ? raw : [raw]);
        if (!hasScope(t.scope, 'read') || ids.includes(doc?.id ?? 0) || new Set(ids).size !== ids.length) throw new Error();
        for (const target of ids) await t.ctx.backend(t.scope).getDocument(target);
        fields.set(field.id, ids);
        continue;
      }
      if (Array.isArray(raw)) throw new Error();
      // The AI suggestion converter normalizes whitespace and rounds. Preserve manual input.
      if (field.data_type === 'string') {
        if (String(raw).length > 128) throw new Error();
        fields.set(field.id, String(raw));
        continue;
      }
      if (field.data_type === 'integer') {
        if (!/^[+-]?\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) throw new Error();
        fields.set(field.id, Number(raw));
        continue;
      }
      let value = String(raw);
      if (field.data_type === 'select') {
        const matches = (field.extra_data?.select_options ?? []).filter((o) =>
          typeof o === 'string' ? o === value : o.id === value || o.label.toLowerCase() === value.toLowerCase(),
        );
        if (matches.length !== 1) throw new Error();
        value = typeof matches[0] === 'string' ? matches[0] : matches[0].label;
      }
      const converted = convertCustomFieldValue(field, value);
      if (converted === undefined) throw new Error();
      fields.set(field.id, converted);
    }
    patch.custom_fields = [...fields].map(([field, value]) => ({ field, value }));
  }
  const api = t.ctx.paperless();
  const canCreate = a.create_missing_metadata && hasScope(t.scope, 'metadata') && hasScope(t.scope, 'mcpManage');
  // Resolve every reference before creating any missing labels. The API has no multi-request transaction.
  const pending: (() => Promise<void>)[] = [];
  function ref(rows: Ref[], kind: string, name: string, create = true) {
    const item = find(rows, name);
    if (item) return item;
    if (!create || !canCreate || /^\d+$/.test(name)) throw new Error();
    const target = { name, id: 0 };
    rows.push(target);
    pending.push(async () => {
      const result = await api.req<Ref>('/' + kind + '/', { method: 'POST', body: { name }, signal: t.signal });
      t.ctx.metadata().invalidate();
      target.id = id.parse(result.id);
    });
    return target;
  }
  if (a.storage_path_template && !a.storage_path) throw new Error();
  if (a.storage_path) {
    const path = find(await api.listAll<Ref>('/storage_paths/'), a.storage_path);
    if (path && !a.storage_path_template) patch.storage_path = path.id;
    else if (!path && canCreate && a.storage_path_template && !/^\d+$/.test(a.storage_path)) {
      pending.push(async () => {
        const created = await api.req<Ref>('/storage_paths/', {
          method: 'POST',
          signal: t.signal,
          body: { name: a.storage_path, path: a.storage_path_template },
        });
        patch.storage_path = id.parse(created.id);
      });
    } else throw new Error();
  }
  const links: Partial<Record<'correspondent' | 'document_type', Ref>> = {};
  for (const k of ['correspondent', 'document_type'] as const) {
    const v = a[k];
    if (v === null) patch[k] = null;
    else if (v) links[k] = ref(await api.listAll<Ref>('/' + k + 's/'), k + 's', v);
  }
  let tags: Ref[] | undefined;
  if (a.tags || a.add_tags || a.remove_tags) {
    const rows = await api.listAll<Ref>('/tags/');
    const remove = (a.remove_tags ?? []).map((name) => ref(rows, 'tags', name, false).id);
    const add = (a.add_tags ?? []).map((name) => ref(rows, 'tags', name));
    if (add.some((r) => remove.includes(r.id))) throw new Error();
    const current = a.tags
      ? a.tags.map((name) => ref(rows, 'tags', name))
      : (doc?.tags ?? []).map((n) => {
          const tag = rows.find((r) => r.id === n);
          if (!tag) throw new Error();
          return tag;
        });
    tags = [...current, ...add].filter((r) => !remove.includes(r.id));
  }
  for (const create of pending) await create();
  if (tags) patch.tags = [...new Set(tags.map((r) => r.id))];
  if (links.correspondent) patch.correspondent = links.correspondent.id;
  if (links.document_type) patch.document_type = links.document_type.id;
  return patch;
}

export async function editCompanion(a: Fields, t: ToolContext) {
  const doc = await t.ctx.backend(t.scope).getDocument(a.id);
  if (!canEdit(t.scope, doc.library_id)) throw new Error();
  const plan = await planManualUpdate(t.ctx, doc, { title: a.title, created: a.created });
  if (plan.notes.length) throw new Error();
  Object.assign(plan.patch, await prepare(t, a, doc));
  const changed = Object.keys(plan.patch);
  const updated = changed.length
    ? await applyPlannedUpdate(t.ctx, doc, plan, { source: 'edit', origin: t.origin, scope: t.scope, requireAllFields: true })
    : doc;
  return { changed, updated };
}

type UploadFile = Pick<z.output<typeof uploadInput>, 'file_name' | 'filename' | 'text_content' | 'content_base64'>;

function decodeUpload(a: UploadFile, maxBytes: number) {
  if (!!a.filename === !!a.file_name || !!a.text_content === !!a.content_base64) throw new Error();
  let name = a.file_name ?? a.filename!;
  if (/[/\\]/.test(name) || /\p{Cc}/u.test(name)) throw new Error();
  if (a.text_content && !/\.txt$/i.test(name)) name += '.txt';
  if (name.length > 255) throw new Error();
  const encoded = a.content_base64?.replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
  const data = encoded ? Buffer.from(encoded, 'base64') : Buffer.from(a.text_content ?? '', 'utf8');
  if (
    !data.length ||
    (encoded && !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) ||
    data.length > maxBytes ||
    (encoded && data.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, ''))
  )
    throw new Error();
  return { name, data };
}

async function submitUpload(
  a: UploadFile & Pick<Fields, 'title' | 'created'>,
  { name, data }: ReturnType<typeof decodeUpload>,
  fields: DocumentPatch,
  t: ToolContext,
) {
  const form = new FormData();
  form.append(
    'document',
    new Blob([new Uint8Array(data)], { type: a.text_content ? 'text/plain' : 'application/octet-stream' }),
    name,
  );
  if (a.title) form.append('title', a.title);
  if (a.created) form.append('created', a.created);
  for (const key of ['archive_serial_number', 'storage_path', 'correspondent', 'document_type'] as const) {
    if (fields[key] != null) form.append(key, String(fields[key]));
  }
  for (const tag of fields.tags ?? []) form.append('tags', String(tag));
  if (fields.custom_fields?.length)
    form.append('custom_fields', JSON.stringify(Object.fromEntries(fields.custom_fields.map((f) => [f.field, f.value]))));
  const raw = await t.ctx
    .paperless()
    .req<unknown>('/documents/post_document/', { method: 'POST', body: form, signal: t.signal, timeoutMs: 300000 });
  return typeof raw === 'string' ? label.parse(raw) : z.object({ task_id: label }).parse(raw).task_id;
}

export async function uploadCompanion(a: z.output<typeof uploadInput>, t: ToolContext) {
  const file = decodeUpload(a, t.ctx.cfg.archive.builtin.maxUploadMb * 1024 * 1024);
  const wait = a.wait_for_completion ?? !!a.file_name;
  if (wait && (!hasScope(t.scope, 'read') || !hasScope(t.scope, 'mcpManage'))) throw new Error();
  if (!hasScope(t.scope, 'read')) throw new Error();
  const [check] = await checkDuplicates(t.ctx, [await uploadCandidate(file)], t.signal);
  const match = check.match;
  if (match && (match.reason === 'identical_file' || match.existing_id !== a.reviewed_against))
    return { status: match.reason === 'identical_file' ? 'duplicate' : 'review_required', ...match, retry_upload: false };
  if (a.reviewed_against && a.reviewed_against !== match?.existing_id) throw new Error();
  const coverage = check.coverage;
  const task_id = await submitUpload(a, file, await prepare(t, a), t);
  if (!wait) return { status: 'forwarded', task_id, coverage };
  const deadline = Date.now() + a.timeout_seconds * 1000;
  while (Date.now() < deadline && !t.signal?.aborted) {
    try {
      const state = await taskStatus(t, task_id, t.signal, Math.max(1, deadline - Date.now()));
      if (['SUCCESS', 'FAILURE', 'REVOKED', 'FAILED'].includes(state.status)) return { ...state, coverage };
    } catch {
      return { task_id, coverage, status: 'unknown', retry_upload: false };
    }
    await delay(Math.min(1000, Math.max(0, deadline - Date.now())), undefined, { signal: t.signal }).catch(() => {});
  }
  return { status: 'pending', coverage, task_id, retry_upload: false };
}

export const uploadsInput = z.strictObject({
  files: z.array(z.strictObject({
    ...common,
    ...review,
    file_name: label.describe('Filename with extension, without directories.'),
    text_content: z.string().min(1).optional().describe('Plain text for a .txt file. Omit content_base64.'),
    content_base64: z.string().min(4).optional().describe('One encoded file. Omit text_content.'),
  })).min(1).max(10).describe('1–10 distinct files, each with its own metadata. The upload size limit applies to the whole batch.'),
  wait_for_completion: z.boolean().default(false).describe('Poll all submitted tasks after forwarding. Otherwise check each task_id via get_task_status.'),
  timeout_seconds: id.max(300).default(30).describe('Shared polling budget in seconds after submission, not per file.'),
});

type BatchResult = {
  index: number;
  file_name: string;
  status: 'pending' | 'success' | 'failed' | 'unknown' | 'not_sent' | 'duplicate' | 'review_required';
  task_id?: string;
  document_id?: number;
  document_ids?: number[];
  coverage?: Awaited<ReturnType<typeof checkDuplicates>>[number]['coverage'];
  existing_id?: number;
  previous_index?: number;
  reason?: 'identical_file' | 'same_text' | 'similar_text' | 'review_mismatch' | 'metadata' | 'cancelled' | 'submission_unconfirmed' | 'status_unavailable' | 'processing_failed';
  retry_upload: false;
};

async function pollBatch(results: BatchResult[], t: ToolContext, seconds: number) {
  const deadline = Date.now() + seconds * 1000;
  while (results.some(r => r.status === 'pending')) {
    for (const r of results) {
      if (r.status !== 'pending' || !r.task_id) continue;
      const left = deadline - Date.now();
      if (left <= 0 || t.signal?.aborted) return;
      try {
        const state = await taskStatus(t, r.task_id, t.signal, Math.min(10000, left));
        if (state.status === 'SUCCESS') {
          r.status = 'success';
          if (state.document_id) r.document_id = state.document_id;
          if (state.document_ids) r.document_ids = state.document_ids;
        } else if (['FAILURE', 'FAILED', 'REVOKED'].includes(state.status)) {
          r.status = 'failed';
          r.reason = 'processing_failed';
        }
      } catch {
        r.status = 'unknown';
        r.reason = 'status_unavailable';
      }
    }
    if (!results.some(r => r.status === 'pending')) return;
    if (t.signal?.aborted || Date.now() >= deadline) return;
    await delay(Math.min(1000, deadline - Date.now()), undefined, { signal: t.signal }).catch(() => {});
  }
}

export async function uploadBatch(a: z.output<typeof uploadsInput>, t: ToolContext) {
  // Validate bytes and duplicates before any write, including optional metadata creation.
  const limit = t.ctx.cfg.archive.builtin.maxUploadMb * 1024 * 1024;
  const decoded: ReturnType<typeof decodeUpload>[] = [];
  let total = 0;
  for (const [index, file] of a.files.entries()) {
    let entry;
    try {
      entry = decodeUpload(file, limit);
    } catch {
      return { complete: false, submitted: 0, index, error: 'Invalid filename, size or content. Supply exactly one of text_content and content_base64.' };
    }
    total += entry.data.length;
    if (total > limit) return { complete: false, submitted: 0, index, error: 'Batch exceeds the upload size limit.' };
    if (decoded.some(other => other.data.equals(entry.data)))
      return { complete: false, submitted: 0, index, error: 'Duplicate content in this batch.' };
    decoded.push(entry);
  }

  const candidates = [];
  for (const file of decoded) candidates.push(await uploadCandidate(file));
  const checks = await checkDuplicates(t.ctx, candidates, t.signal);
  const sent: number[] = [];
  // Serial submissions avoid racing label creation. Paperless processes the tasks independently.
  const results: BatchResult[] = [];
  for (const [index, file] of a.files.entries()) {
    const r: BatchResult = { index, file_name: decoded[index].name, status: 'not_sent', retry_upload: false };
    results.push(r);
    if (t.signal?.aborted) {
      r.reason = 'cancelled';
      continue;
    }
    const check = checks[index];
    r.coverage = check.coverage;
    const match = check.match;
    if (match && (match.reason === 'identical_file' || match.existing_id !== file.reviewed_against)) {
      Object.assign(r, match);
      r.status = match.reason === 'identical_file' ? 'duplicate' : 'review_required';
      continue;
    }
    if (file.reviewed_against && file.reviewed_against !== match?.existing_id) {
      r.reason = 'review_mismatch';
      continue;
    }
    const earlier = check.againstEarlier(sent);
    if (earlier) {
      Object.assign(r, earlier);
      r.status = 'review_required';
      continue;
    }
    let fields;
    try {
      fields = await prepare(t, file);
    } catch {
      r.reason = 'metadata';
      continue;
    }
    if (t.signal?.aborted) {
      r.reason = 'cancelled';
      continue;
    }
    try {
      sent.push(index);
      r.task_id = await submitUpload(file, decoded[index], fields, t);
      r.status = 'pending';
    } catch {
      // A lost response does not imply the server rejected the upload.
      r.status = 'unknown';
      r.reason = 'submission_unconfirmed';
    }
  }
  if (a.wait_for_completion) await pollBatch(results, t, a.timeout_seconds);
  const counts = { success: 0, pending: 0, failed: 0, unknown: 0, not_sent: 0, duplicate: 0, review_required: 0 };
  for (const r of results) counts[r.status]++;
  return {
    complete: counts.success === results.length,
    submitted: results.filter(r => r.task_id).length,
    counts,
    results,
  };
}
