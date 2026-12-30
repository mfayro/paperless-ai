import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { IntakeBoard, IntakeIdea, IntakeFields, IntakeRule } from '../../shared/intakeRules.js';
import type { AppContext } from '../context.js';
import type { Services } from '../http/app.js';
import { HttpProblem } from '../http/helpers.js';
import { intakeConfig } from '../intake/mail.js';
import { memory, readMemory, rule } from '../intake/rules.js';

const endpoint = '/api/intake-rules';
const id = z.number().int().positive();
const mutation = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('dismiss'), idea: id }),
  z.strictObject({ op: z.literal('revoke'), id: rule.shape.id }),
  z.strictObject({
    op: z.enum(['draft', 'approve']),
    item: rule.omit({ approved: true }),
    create: z.boolean(),
    idea: id.optional(),
  }),
]);
const body = z.strictObject({ revision: z.string().length(64), change: mutation });
const conflict = () => new HttpProblem(409, 'Die Regeln wurden geändert. Bitte neu laden.');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

// Use only positive changes. Never copy full document text, titles or removal actions into rules.
function suggestions(ctx: AppContext, ignored: number[]): IntakeIdea[] {
  const ideas: IntakeIdea[] = [];
  const seen = new Set<number>();
  for (const row of ctx.repos.history.list({ source: 'edit', pageSize: 100 }).items) {
    if (seen.has(row.documentId)) continue;
    seen.add(row.documentId);
    if (ignored.includes(row.id)) continue;
    const fields: IntakeFields = {};
    for (const key of ['correspondent', 'document_type', 'storage_path'] as const) {
      const value = id.safeParse(row.after[key]);
      if (value.success) fields[key] = value.data;
    }
    const tags = z.array(id).safeParse(row.after.tags);
    const added = tags.data?.filter((tag) => !row.before.tags?.includes(tag));
    if (added?.length && added.length <= 25) fields.tags = added;
    if (Object.keys(fields).length) ideas.push({ id: row.id, document: row.documentId, fields });
  }
  return ideas;
}

async function current(ctx: AppContext) {
  const configPath = process.env.PAPERLESS_AI_INTAKE_CONFIG;
  if (!configPath || ctx.archiveMode() !== 'paperless' || !ctx.archiveConfigured()) return;
  const config = intakeConfig.parse(JSON.parse(await readFile(configPath, 'utf8')));
  if (!config.ruleEditor || !config.rulesFile) return;
  const path = config.rulesFile;
  const book = await readMemory(path);
  const scope = hash(JSON.stringify([ctx.cfg.paperless.url, config]));
  const key = 'intake.dismissed.' + scope;
  const ignored = ctx.repos.kv.get<number[]>(key) ?? [];
  const board: IntakeBoard = {
    enabled: true,
    accounts: config.accounts.map((a) => a.id),
    autoImport: config.autoImport,
    revision: hash(scope + book.revision + JSON.stringify(ignored)),
    rules: book.rules,
    ideas: suggestions(ctx, ignored),
  };
  return { path, key, ignored, board };
}

export async function validate(ctx: AppContext, item: Pick<IntakeRule, "action">) {
  if (item.action.type === 'review') return;
  const { tags, correspondent, document_type, storage_path } = item.action.fields;
  const data = await ctx.metadata().snapshot();
  if (
    tags?.some((tag) => !data.tags.some((t) => t.id === tag)) ||
    (correspondent && !data.correspondents.some((c) => c.id === correspondent)) ||
    (document_type && !data.documentTypes.some((t) => t.id === document_type)) ||
    (storage_path && !(await ctx.metadata().extras()).storagePaths.some((p) => p.id === storage_path))
  )
    throw new HttpProblem(400, 'Unbekannte Metadaten. Bitte Auswahl prüfen.');
}

async function apply(ctx: AppContext, { change, revision }: z.output<typeof body>) {
  const state = await current(ctx);
  if (!state || state.board.revision !== revision) throw conflict();
  const { path, board, key, ignored } = state;
  const idea = 'idea' in change ? change.idea : undefined;
  if (idea && !board.ideas.some((i) => i.id === idea)) throw conflict();
  if (change.op !== 'dismiss') {
    const rules = board.rules;
    if (change.op === 'revoke') {
      const found = rules.find((r) => r.id === change.id);
      if (!found?.approved) throw conflict();
      found.approved = false;
    } else {
      const item = { ...change.item, approved: change.op === 'approve' };
      const index = rules.findIndex((r) => r.id === item.id);
      if (change.create !== index < 0 || (!item.approved && rules[index]?.approved)) throw conflict();
      if (!board.accounts.includes(item.account)) throw new HttpProblem(400, 'Unbekanntes Postfach.');
      await validate(ctx, item);
      if (index < 0) rules.push(item);
      else rules[index] = item;
    }
    const updated = memory.safeParse({ version: 1, rules });
    if (!updated.success) throw new HttpProblem(400, 'Ungültige Regeln oder mehr als 200 Einträge.');
    const data = JSON.stringify(updated.data, null, 2) + '\n';
    if (Buffer.byteLength(data) > 256 * 1024) throw new HttpProblem(400, 'Regeldatei zu groß.');
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, data, { mode: 0o600, flag: 'wx', flush: true });
      if ((await current(ctx))?.board.revision !== revision) throw conflict();
      await rename(tmp, path);
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
  if (idea) ctx.repos.kv.set(key, [...ignored, idea].slice(-200));
}

export const intakeRuleRoutes =
  ({ ctx }: Services): FastifyPluginAsync =>
  async (fastify) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    let writing = false;
    const unavailable = () => new HttpProblem(503, 'Regeldatei oder Konfiguration nicht verfügbar.');
    app.get(endpoint, { config: { auth: 'session' } }, async (_, reply) => {
      reply.header('Cache-Control', 'no-store');
      try {
        return (await current(ctx))?.board ?? { enabled: false };
      } catch {
        throw unavailable();
      }
    });
    app.post(endpoint, { config: { auth: 'session' }, schema: { body } }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (writing) throw conflict();
      writing = true;
      try {
        await apply(ctx, req.body);
        return (await current(ctx))?.board ?? { enabled: false };
      } catch (error) {
        if (error instanceof HttpProblem) throw error;
        throw unavailable();
      } finally {
        writing = false;
      }
    });
  };
