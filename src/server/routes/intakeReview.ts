import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename } from 'node:fs/promises';
import { join, extname } from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { ReviewRow, ReviewDetail } from '../../shared/intakeReview.js';
import type { Services } from '../http/app.js';
import { HttpProblem } from '../http/helpers.js';
import { renderPdfPage, sniffType } from '../archive/files.js';
import { intakeConfig, previewMail } from '../intake/mail.js';
import { loadScan, record, reviewScope, exclusive } from '../intake/worker.js';
import { checkDuplicates } from '../processing/duplicates.js';
import { validate } from './intakeRules.js';

const endpoint = '/api/intake-review';
const folder = z.enum(['review', 'deferred', 'duplicates']);
const key = z.object({ folder, id: z.uuid(), revision: z.string().regex(/^[a-f0-9]{64}$/) });
const number = z.number().int().positive();
const fields = z.strictObject({
  correspondent: number.optional(),
  document_type: number.optional(),
  storage_path: number.optional(),
  tags: z
    .array(number)
    .max(25)
    .refine((a) => a.length === new Set(a).size)
    .optional(),
});
const mail = z.object({
  account: z.string(),
  uid: number,
  uidValidity: z.string().regex(/^\d+$/),
  evidence: z.array(z.enum(['subject', 'body', 'attachment_text', 'attachment_ocr', 'attachment_bytes'])).default([]),
});
const schema = z.object({
  target: z.string(),
  scope: z.string(),
  filename: z
    .string()
    .max(512)
    .regex(/^[^/\\\p{Cc}]+\.(pdf|jpg|jpeg|png|tiff?)$/iu),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.string().regex(/^[a-z_]+$/),
  text: z.string().max(200000).optional(),
  pages: number.optional(),
  existing_id: number.optional(),
  rule: z.string().optional(),
  proposed: fields.optional(),
  mail: mail.optional(),
});
const mutation = key
  .extend({ op: z.enum(['defer', 'restore', 'submit']), fields: fields.optional(), compare: number.optional() })
  .strict();
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const conflict = () => new HttpProblem(409, 'Review changed or busy');
const enabledStatuses = [
  'matched',
  'unclear_reference',
  'ambiguous_mail',
  'no_mail',
  'no_rule',
  'conflicting_rules',
  'rule_review',
  'same_text',
  'similar_text',
  'uncertain_ocr',
];
async function ensure(dir: string) {
  if (!(await lstat(dir)).isDirectory()) throw conflict();
}
async function protect<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpProblem) throw e;
    throw new HttpProblem(503, 'Review unavailable');
  }
}
export const intakeReviewRoutes =
  ({ ctx }: Services): FastifyPluginAsync =>
  async (fastify) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const config = { auth: 'session' as const };
    async function settings() {
      const file = process.env.PAPERLESS_AI_INTAKE_CONFIG;
      if (!file || ctx.archiveMode() !== 'paperless' || !ctx.archiveConfigured() || !ctx.cfg.setupCompleted) return;
      const cfg = intakeConfig.parse(JSON.parse(await readFile(file, 'utf8')));
      if (!cfg.reviewDesk) return;
      await ensure(cfg.root);
      return { ...cfg, target: sha(ctx.cfg.paperless.url), scope: reviewScope(cfg) };
    }
    async function state(cfg: NonNullable<Awaited<ReturnType<typeof settings>>>, f: ReviewRow['folder'], id: string) {
      const parent = join(cfg.root, f);
      const dir = join(parent, id);
      await ensure(parent);
      await ensure(dir);
      const raw = await loadScan(join(dir, 'status.json'), 1500000);
      const data = schema.parse(JSON.parse(raw.toString()));
      if (data.scope !== cfg.scope || data.target !== cfg.target) throw conflict();
      const row: ReviewRow = { folder: f, id, revision: sha(raw), filename: data.filename, status: data.status };
      return { data, row, dir, cfg };
    }
    async function resolve(k: z.output<typeof key>) {
      const cfg = await settings();
      if (!cfg) throw conflict();
      const entry = await state(cfg, k.folder, k.id);
      if (entry.row.revision !== k.revision) throw conflict();
      return entry;
    }
    async function original({ dir, data }: Awaited<ReturnType<typeof resolve>>) {
      const bytes = await loadScan(
        join(dir, 'source' + extname(data.filename).toLowerCase()),
        Math.min(32, ctx.cfg.archive.builtin.maxUploadMb) * 1024 * 1024,
      );
      if (sha(bytes) !== data.digest) throw conflict();
      return bytes;
    }
    const canSubmit = (r: ReviewRow) => r.folder === 'review' && enabledStatuses.includes(r.status);
    app.get(
      endpoint,
      {
        config,
        schema: {
          querystring: key
            .extend({ view: z.enum(['detail', 'image', 'mail']), page: z.coerce.number().int().min(1).max(1000).default(1) })
            .optional()
            .or(z.strictObject({})),
        },
      },
      async (req, reply) => {
        reply.header('Cache-Control', 'no-store');
        return protect(async () => {
          const q = req.query;
          if (!q || !('view' in q)) {
            const cfg = await settings();
            if (!cfg) return { enabled: false };
            const rows: ReviewRow[] = [];
            let skipped = 0;
            for (const f of folder.options) {
              const parent = join(cfg.root, f);
              try {
                await ensure(parent);
              } catch (e) {
                if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
                throw e;
              }
              for (const id of await readdir(parent)) {
                if (!z.uuid().safeParse(id).success) continue;
                try {
                  rows.push((await state(cfg, f, id)).row);
                } catch {
                  skipped++;
                }
              }
            }
            let active: string | undefined;
            if ((await readdir(cfg.root)).includes('active')) {
              active = 'busy';
              try {
                const dir = join(cfg.root, 'active');
                await ensure(dir);
                const state = JSON.parse((await loadScan(join(dir, 'status.json'), 1500000)).toString());
                if (state.status === 'pending') active = 'pending';
              } catch {
                /* Worker can be in the middle of a move. */
              }
            }
            return { enabled: true, rows, skipped, active, editor: !!(cfg.rulesFile && cfg.ruleEditor) };
          }
          const entry = await resolve(key.parse(q));
          const { row, data, cfg } = entry;
          if (q.view === 'mail') {
            if (!data.mail) throw conflict();
            return previewMail(cfg, data.mail, AbortSignal.timeout(30000));
          }
          const bytes = await original(entry);
          if (q.view === 'image') {
            const type = sniffType(bytes);
            let image: Buffer | null = null;
            if (type === 'application/pdf') image = await renderPdfPage(bytes, q.page - 1, 1100);
            else if (type && ['image/png', 'image/jpeg', 'image/tiff'].includes(type)) {
              const sharp = (await import('sharp')).default;
              image = await sharp(bytes, { page: q.page - 1, limitInputPixels: 50000000 })
                .resize({ width: 1100, height: 1600, fit: 'inside', withoutEnlargement: true })
                .webp()
                .toBuffer();
            }
            if (!image) throw conflict();
            return reply.type('image/webp').send(image);
          }
          const doc = data.existing_id ? await ctx.paperless().getDocument(data.existing_id) : undefined;
          const detail: ReviewDetail = {
            ...row,
            text: data.text ?? '',
            pages: Math.min(data.pages ?? 1, 1000),
            fields: data.proposed ?? {},
            rule: data.rule,
            canSubmit: canSubmit(row) && !!data.text?.trim(),
            existing: doc ? { id: doc.id, title: doc.title, text: (doc.content ?? '').slice(0, 200000) } : undefined,
            mail: data.mail ? { account: data.mail.account, uid: data.mail.uid, evidence: data.mail.evidence } : undefined,
          };
          return detail;
        });
      },
    );
    app.post(endpoint, { config, schema: { body: mutation } }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return protect(async () => {
        const k = req.body;
        const { cfg } = await resolve(k);
        return exclusive(cfg.root, async () => {
          const entry = await resolve(k);
          const { dir, data, row } = entry;
          if (k.op !== 'submit') {
            if (k.op === 'restore' ? row.folder !== 'deferred' : row.folder !== 'review') throw conflict();
            const destination = join(cfg.root, k.op === 'restore' ? 'review' : 'deferred');
            await mkdir(destination, { recursive: true, mode: 0o700 });
            await ensure(destination);
            await rename(dir, join(destination, randomUUID()));
            return { status: k.op };
          }
          if (!canSubmit(row) || !data.text?.trim() || !k.fields || data.existing_id !== k.compare) throw conflict();
          const api = ctx.paperless();
          const signal = AbortSignal.timeout(180000);
          const bytes = await original(entry);
          if (!['application/pdf', 'image/png', 'image/jpeg', 'image/tiff'].includes(sniffType(bytes) ?? '')) throw conflict();
          const values = k.fields;
          await validate(ctx, { action: { type: 'assign', fields: values } });
          const [check] = await checkDuplicates(ctx, [{ digest: data.digest, text: data.text }], signal);
          if (check.match?.reason === 'identical_file' || check.match?.existing_id !== k.compare) throw conflict();
          if (!check.coverage.checksums || check.coverage.missing_archive_text) throw new HttpProblem(409, 'incomplete_archive');
          const active = join(cfg.root, 'active');
          await resolve(k);
          if (api !== ctx.paperless() || (await readdir(cfg.root)).includes('active')) throw conflict();
          const form = new FormData();
          for (const tag of values.tags ?? []) form.append('tags', String(tag));
          for (const f of ['correspondent', 'document_type', 'storage_path'] as const)
            if (values[f]) form.append(f, String(values[f]));
          form.append('document', new Blob([new Uint8Array(bytes)]), data.filename);
          signal.throwIfAborted();
          await rename(dir, active);
          const next = {
            filename: data.filename,
            digest: data.digest,
            target: cfg.target,
            scope: cfg.scope,
            proposed: values,
            manual: true,
            mail: data.mail,
          };
          await record(active, { ...next, status: 'unconfirmed' });
          const response = await api.req<unknown>('/documents/post_document/', {
            method: 'POST',
            body: form,
            signal,
            retries: 0,
            timeoutMs: 120000,
          });
          const task = z
            .union([z.string().min(1), z.object({ task_id: z.string().min(1) }).transform((v) => v.task_id)])
            .parse(response);
          await record(active, { ...next, status: 'pending', task });
          return { status: 'pending' };
        });
      });
    });
  };
