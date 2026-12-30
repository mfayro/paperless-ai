import { useEffect, useState } from 'react';
import { Inbox, RefreshCw, FileText, Clock, Check, Mail, GraduationCap } from 'lucide-react';
import type { ReviewRow, ReviewDetail, MailPreview } from '@shared/intakeReview';
import type { IntakeRule, IntakeFields } from '@shared/intakeRules';
import { ApiError, get, post } from '../lib/api';
import { t } from '../lib/i18n';
import { Alert, Badge, Button, Card, Modal, Skeleton, useConfirm, useToast } from './ui';
import { IntakeAssignments, IntakeRules } from './IntakeRules';

const url = '/api/intake-review';
const key = ({ id, revision, folder }: ReviewRow) => ({ id, revision, folder });
const link = (row: ReviewRow, view: string) => url + '?' + new URLSearchParams({ ...key(row), view });
type Board = { enabled: boolean; rows: ReviewRow[]; editor: boolean; skipped: number; active?: string };
const folders = { review: t('Needs a decision'), deferred: t('Deferred scans'), duplicates: t('Identical files') };
const reasons: Record<string, string> = {
  matched: t('Ready for manual approval'),
  identical_file: t('Original already archived'),
  same_text: t('Same OCR text'),
  similar_text: t('Similar OCR text'),
  unclear_reference: t('No unique reference'),
  uncertain_ocr: t('Check OCR quality'),
  no_mail: t('No matching email'),
  ambiguous_mail: t('Several matching emails'),
  no_rule: t('No applicable rule'),
  conflicting_rules: t('Multiple applicable rules'),
  rule_review: t('Held by a rule'),
  incomplete_archive: t('Incomplete archive comparison'),
  failed: t('Import failed'),
  mail_error: t('Mailbox unavailable'),
  ocr_error: t('OCR failed'),
  rules_error: t('Rules unavailable'),
  archive_error: t('Archive unavailable'),
  rules_changed: t('Rules changed'),
  changed: t('Scan changed'),
};
const reason = (r: ReviewRow) => reasons[r.status] ?? t('Manual inspection required');
const clues: Record<string, string> = {
  subject: t('Subject'),
  body: t('Message text'),
  attachment_text: t('Attachment text'),
  attachment_ocr: t('Attachment OCR'),
  attachment_bytes: t('Identical attachment'),
};
export function IntakeReview() {
  const [board, set] = useState<Board>();
  const [folder, choose] = useState<ReviewRow['folder']>('review');
  const [row, select] = useState<ReviewRow>();
  const [seed, learn] = useState<IntakeRule>();
  const [failed, fail] = useState(false);
  const [refresh, reload] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    get<Board>(url, c.signal)
      .then((b) => {
        if (!c.signal.aborted) {
          set(b);
          fail(false);
        }
      })
      .catch(() => {
        if (!c.signal.aborted) fail(true);
      });
    return () => c.abort();
  }, [refresh]);
  const rows = board?.rows ?? [];
  const shown = rows.filter((r) => r.folder === folder);
  return (
    <Card
      icon={<Inbox />}
      title={t('Scan inbox')}
      description={t('Review scans before they enter the archive.')}
      actions={
        <Button size="sm" icon={<RefreshCw className="size-4" />} onClick={() => reload((x) => x + 1)}>
          {t('Reload')}
        </Button>
      }
    >
      {failed ? (
        <Alert tone="danger">{t('Check the configuration and file permissions.')}</Alert>
      ) : !board ? (
        <Skeleton className="h-52" />
      ) : !board.enabled ? (
        <p className="text-sm">{t('Enable reviewDesk in the scanner configuration to review new scans.')}</p>
      ) : (
        <div className="space-y-4">
          {board.active && (
            <Alert tone="info">
              {board.active === 'pending'
                ? t('Upload pending. The archive will verify the original.')
                : t('Intake busy or blocked. Check the active case before retrying.')}
            </Alert>
          )}
          {!!board.skipped && (
            <Alert tone="warn">
              {board.skipped} · {t('Older or unreadable cases require a folder check.')}
            </Alert>
          )}
          <div className="flex flex-wrap gap-2">
            {(Object.keys(folders) as ReviewRow['folder'][]).map((f) => (
              <Button key={f} size="sm" variant={folder === f ? 'primary' : 'subtle'} onClick={() => choose(f)}>
                {folders[f]} · {rows.filter((r) => r.folder === f).length}
              </Button>
            ))}
          </div>
          {!shown.length ? (
            <p className="rounded-xl bg-surface-2 p-6 text-center text-sm">{t('No scans in this queue.')}</p>
          ) : (
            shown.map((r) => (
              <div key={r.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-border p-3">
                <FileText className="size-5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="break-all font-medium">{r.filename}</div>
                  <Badge tone={r.status === 'matched' ? 'success' : 'warn'}>{reason(r)}</Badge>
                </div>
                <Button size="sm" onClick={() => select(r)}>
                  {t('Inspect scan')}
                </Button>
              </div>
            ))
          )}
          {row && (
            <Review
              key={row.id}
              row={row}
              editor={board.editor}
              close={() => select(undefined)}
              finish={(rule) => {
                select(undefined);
                learn(rule);
                reload((x) => x + 1);
              }}
            />
          )}
          {seed && <IntakeRules seed={seed} done={() => learn(undefined)} />}
        </div>
      )}
    </Card>
  );
}
function Review({
  row,
  editor,
  close,
  finish,
}: {
  row: ReviewRow;
  editor: boolean;
  close: () => void;
  finish: (rule?: IntakeRule) => void;
}) {
  const [detail, show] = useState<ReviewDetail>();
  const [fields, change] = useState<IntakeFields>({});
  const [page, turn] = useState(1);
  const [imageError, hide] = useState(false);
  const [mail, display] = useState<MailPreview>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  const [remember, mark] = useState(false);
  const confirm = useConfirm(),
    toast = useToast();
  useEffect(() => {
    const c = new AbortController();
    get<ReviewDetail>(link(row, 'detail'), c.signal)
      .then((d) => {
        if (!c.signal.aborted) {
          show(d);
          change(d.fields);
        }
      })
      .catch(() => {
        if (!c.signal.aborted) fail(t('Scan unavailable. Reload the queue.'));
      });
    return () => c.abort();
  }, [row]);
  async function readMail() {
    wait(true);
    fail('');
    try {
      display(await get<MailPreview>(link(row, 'mail')));
    } catch {
      fail(t('Message unavailable. Check the mailbox.'));
    } finally {
      wait(false);
    }
  }
  async function decide(op: 'restore' | 'submit' | 'defer') {
    if (!detail || busy) return;
    if (
      op === 'submit' &&
      !(await confirm({
        title: t('Import this scan?'),
        message: detail.existing
          ? t('A similar document exists. Only continue for a separate version.')
          : t('This sends the original and selected metadata to Paperless-ngx, even in review mode.'),
        confirmLabel: t('Confirm import'),
        danger: !!detail.existing,
      }))
    )
      return;
    wait(true);
    fail('');
    try {
      await post(url, { ...key(row), op, ...(op === 'submit' ? { fields, compare: detail.existing?.id } : {}) });
      toast.success(op === 'submit' ? t('Upload pending. The archive will verify the original.') : t('Decision saved'));
      finish(
        op === 'submit' && remember
          ? {
              id: 'scan-' + row.id.slice(0, 8),
              approved: false,
              account: detail.mail?.account ?? '',
              sender: mail?.sender ?? '',
              scanContains: [],
              action: { type: 'assign', fields },
            }
          : undefined,
      );
    } catch (e) {
      if (e instanceof ApiError && e.body?.error === 'incomplete_archive')
        fail(t('Import blocked. The archive is missing original checksums or document text.'));
      else fail(t('Check the queue and archive before retrying. The scan or matching documents may have changed.'));
    } finally {
      wait(false);
    }
  }
  return (
    <Modal
      open
      size="xl"
      title={row.filename}
      onClose={() => !busy && close()}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={busy} onClick={close}>
            {t('Close')}
          </Button>
          {detail && row.folder !== 'duplicates' && (
            <Button
              disabled={busy}
              icon={<Clock className="size-4" />}
              onClick={() => decide(row.folder === 'review' ? 'defer' : 'restore')}
            >
              {row.folder === 'review' ? t('Defer scan') : t('Return to review')}
            </Button>
          )}
          {detail?.canSubmit && (
            <Button
              loading={busy}
              disabled={busy}
              variant="primary"
              icon={<Check className="size-4" />}
              onClick={() => decide('submit')}
            >
              {t('Approve import')}
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4 text-sm">
        <Badge tone="info">{reason(row)}</Badge>
        {detail ? (
          <>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="min-w-0 space-y-2">
                <strong>{t('Incoming scan')}</strong>
                {imageError ? (
                  <Alert tone="warn">{t('Preview unavailable')}</Alert>
                ) : (
                  <a
                    className="block cursor-zoom-in"
                    target="_blank"
                    rel="noreferrer"
                    href={link(row, 'image') + '&page=' + page}
                  >
                    <img
                      className="max-h-80 w-full rounded-lg border border-border bg-white object-contain"
                      src={link(row, 'image') + '&page=' + page}
                      alt={t('Incoming scan')}
                      onError={() => hide(true)}
                    />
                  </a>
                )}
                {detail.pages > 1 && (
                  <div className="flex items-center justify-center gap-2">
                    <Button
                      size="sm"
                      disabled={page === 1}
                      onClick={() => {
                        hide(false);
                        turn(page - 1);
                      }}
                    >
                      ←
                    </Button>
                    {page} / {detail.pages}
                    <Button
                      size="sm"
                      disabled={page === detail.pages}
                      onClick={() => {
                        hide(false);
                        turn(page + 1);
                      }}
                    >
                      →
                    </Button>
                  </div>
                )}
                <strong>{t('OCR text')}</strong>
                <pre className="max-h-52 overflow-auto rounded-lg bg-surface-2 p-3 font-sans whitespace-pre-wrap break-words">
                  {detail.text || '—'}
                </pre>
              </div>
              <div className="min-w-0 space-y-3">
                {detail.existing && (
                  <>
                    <strong>
                      {t('Archive comparison')} · #{detail.existing.id}
                    </strong>
                    <img
                      alt={detail.existing.title}
                      className="max-h-80 w-full rounded-lg bg-white object-contain"
                      src={'/api/documents/' + detail.existing.id + '/thumb'}
                    />
                    <p className="break-words">{detail.existing.title}</p>
                    <pre className="max-h-52 overflow-auto rounded-lg bg-surface-2 p-3 font-sans whitespace-pre-wrap break-words">
                      {detail.existing.text}
                    </pre>
                  </>
                )}
                {detail.mail && (
                  <div className="space-y-2 rounded-xl border border-border p-3 break-words">
                    <div className="flex gap-2">
                      <Mail className="size-4" />
                      {detail.mail.account} · #{detail.mail.uid}
                    </div>
                    <p>{detail.mail.evidence.map((e) => clues[e]).join(' · ')}</p>
                    {!mail ? (
                      <Button size="sm" disabled={busy} onClick={readMail}>
                        {t('View email and attachments')}
                      </Button>
                    ) : (
                      <>
                        <strong>{mail.subject}</strong>
                        <p>{mail.sender}</p>
                        {mail.body !== undefined ? (
                          <p className="max-h-48 overflow-auto whitespace-pre-wrap">{mail.body}</p>
                        ) : (
                          <p>{t('Only message headers are enabled.')}</p>
                        )}
                        {mail.attachments.map((a, i) => (
                          <details key={i}>
                            <summary className="cursor-pointer">
                              #{i + 1} · {a.type} · {Math.ceil(a.bytes / 1024)} KiB
                            </summary>
                            {a.preview && <img alt={a.type} src={'data:image/webp;base64,' + a.preview} />}
                            <p className="max-h-40 overflow-auto whitespace-pre-wrap">{a.text || t('No text preview')}</p>
                          </details>
                        ))}
                      </>
                    )}
                  </div>
                )}
                {detail.rule && (
                  <Badge tone="accent">
                    {t('Applied rule')} · {detail.rule}
                  </Badge>
                )}
                {!detail.canSubmit && <Alert tone="warn">{t('Import locked. Review the reason above.')}</Alert>}
                {detail.canSubmit && !detail.existing && <IntakeAssignments fields={fields} change={change} />}
              </div>
            </div>
            {detail.canSubmit && detail.existing && <IntakeAssignments fields={fields} change={change} />}
            {detail.canSubmit && editor && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={remember} onChange={(e) => mark(e.target.checked)} />
                <GraduationCap className="size-4" />
                {t('Open these assignments in the rule editor after submission.')}
              </label>
            )}
          </>
        ) : (
          !error && <Skeleton className="h-52" />
        )}
        {error && <Alert tone="danger">{error}</Alert>}
      </div>
    </Modal>
  );
}
