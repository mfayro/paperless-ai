import { z } from 'zod';
import { hasScope, type ApiScope } from '../access/scope.js';
import type { ToolDef, ToolContext } from './tools.js';
import { applyPlannedUpdate, planManualUpdate } from '../processing/applier.js';

const id = z.number().int().positive();
const label = z.string().trim().min(1).max(256);
const kind = z.enum(['tags', 'correspondents', 'document_types', 'storage_paths', 'custom_fields']);
type Kind = z.infer<typeof kind>;
const algorithm = z.enum(['none', 'any', 'all', 'exact', 'regex', 'fuzzy', 'auto']);
const options = z.array(z.union([z.string(), z.object({ id: z.string().optional(), label: z.string() }).passthrough()]));
const row = z.object({
  id,
  name: z.string(),
  color: z.string().nullish(),
  parent: id.nullish(),
  is_inbox_tag: z.boolean().nullish(),
  document_count: z.number().nullish(),
  data_type: z.string().optional(),
  extra_data: z.object({ select_options: options.optional() }).passthrough().nullish(),
  matching_algorithm: z.number().nullish(),
  match: z.string().nullish(),
  is_insensitive: z.boolean().nullish(),
});
type Item = z.infer<typeof row>;
const changes = {
  matching_algorithm: algorithm.optional(),
  match: z.string().max(4096).optional(),
  case_insensitive: z.boolean().optional(),
  select_options: z.array(label).min(1).max(500).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .optional(),
  parent_tag: label.optional(),
  is_inbox_tag: z.boolean().optional(),
  path: z.string().trim().min(1).max(1024).optional(),
};

type Changes = z.output<z.ZodObject<typeof changes>>;
async function items(t: ToolContext, k: Kind) {
  return row.array().parse(await t.ctx.paperless().listAll('/' + k + '/'));
}
function resolve(rows: Item[], value: string) {
  const matches = rows.filter((x) => String(x.id) === value || x.name.toLowerCase() === value.toLowerCase());
  if (matches.length !== 1) throw new Error('Missing or ambiguous reference');
  return matches[0].id;
}
export async function companionFilters(
  t: ToolContext,
  args: { tags?: string[]; any_tags?: string[]; exclude_tags?: string[]; storage_path?: string },
) {
  const tags = args.tags?.length || args.any_tags || args.exclude_tags ? await items(t, 'tags') : [];
  const ids = (values?: string[]) => values?.map((value) => resolve(tags, value)) ?? [];
  return {
    all: ids(args.tags),
    any: ids(args.any_tags),
    none: ids(args.exclude_tags),
    path: args.storage_path ? resolve(await items(t, 'storage_paths'), args.storage_path) : undefined,
  };
}

async function save(t: ToolContext, k: Kind, fields: Changes, name?: string, item?: string, data_type?: string) {
  const rows = await items(t, k);
  const current = item ? resolve(rows, item) : undefined;
  const { color, parent_tag, is_inbox_tag, path } = fields;
  if (k !== 'tags' && [color, parent_tag, is_inbox_tag].some((x) => x !== undefined)) throw new Error();
  if ((path !== undefined && k !== 'storage_paths') || (k === 'storage_paths' && !current && !path)) throw new Error();
  if ((data_type && k !== 'custom_fields') || (k === 'custom_fields' && !current && !data_type)) throw new Error();
  if (name && rows.some((r) => r.id !== current && r.name.toLowerCase() === name.toLowerCase())) throw new Error();
  const parent = parent_tag === undefined ? undefined : parent_tag === 'none' ? null : resolve(rows, parent_tag);
  if (current && parent) {
    const seen = new Set([current]);
    let next: number | null | undefined = parent;
    while (next) {
      if (seen.has(next)) throw new Error();
      seen.add(next);
      next = rows.find((r) => r.id === next)?.parent;
    }
  }
  const previous = rows.find((r) => r.id === current);
  const { matching_algorithm, match, case_insensitive, select_options } = fields;
  if (k === 'custom_fields' && [matching_algorithm, match, case_insensitive].some((x) => x !== undefined)) throw new Error();
  if (data_type === 'select' && !select_options) throw new Error();
  let extra_data;
  if (select_options) {
    if (k !== 'custom_fields' || (previous?.data_type ?? data_type) !== 'select') throw new Error();
    if (previous && !previous.extra_data?.select_options) throw new Error();
    const old = previous?.extra_data?.select_options ?? [];
    const key = (x: string) => x.toLowerCase();
    const byName = new Map(old.map((o) => [key(typeof o === 'string' ? o : o.label), o]));
    if (byName.size !== old.length || new Set(select_options.map(key)).size !== select_options.length) throw new Error();
    const legacy = (t.ctx.paperless().negotiatedVersion ?? 9) < 7 || typeof old[0] === 'string';
    if (old.some((o) => typeof o !== 'string' && !o.id)) throw new Error();
    if (legacy && old.some((o, i) => o !== select_options[i])) throw new Error();
    if ([...byName.keys()].some((n) => !select_options.some((o) => key(o) === n)) && !hasScope(t.scope, 'delete'))
      throw new Error();
    extra_data = {
      ...previous?.extra_data,
      select_options: select_options.map((label) => {
        const o = byName.get(key(label));
        return legacy ? label : { ...(typeof o === 'object' ? o : {}), label };
      }),
    };
  }
  const body = {
    name,
    color,
    parent,
    is_inbox_tag,
    path,
    data_type,
    extra_data,
    match,
    is_insensitive: case_insensitive,
    matching_algorithm: matching_algorithm === undefined ? undefined : algorithm.options.indexOf(matching_algorithm),
  };
  if (!Object.values(body).some((v) => v !== undefined)) throw new Error();
  const result = await t.ctx
    .paperless()
    .req('/' + k + '/' + (current ? current + '/' : ''), { method: current ? 'PATCH' : 'POST', body, signal: t.signal });
  t.ctx.metadata().invalidate();
  return { [current ? 'updated' : 'created']: row.parse(result) };
}

const bulk = z.strictObject({
  document_ids: z.array(id).min(1).max(50),
  action: z.enum(['modify_tags', 'set_correspondent', 'set_document_type', 'set_storage_path']),
  value: label.optional(),
  add_tags: z.array(label).max(100).optional(),
  remove_tags: z.array(label).max(100).optional(),
  create_missing_metadata: z.literal(false).optional(),
});
async function batch(a: z.infer<typeof bulk>, t: ToolContext) {
  const tags = a.action === 'modify_tags';
  if (new Set(a.document_ids).size !== a.document_ids.length) throw new Error();
  if (tags ? a.value !== undefined || (!a.add_tags?.length && !a.remove_tags?.length) : !a.value || a.add_tags || a.remove_tags)
    throw new Error();
  const rows = await items(
    t,
    tags
      ? 'tags'
      : a.action === 'set_correspondent'
        ? 'correspondents'
        : a.action === 'set_document_type'
          ? 'document_types'
          : 'storage_paths',
  );
  const add = (a.add_tags ?? []).map((v) => resolve(rows, v));
  const remove = (a.remove_tags ?? []).map((v) => resolve(rows, v));
  if (add.some((n) => remove.includes(n))) throw new Error();
  const value = a.value && a.value !== 'none' ? resolve(rows, a.value) : null;
  const results = [];
  for (const document_id of a.document_ids) {
    if (t.signal?.aborted) break;
    try {
      const doc = await t.ctx.backend(t.scope).getDocument(document_id);
      const plan = await planManualUpdate(t.ctx, doc, {});
      if (tags) plan.patch.tags = [...new Set([...(doc.tags ?? []), ...add])].filter((n) => !remove.includes(n));
      else if (a.action === 'set_correspondent') plan.patch.correspondent = value;
      else if (a.action === 'set_document_type') plan.patch.document_type = value;
      else plan.patch.storage_path = value;
      const updated = await applyPlannedUpdate(t.ctx, doc, plan, { source: 'edit', origin: t.origin, scope: t.scope });
      const ok = tags
        ? add.every((n) => updated.tags.includes(n)) && remove.every((n) => !updated.tags.includes(n))
        : (a.action === 'set_correspondent'
            ? updated.correspondent
            : a.action === 'set_document_type'
              ? updated.document_type
              : updated.storage_path) === value;
      results.push({ document_id, ok });
    } catch {
      results.push({ document_id, ok: false });
    }
  }
  return { results, complete: results.length === a.document_ids.length && results.every((r) => r.ok) };
}

function tool<S extends z.ZodType>(
  name: string,
  title: string,
  input: S,
  required: ApiScope[],
  readOnlyHint: boolean,
  run: (args: z.output<S>, t: ToolContext) => Promise<unknown>,
): ToolDef {
  return {
    name,
    title,
    description: title,
    scope: 'read',
    required,
    input,
    available: ({ ctx, scope }) =>
      ctx.archiveMode() === 'paperless' && ctx.paperlessConfigured() && required.every((s) => hasScope(scope, s)),
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, openWorldHint: false },
    run: async (args, t) => {
      try {
        return await run(args as z.output<S>, t);
      } catch {
        throw new Error('Companion request failed. Check IDs, permissions and current state before retrying.');
      }
    },
  };
}

export async function taskStatus(t: ToolContext, task_id: string, signal = t.signal, timeoutMs = 10000) {
  const raw = await t.ctx.paperless().req<unknown>('/tasks/', { query: { task_id }, signal, timeoutMs });
  const list = Array.isArray(raw) ? raw : z.object({ results: z.array(z.unknown()) }).parse(raw).results;
  const task = z.object({
    task_id: z.string(),
    status: z.string(),
    related_document_ids: z.array(id).nullish(),
    related_document: z.union([id, z.string().regex(/^\d+$/)]).nullish(),
    date_created: z.string().nullish(),
    date_done: z.string().nullish(),
  });
  const matches = task
    .array()
    .parse(list)
    .filter((x) => x.task_id === task_id);
  if (matches.length !== 1) throw new Error();
  const x = matches[0];
  return {
    task_id,
    status: x.status.toUpperCase(),
    document_id: x.related_document_ids
      ? x.related_document_ids.length === 1
        ? x.related_document_ids[0]
        : null
      : x.related_document
        ? Number(x.related_document)
        : null,
    ...(x.related_document_ids ? { document_ids: x.related_document_ids } : {}),
    created: x.date_created,
    done: x.date_done,
  };
}

export const companionTools = [
  tool('get_instance_info', 'Read companion version and visible document count', z.strictObject({}), [], true, async (_, t) => {
    const info = await t.ctx.paperless().connect();
    return {
      version: info.serverVersion,
      api_version: info.apiVersion,
      statistics: { documents_total: await t.ctx.backend(t.scope).countDocuments() },
    };
  }),
  tool(
    'get_task_status',
    'Check a Paperless-ngx upload task by its exact ID',
    z.strictObject({ task_id: label }),
    ['upload', 'mcpManage'],
    true,
    async ({ task_id }, t) => {
      return taskStatus(t, task_id);
    },
  ),
  tool(
    'list_metadata',
    'List labels, custom fields or storage paths by kind',
    z.strictObject({ kind, name_contains: label.optional() }),
    [],
    true,
    async (a, t) => {
      const found = (await items(t, a.kind)).filter(
        (x) => !a.name_contains || x.name.toLowerCase().includes(a.name_contains.toLowerCase()),
      );
      return { kind: a.kind, count: found.length, items: found };
    },
  ),
  tool(
    'create_metadata',
    'Create one label, storage path or custom field',
    z.strictObject({
      kind,
      name: label,
      ...changes,
      data_type: z
        .enum(['string', 'longtext', 'url', 'date', 'boolean', 'integer', 'float', 'monetary', 'documentlink', 'select'])
        .optional(),
    }),
    ['mcpManage', 'metadata'],
    false,
    (a, t) => save(t, a.kind, a, a.name, undefined, a.data_type),
  ),
  tool(
    'update_metadata',
    'Update an existing label by name or ID. Use none to clear a parent.',
    z.strictObject({ kind, item: label, new_name: label.optional(), ...changes }),
    ['mcpManage', 'metadata'],
    false,
    (a, t) => save(t, a.kind, a, a.new_name, a.item),
  ),
  tool(
    'delete_metadata',
    'Permanently remove one metadata item after confirmation',
    z.strictObject({ kind, item: label, confirm: z.literal(true) }),
    ['mcpManage', 'metadata', 'delete'],
    false,
    async (a, t) => {
      const target = resolve(await items(t, a.kind), a.item);
      await t.ctx.paperless().req('/' + a.kind + '/' + target + '/', { method: 'DELETE', signal: t.signal });
      t.ctx.metadata().invalidate();
      return { deleted: true, id: target };
    },
  ),
  tool(
    'bulk_edit_documents',
    'Edit existing labels or storage paths on up to 50 documents. Check each result. Use none to clear a field.',
    bulk,
    ['mcpManage', 'write'],
    false,
    batch,
  ),
];
