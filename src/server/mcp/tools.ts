/**
 * The tools of the MCP server: what an AI agent may do with the archive, each tool behind an API key
 * scope (read, write, delete, metadata, upload, chat). They go through the same code as the web
 * interface – the libraries and roles of the key's user apply to every document.
 */
import { editCompanion, editInput, uploadBatch, uploadCompanion, uploadInput, uploadsInput } from './companionWrites.js';
import { companionFilters, companionTools, restrictedBulk } from './companion.js';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { RagService } from '../rag/service.js';
import { canEdit, canRead, hasScope, roleIn, type AccessScope, type ApiScope } from '../access/scope.js';
import type { ArchiveDocument, ChangeOrigin } from '../backend/types.js';
import { applySearchSyntax } from '../http/searchSyntax.js';
import { parseDocumentFilter, documentSort } from '../http/documentQuery.js';
import { applyPlannedUpdate, convertCustomFieldValue, planManualUpdate } from '../processing/applier.js';
import { describeError } from '../util/http.js';
import type { ChatTurn, RagSource } from '../../shared/api.js';

export interface ToolContext {
  ctx: AppContext;
  rag: RagService;
  scope: AccessScope;
  origin: ChangeOrigin;
  signal?: AbortSignal;
}

/** A failure the agent should read (and may correct): returned as a tool result with isError. */
export class ToolError extends Error {}

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string;
  /** The API key scope the tool needs (besides `mcp`). */
  scope: ApiScope;
  required?: ApiScope[];
  /** Also needed for the tool to be offered at all (e.g. the AI chat being switched on). */
  available?: (t: Pick<ToolContext, 'ctx' | 'rag' | 'scope'>) => boolean;
  input: S;
  annotations: Omit<ToolAnnotations, 'title'>;
  run: (args: z.output<S>, t: ToolContext) => Promise<unknown>;
}

const define = <S extends z.ZodType>(def: ToolDef<S>): ToolDef => def as unknown as ToolDef;

// ---------------------------------------------------------------- names of labels and libraries

interface Names {
  tags: Map<number, string>;
  correspondents: Map<number, string>;
  documentTypes: Map<number, string>;
  customFields: Map<number, { name: string; data_type: string; options: Map<string, string> }>;
  paths: Map<number, string>;
  libraries: Map<number, string>;
}

async function namesFor(t: Pick<ToolContext, 'ctx' | 'scope'>, docs: ArchiveDocument[] = []): Promise<Names> {
  const out: Names = { paths: new Map(), tags: new Map(), correspondents: new Map(), documentTypes: new Map(), customFields: new Map(), libraries: new Map() };
  for (const lib of await t.ctx.backend(t.scope).metadataScopes()) {
    const meta = await t.ctx.metadata(lib).snapshot();
    for (const x of meta.tags) out.tags.set(x.id, x.name);
    for (const x of meta.correspondents) out.correspondents.set(x.id, x.name);
    for (const x of meta.documentTypes) out.documentTypes.set(x.id, x.name);
    for (const f of meta.customFields) {
      const options = new Map((f.extra_data?.select_options ?? []).map((o) => (typeof o === 'string' ? [o, o] : [String(o.id), o.label]) as [string, string]));
      out.customFields.set(f.id, { name: f.name, data_type: f.data_type, options });
    }
  }
  if (companion(t) && docs.some(d => d.storage_path != null)) {
    // Lack of view_storagepath must not make an otherwise readable document disappear.
    for (const path of await t.ctx.paperless().storagePaths().catch(() => [])) out.paths.set(path.id, path.name);
  }
  if (hasLibraries(t.ctx)) for (const l of t.ctx.repos.libraries.list()) if (canRead(t.scope, l.id)) out.libraries.set(l.id, l.name);
  return out;
}

function hasLibraries(ctx: AppContext): boolean {
  try {
    return ctx.archive().capabilities.libraries;
  } catch {
    return false;
  }
}

const day = (v: string | null | undefined) => (v ? String(v).slice(0, 10) : null);
const stripMarks = (s: string) => s.replace(/<\/?mark>/g, '');

function summary(d: ArchiveDocument, n: Names, ctx: AppContext, snippet?: string) {
  return {
    id: d.id,
    title: d.title,
    created: day(d.created_date ?? d.created),
    added: d.added ?? null,
    correspondent: d.correspondent != null ? (n.correspondents.get(d.correspondent) ?? null) : null,
    document_type: d.document_type != null ? (n.documentTypes.get(d.document_type) ?? null) : null,
    tags: (d.tags ?? []).map((id) => n.tags.get(id)).filter((x): x is string => Boolean(x)),
    ...(d.library_id != null ? { library: n.libraries.get(d.library_id) ?? null } : {}),
    archive_serial_number: d.archive_serial_number ?? null,
    ...(ctx.archiveMode() === 'paperless' ? {
      storage_path: d.storage_path == null ? null : (n.paths.get(d.storage_path) ?? null),
      storage_path_id: d.storage_path ?? null,
      page_count: d.page_count ?? null,
    } : {}),
    url: ctx.documentLink(d.id),
    ...(snippet ? { snippet: stripMarks(snippet) } : {}),
  };
}

function customFieldValues(d: ArchiveDocument, n: Names, identifiers = false) {
  return (d.custom_fields ?? []).flatMap((f) => {
    const def = n.customFields.get(f.field);
    if (!def) return [];
    const value = def.data_type === 'select' && f.value != null ? (def.options.get(String(f.value)) ?? f.value) : f.value;
    return [{ name: def.name, type: def.data_type, value, ...(identifiers ? { field_id: f.field, data_type: def.data_type } : {}) }];
  });
}

/** A value for the search syntax, quoted. */
const term = (key: string, value: string) => `${key}:"${value.replace(/"/g, '')}"`;

async function documentOf(t: ToolContext, id: number): Promise<ArchiveDocument> {
  try {
    return await t.ctx.backend(t.scope).getDocument(id);
  } catch {
    throw new ToolError(`There is no document ${id} (or this key cannot see it)`);
  }
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const id = z.number().int().positive();

type BinaryBlock =
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

class BinaryResult {
  constructor(readonly block: BinaryBlock, readonly description?: string) {}
}

const companion = ({ ctx }: Pick<ToolContext, 'ctx'>) => ctx.archiveMode() === 'paperless' && ctx.paperlessConfigured();
const reader = (t: Pick<ToolContext, 'ctx' | 'scope'>) => companion(t) && hasScope(t.scope, 'read');

// Bound the actual stream even when Content-Length is absent or inaccurate.
async function fileResult(t: ToolContext, doc: number, preview: boolean, original = false, restarted = false): Promise<BinaryResult> {
  const configured = Number(process.env.PAPERLESS_AI_MCP_MAX_DOWNLOAD_MB ?? '25');
  const max = (preview ? 2 : Number.isSafeInteger(configured) && configured >= 1 && configured <= 100 ? configured : 25) * 1024 * 1024;
  try {
    const res = await t.ctx.paperless().req<Response>(`/documents/${doc}/${preview ? 'thumb' : 'download'}/`, {
      headers: { Accept: '*/*' },
      query: { original: original ? 'true' : undefined },
      responseType: 'response',
      ...(restarted ? { retries: 0 } : {}),
      signal: t.signal,
    });
    if (!res.body) throw new ToolError('Empty file');
    const stream = res.body.getReader();
    const parts: Buffer[] = [];
    let length = 0;
    const mimeType = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    try {
      if (preview && !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) throw new ToolError('Invalid thumbnail type');
      if (Number(res.headers.get('content-length')) > max) throw new ToolError('File exceeds the MCP size limit');
      for (;;) {
        const { done, value } = await stream.read();
        if (done) break;
        length += value.byteLength;
        if (length > max) throw new ToolError('File exceeds the MCP size limit');
        parts.push(Buffer.from(value));
      }
    } catch (error) {
      // The HTTP client's GET retries stop at the response headers. A reset during a
      // preview body needs a new, independent read. Never retry a write or a policy failure.
      if (preview && !restarted && !t.signal?.aborted && error instanceof TypeError && error.message === 'terminated')
        return fileResult(t, doc, true, false, true);
      throw error;
    } finally {
      await stream.cancel().catch(() => undefined);
    }
    if (!length) throw new ToolError('Empty file');
    const data = Buffer.concat(parts).toString('base64');
    const disposition = res.headers.get('content-disposition') ?? '';
    let filename = /filename="?([^";]+)/i.exec(disposition)?.[1];
    const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
    if (utf8) {
      try { filename = decodeURIComponent(utf8); } catch { /* use plain filename */ }
    }
    filename = filename?.split(/[\\/]/).pop()?.slice(0,255);
    return new BinaryResult(
      preview
        ? { type: 'image', mimeType, data }
        : {
            type: 'resource',
            resource: { uri: `paperless://documents/${doc}/${original ? 'original' : 'archive'}`, mimeType, blob: data },
          },
      preview ? undefined : JSON.stringify({id:doc, file_name:filename, mime_type:mimeType, bytes:length, original}),
    );
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError('File unavailable');
  }
}

async function documentNotes(t: ToolContext, document_id: number, action?: { note: string } | { note_id: number }) {
  const client = t.ctx.paperless();
  const path = `/documents/${document_id}/notes/`;
  try {
    if (action && 'note_id' in action) {
      await client.req(path, { method: 'DELETE', query: { id: action.note_id }, signal: t.signal });
      return { document_id, note_id: action.note_id, deleted: true };
    }
    // Some releases serialize the prefetched, pre-insert list on POST.
    if (action) await client.req(path, { method: 'POST', body: action, signal: t.signal });
    const notes = await client.req<unknown>(path, { signal: t.signal });
    const note = z.object({
      id, note: z.string(), created: z.string().optional(),
      user: z.union([id, z.object({ username: z.string() }).transform((u) => u.username)]).nullish(),
    });
    const fresh = note.array().parse(notes);
    if (action && !fresh.some(n => n.note === action.note)) throw new Error();
    return { document_id, notes: fresh };
  } catch {
    throw new ToolError(action
      ? 'Note request or verification failed. A write may have succeeded. Read notes before retrying.'
      : 'Notes unavailable. Check document and note permissions.');
  }
}

async function optionalNotes(t: ToolContext, id: number) {
  try {
    const { notes } = await documentNotes(t, id);
    return { notes };
  } catch {
    return { notes_unavailable: true };
  }
}

// ---------------------------------------------------------------- tools

const searchTags = z.array(z.string().trim().min(1).max(128)).max(20);
const companionSort = z.enum([
  'correspondent',
  'document_type',
  'archive_serial_number',
  'page_count',
  '-correspondent',
  '-document_type',
  '-archive_serial_number',
  '-page_count',
]);
function ordering(key: string) {
  const name = key.replace(/^-/, '');
  const suffix = name === 'correspondent' || name === 'document_type' ? '__name' : '';
  return key + suffix;
}
const searchInput = z.strictObject({
  query_mode: z.enum(['ai','paperless']).optional().describe('Pass Paperless query syntax unchanged with paperless'),
  any_tags: searchTags.min(1).optional().describe('Require at least one of these tags'),
  exclude_tags: searchTags.min(1).optional().describe('Exclude documents with any of these tags'),
  storage_path: z.string().trim().min(1).max(256).optional().describe('Exact name or ID'),
  similar_to_document_id: id.optional().describe('Similarity candidates only. Review each match manually.'),
  inbox_only: z.boolean().optional().describe('Only documents with an inbox tag (Paperless-ngx)'),
  title_contains: z.string().trim().min(1).max(256).optional(),
  archive_serial_number: id.optional(),
  page: id.optional().describe('One-based page in Paperless-ngx, instead of cursor'),
  page_size: id.max(50).optional().describe('Alias for limit, up to 50'),
  query: z.string().max(500).optional().describe('Words and search syntax, e.g. "rechnung tag:strom created:2024"'),
  tags: searchTags.optional().describe('Tag names – the documents have all of them'),
  correspondent: z.string().max(256).optional().describe('Correspondent name (part of it is enough)'),
  document_type: z.string().max(256).optional().describe('Document type name'),
  library: z.string().max(256).optional().describe('Library name (built-in archive)'),
  created_from: date.optional().describe('Document date from (YYYY-MM-DD)'),
  created_to: date.optional().describe('Document date up to (YYYY-MM-DD)'),
  added_from: date.optional().describe('Added to the archive from (YYYY-MM-DD)'),
  added_to: date.optional().describe('Added to the archive up to (YYYY-MM-DD)'),
  sort: z.union([documentSort,companionSort]).optional().describe('Default: relevance with words, else newest document date first (-created)'),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().max(500).optional().describe('From the previous answer, for the next page'),
});
const builtinSearch = searchInput.extend({ sort:documentSort.optional() }).omit({
  query_mode:true,
  inbox_only: true, page: true, any_tags: true, exclude_tags: true, storage_path: true, similar_to_document_id: true,
});
const companionSearch = searchInput.omit({ library: true }).extend({
  limit:id.max(100).optional(), page_size:id.max(100).optional(),
  correspondent:z.string().trim().min(1).max(256).optional().describe('Exact name or ID'),
  document_type:z.string().trim().min(1).max(256).optional().describe('Exact name or ID'),
});

export const TOOLS: ToolDef[] = [
  ...companionTools,
  define({
    name: 'upload_documents',
    title: 'Upload multiple documents',
    description: 'Submit 1–10 new files. Each needs file_name and either text_content or content_base64. Results use zero-based index. Check each task_id with get_task_status. Keep review_required files for user review. Identical originals are skipped. Check coverage for missing text or checksums. Never resend a batch after a timeout or unknown result. No rollback.',
    scope: 'upload',
    required: ['read', 'mcpManage'],
    available: t => companion(t) && hasScope(t.scope, 'read') && hasScope(t.scope, 'mcpManage'),
    input: uploadsInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: uploadBatch,
  }),
  define({
    name: 'get_document_content',
    title: 'Read document text',
    description: 'Page through OCR text with next_offset.',
    scope: 'read',
    available: companion,
    input: z.object({ id, offset: z.number().int().nonnegative().default(0), max_length: id.max(100000).default(20000) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, t) {
      const doc = await documentOf(t, args.id);
      const text = doc.content ?? '';
      const offset = Math.min(args.offset, text.length);
      const end = Math.min(text.length, offset + args.max_length);
      return {
        id: doc.id,
        title: doc.title,
        total_length: text.length,
        offset,
        truncated: end < text.length,
        next_offset: end < text.length ? end : undefined,
        content: text.slice(offset, end),
        document_text: text.slice(offset, end),
      };
    },
  }),
  define({
    name: 'download_document',
    title: 'Download document',
    description: 'Return the archived file or request the original upload. Maximum 25 MiB.',
    scope: 'mcpFiles',
    available: reader,
    input: z.object({ id, original: z.boolean().default(false) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: ({ id, original }, t) => fileResult(t, id, false, original),
  }),
  define({
    name: 'get_document_thumbnail',
    title: 'Preview document',
    description: 'First page preview, up to 2 MiB.',
    scope: 'mcpFiles',
    available: reader,
    input: z.object({ id }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: ({ id }, t) => fileResult(t, id, true),
  }),
  define({
    name: 'list_document_notes',
    title: 'List notes',
    description: 'Read the notes of one document.',
    scope: 'mcpNotes',
    available: reader,
    input: z.object({ document_id: id }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: ({ document_id }, t) => documentNotes(t, document_id),
  }),
  define({
    name: 'add_document_note',
    title: 'Add note',
    description: 'Append one note. Check existing notes first to avoid duplicates.',
    scope: 'mcpNotes',
    required: ['write'],
    available: (t) => reader(t) && hasScope(t.scope, 'write'),
    input: z.object({ document_id: id, note: z.string().trim().min(1).max(10000) }),
    annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false, idempotentHint: false },
    run: ({ document_id, note }, t) => documentNotes(t, document_id, { note }),
  }),
  define({
    name: 'delete_document_note',
    title: 'Delete note',
    description: 'Permanently remove the specified note.',
    scope: 'mcpNotes',
    required: ['delete'],
    available: (t) => reader(t) && hasScope(t.scope, 'delete'),
    input: z.object({ document_id: id, note_id: id }),
    annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true },
    run: ({ document_id, note_id }, t) => documentNotes(t, document_id, { note_id }),
  }),

  define({
    name: 'search_documents',
    title: 'Search documents',
    description:
      'Find documents in the archive. `query` takes words of the title and text and the search syntax of Paperless-AI: ' +
      'tag:steuer, correspondent:adac, type:rechnung, created:2024-03, created:2023..2024, added:>2025-01-01, title:"Strom 2024", text:kündigung, asn:17, library:familie, -word (exclude). ' +
      'The other fields narrow the result the same way. Returns one page; pass `cursor` of the answer for the next one. ' +
      'Use get_document for the full text of a document.',
    scope: 'read',
    input: searchInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (a, t) => {
      if ((a.inbox_only || a.page !== undefined) && !companion(t)) throw new ToolError('Inbox and numbered pages require Paperless-ngx.');
      if (a.page !== undefined && a.cursor !== undefined) throw new ToolError('Choose page or cursor.');
      if (a.page_size !== undefined && a.limit !== undefined) throw new ToolError('Choose page_size or limit.');
      const parts = [a.query_mode === 'paperless' ? '' : a.query ?? ''];
      const ngx = companion(t);
      if (ngx && a.cursor !== undefined && (!/^p[1-9]\d*$/.test(a.cursor) || !Number.isSafeInteger(Number(a.cursor.slice(1)))))
        throw new ToolError('Invalid page cursor.');
      if (a.similar_to_document_id && a.query?.trim()) throw new ToolError('Choose similarity or query.');
      if (!ngx) for (const tag of a.tags ?? []) parts.push(term('tag', tag));
      if (!ngx && a.correspondent) parts.push(term('correspondent', a.correspondent));
      if (!ngx && a.document_type) parts.push(term('type', a.document_type));
      if (a.library) parts.push(term('library', a.library));
      const q = parts.join(' ').trim();
      const parsed = parseDocumentFilter({ q: q || undefined, createdFrom: a.created_from, createdTo: a.created_to, addedFrom: a.added_from, addedTo: a.added_to });
      const { filter, terms } = await applySearchSyntax(t.ctx, t.scope, parsed);
      if (ngx) {
        if (terms.some((term) => term.problem)) throw new ToolError('Unresolved or unsupported search term.');
        const refs = await companionFilters(t, a).catch(() => {
          throw new ToolError('Check metadata references and permissions.');
        });
        if (refs.all.length) filter.tagsAll = [...new Set([...(filter.tagsAll ?? []), ...refs.all])];
        if (refs.none.length) filter.tagsNone = [...new Set([...(filter.tagsNone ?? []), ...refs.none])];
        if (refs.any.length) filter.tagsAny = refs.any;
        if (refs.path) filter.storagePath = refs.path;
        if (refs.correspondent) filter.correspondent = refs.correspondent;
        if (refs.documentType) filter.documentType = refs.documentType;
        if (a.query_mode === 'paperless') filter.query = a.query;
        if (a.inbox_only) filter.inboxOnly = true;
        if (a.similar_to_document_id) {
          await documentOf(t, a.similar_to_document_id);
          filter.similarToDocumentId = a.similar_to_document_id;
        }
      }
      if (a.title_contains) {
        if (filter.titleQuery) throw new ToolError('Choose title_contains or a title term.');
        filter.titleQuery = a.title_contains;
      }
      if (a.archive_serial_number !== undefined) {
        if (filter.asn !== undefined) throw new ToolError('Choose archive_serial_number or an asn term.');
        filter.asn = a.archive_serial_number;
      }
      const limit = a.limit ?? a.page_size ?? (ngx ? 25 : 10);
      const page = a.page ?? (a.cursor ? Number(a.cursor.slice(1)) : 1);
      const sort = documentSort.safeParse(a.sort);
      const res = await t.ctx.backend(t.scope).queryDocuments({
        filter,
        page: a.page,
        limit,
        cursor: a.cursor ?? null,
        withCount: true,
        sort: sort.success ? sort.data : filter.query || filter.similarToDocumentId ? 'relevance' : '-created',
        ...(ngx
          ? {
              companion: {
                ordering: a.sort && !sort.success ? ordering(a.sort) : undefined,
                noteHighlights: hasScope(t.scope, 'mcpNotes'),
              },
            }
          : {}),
      });
      const n = await namesFor(t, res.results);
      return {
        total: res.count,
        ...(ngx ? {page, page_size:limit, has_more:!!res.nextCursor} : {}),
        documents: res.results.map((d) => ({...summary(d, n, t.ctx, res.snippets?.[d.id]), ...res.hits?.[d.id]})),
        next_cursor: res.nextCursor,
        // How the search syntax was read: what each term matched (or why nothing).
        ...(terms.length ? { understood_as: terms.map((x) => `${x.negate ? '-' : ''}${x.key}:${x.value} → ${x.problem ?? (x.matched.join(', ') || 'nothing')}`) } : {}),
      };
    },
  }),

  define({
    name: 'get_document',
    title: 'Read a document',
    description:
      'A document with its metadata, custom fields and text (OCR / text layer). Long texts come in parts: ' +
      'call again with `text_offset` = `next_text_offset` of the answer.',
    scope: 'read',
    input: z.strictObject({
      id: id.describe('Document id'),
      include_text: z.boolean().optional().describe('Include OCR (default true)'),
      include_content: z.boolean().optional().describe('Alias for include_text'),
      text_offset: z.number().int().min(0).default(0),
      max_chars: z.number().int().min(100).max(100_000).default(20_000),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (a, t) => {
      const d = await documentOf(t, a.id);
      const n = await namesFor(t, [d]);
      const text = d.content ?? '';
      if (a.include_text !== undefined && a.include_content !== undefined) throw new ToolError('Choose include_text or include_content.');
      const includeText = a.include_text ?? a.include_content ?? true;
      const part = includeText ? text.slice(a.text_offset, a.text_offset + a.max_chars) : '';
      const end = a.text_offset + part.length;
      return {
        ...summary(d, n, t.ctx),
        modified: d.modified ?? null,
        original_file_name: d.original_file_name ?? null,
        mime_type: d.mime_type ?? null,
        page_count: d.page_count ?? null,
        custom_fields: customFieldValues(d, n, companion(t)),
        ...(companion(t) ? {
          archived_file_name: d.archived_file_name ?? null,
          content_length: text.length,
          ...(includeText ? { content: part, document_text: part, content_truncated: end < text.length } : {}),
          ...(hasScope(t.scope,'mcpNotes') ? await optionalNotes(t,d.id) : {}),
        } : {}),
        ...(d.library_id != null && t.scope.libraries ? { your_role: roleIn(t.scope, d.library_id) } : {}),
        text_length: text.length,
        ...(includeText ? { text: part, ...(end < text.length ? { next_text_offset: end } : {}) } : {}),
      };
    },
  }),

  define({
    name: 'list_labels',
    title: 'List tags, correspondents, types or fields',
    description: 'The tags, correspondents, document types or custom fields this key can see, with the number of documents (custom fields: type and options).',
    scope: 'read',
    input: z.object({
      kind: z.enum(['tags', 'correspondents', 'document_types', 'custom_fields']),
      name_contains: z.string().max(128).optional(),
      limit: z.number().int().min(1).max(1000).default(200),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (a, t) => {
      const kinds: Record<typeof a.kind, 'tags' | 'correspondents' | 'documentTypes' | 'customFields'> = { tags: 'tags', correspondents: 'correspondents', document_types: 'documentTypes', custom_fields: 'customFields' };
      const want = a.name_contains?.toLowerCase();
      const n = await namesFor(t);
      const items: Record<string, unknown>[] = [];
      for (const lib of await t.ctx.backend(t.scope).metadataScopes()) {
        const meta = await t.ctx.metadata(lib).snapshot();
        for (const x of meta[kinds[a.kind]] as { id: number; name: string; document_count?: number; data_type?: string; extra_data?: { select_options?: (string | { id: string; label: string })[]; default_currency?: string | null } | null }[]) {
          if (want && !x.name.toLowerCase().includes(want)) continue;
          items.push({
            id: x.id,
            name: x.name,
            ...(x.document_count !== undefined ? { documents: x.document_count } : {}),
            ...(a.kind === 'custom_fields'
              ? {
                  type: x.data_type,
                  ...(x.extra_data?.select_options?.length ? { options: x.extra_data.select_options.map((o) => (typeof o === 'string' ? o : o.label)) } : {}),
                  ...(x.extra_data?.default_currency ? { currency: x.extra_data.default_currency } : {}),
                }
              : {}),
            ...(lib != null ? { library: n.libraries.get(lib) ?? null } : {}),
          });
        }
      }
      items.sort((x, y) => Number(y.documents ?? 0) - Number(x.documents ?? 0) || String(x.name).localeCompare(String(y.name)));
      return { total: items.length, items: items.slice(0, a.limit) };
    },
  }),

  define({
    name: 'list_libraries',
    title: 'List libraries',
    description: 'The libraries of the built-in archive this key can see, with the role in each (viewer, editor, owner).',
    scope: 'read',
    available: (t) => hasLibraries(t.ctx),
    input: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (_a, t) => ({
      libraries: t.ctx.repos.libraries
        .list()
        .filter((l) => canRead(t.scope, l.id))
        .map((l) => ({ id: l.id, name: l.name, description: l.description || null, role: roleIn(t.scope, l.id) })),
    }),
  }),

  define({
    name: 'ask_documents',
    title: 'Ask the archive',
    description:
      'Answer a question from the documents (the AI chat of Paperless-AI): it finds the relevant passages, answers with citations [1], [2] … and lists its sources. ' +
      'Good for questions across many documents ("When does my car insurance end?", "How much did I pay for electricity in 2024?").',
    scope: 'chat',
    available: (t) => t.rag.enabled,
    input: z.object({
      question: z.string().min(1).max(20_000),
      history: z
        .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(50_000) }))
        .max(20)
        .optional()
        .describe('Earlier turns of this conversation'),
      from: date.optional().describe('Only documents dated from'),
      to: date.optional().describe('Only documents dated up to'),
      correspondent: z.string().max(200).optional(),
      document_type: z.string().max(200).optional(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (a, t) => {
      let answer = '';
      let sources: RagSource[] = [];
      for await (const e of t.rag.chat(a.question, (a.history ?? []) as ChatTurn[], {
        scope: t.scope,
        signal: t.signal,
        filters: { from: a.from, to: a.to, correspondent: a.correspondent, documentType: a.document_type },
      })) {
        if (e.type === 'delta') answer += e.text;
        else if (e.type === 'sources') sources = e.sources;
        else if (e.type === 'error') throw new ToolError(e.message);
      }
      return {
        answer,
        sources: sources.map((s) => ({ n: s.n, document_id: s.documentId, title: s.title, correspondent: s.correspondent, created: s.created, snippet: s.snippet, url: s.url })),
      };
    },
  }),

  define({
    name: 'find_similar_passages',
    title: 'Search by meaning',
    description: 'Passages of documents that match a description by meaning (semantic search of the AI index), not only by words. Returns the documents with the best passage each.',
    scope: 'chat',
    available: (t) => t.rag.enabled,
    input: z.object({
      query: z.string().min(1).max(2000),
      limit: z.number().int().min(1).max(50).default(10),
      from: date.optional(),
      to: date.optional(),
      correspondent: z.string().max(200).optional(),
      document_type: z.string().max(200).optional(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (a, t) => {
      const result = await t.rag.search(a.query, { limit: a.limit, scope: t.scope, filters: { from: a.from, to: a.to, correspondent: a.correspondent, documentType: a.document_type } });
      return {
        results: t.rag.toSources(result).map((s) => ({ document_id: s.documentId, title: s.title, correspondent: s.correspondent, created: s.created, tags: s.tags, snippet: s.snippet, score: Math.round(s.score * 1000) / 1000, url: s.url })),
      };
    },
  }),

  define({
    name: 'update_document',
    title: 'Change a document',
    description:
      'Change the title, date, correspondent, document type, tags, custom fields or archive serial number of a document. Labels are given by name. ' +
      'Names that do not exist yet are created only when the key may manage labels; otherwise use list_labels to find the existing names. ' +
      'Every change is recorded in the change log of the document and can be undone there.',
    scope: 'write',
    input: z.object({
      id: id,
      title: z.string().min(1).max(512).optional(),
      created: date.optional().describe('Document date (YYYY-MM-DD)'),
      correspondent: z.string().max(256).nullable().optional().describe('Name; null removes it'),
      document_type: z.string().max(256).nullable().optional().describe('Name; null removes it'),
      tags: z.array(z.string().max(128)).max(200).optional().describe('Replaces all tags'),
      add_tags: z.array(z.string().max(128)).max(100).optional(),
      remove_tags: z.array(z.string().max(128)).max(100).optional(),
      custom_fields: z
        .record(z.string().max(128), z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]))
        .optional()
        .describe('Field name → value (select fields: the option; null clears the field)'),
      archive_serial_number: z.number().int().min(0).nullable().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (a, t) => {
      const doc = await documentOf(t, a.id);
      if (!canEdit(t.scope, doc.library_id)) throw new ToolError('This key can only read this document (viewer of its library)');
      const meta = t.ctx.metadata(doc.library_id ?? null);
      await meta.snapshot();
      let tags: string[] | undefined;
      if (a.tags || a.add_tags?.length || a.remove_tags?.length) {
        const current = a.tags ?? (doc.tags ?? []).map((tid) => {
          const name = meta.tagName(tid);
          if (!name) throw new ToolError('Cannot preserve an unknown tag. Refresh metadata before retrying.');
          return name;
        });
        const removed = new Set((a.remove_tags ?? []).map((x) => x.trim().toLowerCase()));
        tags = [...new Map([...current, ...(a.add_tags ?? [])].filter((x) => !removed.has(x.trim().toLowerCase())).map((x) => [x.trim().toLowerCase(), x.trim()])).values()];
      }
      // New labels only with the right to manage them.
      if (!hasScope(t.scope, 'metadata')) {
        const missing: string[] = [];
        if (tags?.length) missing.push(...(await meta.resolveTags(tags, false)).missing.map((x) => `tag “${x}”`));
        if (a.correspondent?.trim() && (await meta.resolveCorrespondent(a.correspondent, false)).id == null) missing.push(`correspondent “${a.correspondent}”`);
        if (a.document_type?.trim() && (await meta.resolveDocumentType(a.document_type, false)).id == null) missing.push(`document type “${a.document_type}”`);
        if (missing.length) throw new ToolError(`Not found: ${missing.join(', ')}. This key may not create labels – pick existing names (list_labels).`);
      }
      const plan = await planManualUpdate(t.ctx, doc, {
        ...(a.title !== undefined ? { title: a.title } : {}),
        ...(a.created ? { created: a.created } : {}),
        ...(a.correspondent !== undefined ? { correspondent: a.correspondent } : {}),
        ...(a.document_type !== undefined ? { documentType: a.document_type } : {}),
        ...(tags ? { tags } : {}),
      });
      if (a.archive_serial_number !== undefined && a.archive_serial_number !== (doc.archive_serial_number ?? null)) plan.patch.archive_serial_number = a.archive_serial_number;
      if (a.custom_fields && Object.keys(a.custom_fields).length) {
        const fields = new Map((doc.custom_fields ?? []).map((f) => [f.field, f.value]));
        for (const [name, raw] of Object.entries(a.custom_fields)) {
          const field = meta.customFieldByName(name);
          if (!field) throw new ToolError(`The custom field “${name}” does not exist (list_labels with kind custom_fields)`);
          if (raw === null || raw === '') {
            fields.delete(field.id);
            continue;
          }
          let text = String(raw);
          // Select fields: the label of an option (or its id).
          if (field.data_type === 'select') {
            const option = (field.extra_data?.select_options ?? []).find((o) => (typeof o === 'string' ? o : o.label).toLowerCase() === text.toLowerCase() || (typeof o !== 'string' && o.id === text));
            if (!option) throw new ToolError(`“${text}” is not an option of ${field.name}`);
            text = typeof option === 'string' ? option : option.label;
          }
          const value = convertCustomFieldValue(field, text);
          if (value === undefined) throw new ToolError(`“${raw}” is not a valid value for ${field.name} (${field.data_type})`);
          fields.set(field.id, value);
        }
        const next = [...fields.entries()].map(([field, value]) => ({ field, value }));
        if (JSON.stringify(next) !== JSON.stringify((doc.custom_fields ?? []).map((f) => ({ field: f.field, value: f.value })))) plan.patch.custom_fields = next;
      }
      const changed = Object.keys(plan.patch);
      if (!changed.length) return { id: doc.id, changed: [], notes: plan.notes.length ? plan.notes : ['Nothing to change'] };
      const updated = await applyPlannedUpdate(t.ctx, doc, plan, { source: 'edit', origin: t.origin, scope: t.scope });
      const n = await namesFor(t);
      return { changed, ...(plan.notes.length ? { notes: plan.notes } : {}), document: { ...summary(updated, n, t.ctx), custom_fields: customFieldValues(updated, n) } };
    },
  }),

  define({
    name: 'delete_document',
    title: 'Delete a document',
    description: 'Move a document to the trash (built-in archive: it can be restored there until the trash is emptied; with Paperless-ngx: its trash).',
    scope: 'delete',
    input: z.object({ id }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (a, t) => {
      const doc = await documentOf(t, a.id);
      await t.ctx.backend(t.scope).deleteDocument(doc.id, t.origin);
      t.ctx.events.emit({ type: 'document.deleted', id: doc.id, origin: t.origin, libraryId: doc.library_id ?? null });
      return { deleted: doc.id, title: doc.title, in_trash: true };
    },
  }),

  define({
    name: 'upload_document',
    title: 'Add a document',
    description:
      'Add a file (PDF, image, office document …) to the archive, as base64. Paperless-AI stores it, reads its text and – unless switched off – analyses it with the AI (title, tags, correspondent …). ' +
      'Given labels are set as hints.',
    scope: 'upload',
    input: z.object({
      filename: z.string().min(1).max(255).describe('With extension, e.g. "invoice.pdf"'),
      content_base64: z.string().min(4).describe('The file, base64 encoded'),
      title: z.string().max(512).optional(),
      created: date.optional(),
      tags: z.array(z.string().max(128)).max(50).optional(),
      correspondent: z.string().max(256).optional(),
      document_type: z.string().max(256).optional(),
      library: z.string().max(256).optional().describe('Library name (built-in archive); default: your default library'),
      analyse: z.boolean().default(true).describe('Run the AI analysis'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (a, t) => {
      const data = Buffer.from(a.content_base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (!data.length) throw new ToolError('The file is empty (content_base64 is not base64?)');
      const maxMb = t.ctx.cfg.archive.builtin.maxUploadMb;
      if (data.length > maxMb * 1024 * 1024) throw new ToolError(`The file is larger than ${maxMb} MB`);
      let libraryId: number | undefined;
      if (a.library) {
        if (!hasLibraries(t.ctx)) throw new ToolError('Libraries exist in the built-in archive only');
        const lib = t.ctx.repos.libraries.list().find((l) => l.name.toLowerCase() === a.library!.trim().toLowerCase() && canRead(t.scope, l.id));
        if (!lib) throw new ToolError(`No library “${a.library}” (list_libraries)`);
        libraryId = lib.id;
      }
      const name = a.filename.replace(/[/\\]/g, '_');
      const res = await t.ctx.backend(t.scope).ingest({ data: new Uint8Array(data), filename: name }, 'api', {
        ...(libraryId ? { libraryId } : {}),
        ...(a.title ? { title: a.title } : {}),
        ...(a.created ? { created: a.created } : {}),
        ...(a.tags?.length ? { tags: a.tags } : {}),
        ...(a.correspondent ? { correspondent: a.correspondent } : {}),
        ...(a.document_type ? { documentType: a.document_type } : {}),
        ...(a.analyse ? {} : { skipAnalysis: true }),
      });
      if (res.status === 'rejected' || res.status === 'failed') throw new ToolError(`Not added: ${res.reason ?? res.status}`);
      return {
        status: res.status,
        ...(res.documentId ? { document_id: res.documentId, url: t.ctx.documentLink(res.documentId) } : {}),
        ...(res.status === 'duplicate' ? { note: 'The same file is already in the archive' } : {}),
        ...(res.taskId ? { task_id: res.taskId } : {}),
      };
    },
  }),
];

/** The tools the scope may use (and that are available here). */
export function toolsFor(t: Pick<ToolContext, 'ctx' | 'rag' | 'scope'>): ToolDef[] {
  return TOOLS.filter((tool) => (tool.name !== 'upload_document' || !companion(t) || hasScope(t.scope, 'read')) && hasScope(t.scope, tool.scope) && (!tool.available || tool.available(t))).map((tool) => {
    if (tool.name === 'search_documents') return { ...tool, input: companion(t) ? companionSearch : builtinSearch };
    if (!companion(t)) return tool;
    if (tool.name === 'bulk_edit_documents' && !hasScope(t.scope, 'delete')) return { ...tool, input: restrictedBulk };
    if (tool.name === 'update_document')
      return define({
        ...tool,
        input: editInput,
        annotations: { ...tool.annotations, destructiveHint: true, idempotentHint: false },
        description:
          'Edit a document. Resolve labels by name or ID. Use clear explicitly. Creating labels requires create_missing_metadata, metadata and mcpManage. To create a missing path provide storage_path_template.',
        run: async (a, context) => {
          const { changed, updated } = await editCompanion(a, context);
          const names = await namesFor(context, [updated]);
          return {
            id: updated.id,
            changed,
            document: {
              ...summary(updated, names, context.ctx),
              // Preserve numeric storage_path for existing edit clients.
              storage_path: updated.storage_path ?? null,
              storage_path_name: names.paths.get(updated.storage_path ?? 0) ?? null,
              custom_fields: customFieldValues(updated, names, true),
            },
          };
        },
      });
    if (tool.name === 'upload_document')
      return define({
        ...tool,
        input: uploadInput,
        run: async (args, context) => {
          const state = await uploadCompanion(args, context);
          if (state.status !== 'SUCCESS' || !('document_id' in state) || !state.document_id) return state;
          try {
            const d = await documentOf(context, state.document_id);
            const names = await namesFor(context, [d]);
            return {
              ...state,
              document: {
                ...summary(d, names, context.ctx),
                modified: d.modified,
                original_file_name: d.original_file_name,
                archived_file_name: d.archived_file_name,
                mime_type: d.mime_type,
                content_length: d.content?.length ?? 0,
                custom_fields: customFieldValues(d, names, true),
              },
            };
          } catch {
            return { ...state, document_unavailable: true, retry_upload: false };
          }
        },
        description:
          'Send exactly one file_name or filename and one text_content or content_base64. file_name waits by default, filename forwards by default. Waiting requires read and mcpManage. Identical originals are skipped. Keep review_required files and ask before resubmitting with reviewed_against. Check coverage for missing text or checksums. Check task status before retrying.',
      });
    return tool;
  });
}

/** The JSON schema of a tool's input, as MCP lists it. */
export function inputSchema(tool: ToolDef): Record<string, unknown> {
  const schema = z.toJSONSchema(tool.input, { io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

/** Run a tool: return native MCP binary content or JSON with its text fallback. */
export async function callTool(
  tool: ToolDef,
  args: unknown,
  t: ToolContext,
): Promise<{
  content: ({ type: 'text'; text: string } | BinaryBlock)[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}> {
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    return { content: [{ type: 'text', text: `Invalid arguments – ${issues}` }], isError: true };
  }
  try {
    const result = (await tool.run(parsed.data, t)) as Record<string, unknown>;
    if (result instanceof BinaryResult) return { content: result.description
      ? [result.block,{type:'text',text:result.description}] : [result.block] };
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  } catch (err) {
    const message = err instanceof ToolError ? err.message : companion(t) ? 'Companion request failed. Check permissions and current state.' : describeError(err);
    return { content: [{ type: 'text', text: message }], isError: true };
  }
}
