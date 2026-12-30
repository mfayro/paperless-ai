import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { logger } from '../logger.js';
import { taskStatus } from '../mcp/companion.js';
import type { OcrService } from '../ocr/service.js';
import { checkDuplicates } from '../processing/duplicates.js';
import { readMemory, selectRules } from './rules.js';
import { intakeConfig, matchMail, references, type IntakeConfig } from './mail.js';

const log = logger.child({ module: 'intake' });
const allowed = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.tiff', '.tif']);
const pending = z.object({ status: z.literal('pending'), task: z.string().min(1), digest: z.string(), target: z.string() }).passthrough();

export async function record(dir: string, state: object) {
  const tmp=join(dir, randomUUID()+'.tmp');
  await writeFile(tmp, JSON.stringify(state), { mode: 0o600, flush: true,flag:'wx' });
  await rename(tmp, join(dir, 'status.json'));
}

export async function loadScan(path: string, limit: number) {
  if (!(await lstat(path)).isFile()) throw new Error('Unsupported file');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > limit) throw new Error('Invalid scan');
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(data, offset, stat.size - offset);
      if (!bytesRead) throw new Error('Incomplete file');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('File changed');
    return data;
  } finally { await handle.close(); }
}

export function reviewScope(config: IntakeConfig) {
 return createHash('sha256').update(JSON.stringify([config.root,config.accounts,config.rulesFile])).digest('hex');
}

// One consumer per private spool. A directory claim is exclusive across ticks and restarts.
// Unknown submissions stay in active until an operator reconciles them. Never repeat a POST.
const busy=new Set<string>();
export async function exclusive<T>(root:string,run:()=>Promise<T>){
 if(busy.has(root))throw new Error('Intake busy');
 busy.add(root);
 try{return await run()}finally{busy.delete(root)}
}
export class ScanIntake {
  constructor(
    private readonly ctx: AppContext,
    private readonly ocr: Pick<OcrService, 'readFile'>,
    private readonly config: IntakeConfig,
    private readonly lookup = matchMail,
  ) {}

  async once(signal: AbortSignal) {return exclusive(this.config.root,()=>this.process(signal))}
  private async process(signal: AbortSignal) {
    if (this.ctx.archiveMode() !== 'paperless' || !this.ctx.archiveConfigured() || !this.ctx.cfg.setupCompleted) return;
    const { root, accounts, autoImport } = this.config;
    const target = createHash('sha256').update(this.ctx.cfg.paperless.url).digest('hex');
    const api = this.ctx.paperless();
    const active = join(root, 'active');
    const incoming = join(root, 'incoming');
    for (const dir of [root, incoming, join(root, 'review'), join(root, 'completed'), join(root, 'duplicates')]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid spool');
    }
    const finish = async (folder: string, status: string, detail: object = {}) => {
      await record(active, { ...detail, status });
      await rename(active, join(root, folder, randomUUID()));
      log.info({ status }, 'Scan intake');
      return status;
    };
    if ((await readdir(root)).includes('active')) {
      if (!(await lstat(active)).isDirectory()) throw new Error('Invalid active directory');
      const state = pending.parse(JSON.parse(await readFile(join(active, 'status.json'), 'utf8')));
      if (state.target !== target) throw new Error('Archive changed');
      const task = await taskStatus({ ctx: this.ctx, signal }, state.task);
      if (['FAILURE', 'FAILED', 'REVOKED'].includes(task.status)) return finish('review', 'failed', state);
      if (task.status !== 'SUCCESS' || !task.document_id) return 'pending';
      const doc = await api.getDocument(task.document_id);
      if (!doc.versions?.some(v => v.checksum === state.digest)) throw new Error('Unconfirmed original');
      return finish('completed', 'imported', { ...state, document_id: doc.id });
    }
    const file = (await readdir(incoming, { withFileTypes: true })).find(f =>
      f.isFile() && !f.name.startsWith('.') && !/[\\\p{Cc}]/u.test(f.name) && allowed.has(extname(f.name).toLowerCase()));
    if (!file) return;
    await mkdir(active, { mode: 0o700 });
    const path = join(active, 'source' + extname(file.name).toLowerCase());
    await rename(join(incoming, file.name), path);
    let stage = 'invalid_file';
    let submitting = false;
    const details: Record<string, unknown> = { filename: file.name };
    if (this.config.reviewDesk) Object.assign(details,{target,scope:reviewScope(this.config)});
    try {
      const data = await loadScan(path, Math.min(32, this.ctx.cfg.archive.builtin.maxUploadMb) * 1024 * 1024);
      const digest = createHash('sha256').update(data).digest('hex');
      details.digest = digest;
      stage = 'ocr_error';
      const result = await this.ocr.readFile(data, { label: 'Scan', signal });
      if (this.config.reviewDesk && result.text.length<=200000) {
        details.text=result.text;
        details.pages=result.totalPages;
      }
      if (!result.totalPages || result.pages.length !== result.totalPages || result.pages.some(p => !p.text.trim() || !(p.meanScore >= 0.8))
          || result.text.trim().length < 20 || result.text.length > 200000) return finish('review', 'uncertain_ocr', details);
      stage = 'archive_error';
      const [check] = await checkDuplicates(this.ctx, [{ digest, text: result.text }], signal);
      if (check.match) return finish(check.match.reason === 'identical_file' ? 'duplicates' : 'review',
        check.match.reason, { ...details, existing_id: check.match.existing_id });
      if (!check.coverage.checksums || check.coverage.missing_archive_text) return finish('review', 'incomplete_archive', details);
      const refs = references(result.text);
      const extended = accounts.some(a => a.matchContent);
      if (refs.length > 1 || (!refs.length && !extended)) return finish('review', 'unclear_reference', details);
      stage = 'mail_error';
      const hits = extended
        ? await this.lookup(accounts, refs[0] ?? '', signal, { digest, ocr: this.ocr })
        : await this.lookup(accounts, refs[0], signal);
      if (hits.length !== 1) return finish('review', hits.length ? 'ambiguous_mail' : 'no_mail', details);
      const hit = hits[0];
      details.mail = { account: hit.account, uidValidity: hit.uidValidity, uid: hit.uid, evidence: hit.evidence };
      const form = new FormData();
      const rulesFile = this.config.rulesFile;
      if (rulesFile) {
        stage = 'rules_error';
        const book = await readMemory(rulesFile);
        details.revision = book.revision;
        const matches = selectRules(book, hit, result.text);
        if (matches.length !== 1) return finish('review', matches.length ? 'conflicting_rules' : 'no_rule', details);
        const { id, action } = matches[0];
        details.rule = id;
        if (action.type === 'review') return finish('review', 'rule_review', details);
        details.proposed = action.fields;
        for (const tag of action.fields.tags ?? []) form.append('tags', String(tag));
        for (const field of ['document_type', 'correspondent', 'storage_path'] as const) {
          const value = action.fields[field];
          if (value) form.append(field, String(value));
        }
      }
      if (!autoImport) return finish('review', 'matched', details);
      stage = 'changed';
      const current = await loadScan(path, data.length);
      if (!current.equals(data) || api !== this.ctx.paperless() || this.ctx.archiveMode() !== 'paperless') throw new Error();
      if (rulesFile && (await readMemory(rulesFile)).revision !== details.revision) return finish('review', 'rules_changed', details);
      form.append('document', new Blob([new Uint8Array(data)]), file.name);
      delete details.text;
      await record(active, { ...details, status: 'unconfirmed', target });
      signal.throwIfAborted();
      submitting = true;
      const response = await api.req<unknown>('/documents/post_document/', {
        method: 'POST', body: form, signal, retries: 0, timeoutMs: 120000,
      });
      const task = z.union([z.string().min(1), z.object({ task_id: z.string().min(1) }).transform(v => v.task_id)]).parse(response);
      await record(active, { ...details, status: 'pending', target, task });
      return 'pending';
    } catch {
      if (submitting) throw new Error('Check submission');
      return finish('review', stage, details);
    }
  }
}

export function startIntake(ctx: AppContext, ocr: OcrService) {
  const file = process.env.PAPERLESS_AI_INTAKE_CONFIG;
  if (!file || ctx.archiveMode() !== 'paperless') return;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void>;
  const tick = async () => {
    let delay = 60000;
    try {
      const config = intakeConfig.parse(JSON.parse(await readFile(file, 'utf8')));
      delay = config.intervalSeconds * 1000;
      const worker = new ScanIntake(ctx, ocr, config);
      await worker.once(AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]));
    } catch {
      log.warn('Intake paused: check configuration and active case before retrying');
    }
    if (!controller.signal.aborted) timer = setTimeout(() => { running = tick(); }, delay);
  };
  running = tick();
  return async () => { controller.abort(); clearTimeout(timer); await running; };
}
