import { useEffect, useState } from 'react';
import { Check, GraduationCap, Pencil, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import type { IntakeBoard, IntakeFields, IntakeIdea, IntakeRule } from '@shared/intakeRules';
import { ApiError, get, post } from '../lib/api';
import { t } from '../lib/i18n';
import { useMetadata } from '../lib/metadata';
import { Alert, Badge, Button, Card, Field, Input, Modal, Select, Skeleton, Textarea, useConfirm, useToast } from './ui';

const url = '/api/intake-rules';
const title = t('Learning rules');
type Editor = { item: IntakeRule; create: boolean; idea?: number; text: string; fields: IntakeFields };

function assignmentChoices(meta: ReturnType<typeof useMetadata>) {
  return [
    ['correspondent', t('Correspondent'), meta.correspondents],
    ['document_type', t('Document type'), meta.documentTypes],
    ['storage_path', t('Storage path'), meta.storagePaths ?? []],
  ] as const;
}
export function IntakeAssignments({ fields, change }: { fields: IntakeFields; change: (fields: IntakeFields) => void }) {
  const meta = useMetadata();
  const choices = assignmentChoices(meta);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {choices.map(([key, label, list]) => (
        <Field label={label} key={key}>
          <Select value={fields[key] ?? ''} onChange={(e) => change({ ...fields, [key]: Number(e.target.value) || undefined })}>
            <option value="">{t('Unspecified')}</option>
            {list.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </Select>
        </Field>
      ))}
      <Field label="Tags">
        <Select
          value=""
          onChange={(e) => {
            if (e.target.value) change({ ...fields, tags: [...(fields.tags ?? []), Number(e.target.value)] });
          }}
        >
          <option value="">{t('Add tag')}</option>
          {meta.tags
            .filter((t) => !fields.tags?.includes(t.id))
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
        </Select>
      </Field>
      <div className="flex flex-wrap gap-1 sm:col-span-2">
        {fields.tags?.map((id) => (
          <Button
            key={id}
            size="sm"
            variant="subtle"
            onClick={() => change({ ...fields, tags: fields.tags?.filter((x) => x !== id) })}
          >
            {meta.tagName(id)} ×
          </Button>
        ))}
      </div>
    </div>
  );
}
export function IntakeRules({ seed, done }: { seed?: IntakeRule; done?: () => void } = {}) {
  const meta = useMetadata();
  const confirm = useConfirm();
  const toast = useToast();
  const [board, setBoard] = useState<IntakeBoard>();
  const [editor, edit] = useState<Editor | undefined>(() =>
    seed ? { item: seed, fields: seed.action.type === 'assign' ? seed.action.fields : {}, create: true, text: '' } : undefined,
  );
  const close = () => {
    edit(undefined);
    done?.();
  };
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [refresh, reload] = useState(0);
  const [search, find] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    get<IntakeBoard>(url, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setBoard(data);
          fail('');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) fail(t('Check the configuration and file permissions.'));
      });
    return () => controller.abort();
  }, [refresh]);

  const retry = (
    <Button size="sm" disabled={busy} icon={<RefreshCw className="size-4" />} onClick={() => reload(refresh + 1)}>
      {t('Reload')}
    </Button>
  );
  if (!board)
    return error ? (
      <Card title={title} actions={retry}>
        <Alert tone="danger">{error}</Alert>
      </Card>
    ) : (
      <Skeleton className="h-52" />
    );
  if (!board.enabled)
    return (
      <Card icon={<GraduationCap />} title={title} actions={retry}>
        <p className="text-sm">
          {t('Rule management is off. Configure rulesFile and enable ruleEditor for the scanner intake.')}
        </p>
      </Card>
    );

  const choices = assignmentChoices(meta);
  const caption = (f: IntakeFields) =>
    [
      ...choices.map(([key, label, list]) => f[key] && label + ' · ' + (list.find((x) => x.id === f[key])?.name ?? '#' + f[key])),
      ...(f.tags ?? []).map((tag) => '#' + (meta.tags.find((x) => x.id === tag)?.name ?? tag)),
    ]
      .filter(Boolean)
      .join('   /   ');
  const hand = t('Hold for review');
  function openEditor(rule?: IntakeRule, idea?: IntakeIdea) {
    fail('');
    const fields = idea?.fields ?? (rule?.action.type === 'assign' ? rule.action.fields : {});
    const item: IntakeRule = rule ?? {
      id: idea ? 'edit-' + idea.id : '',
      approved: false,
      sender: '',
      account: board!.accounts.length === 1 ? board!.accounts[0] : '',
      scanContains: [],
      action: { type: 'assign', fields },
    };
    edit({ item, fields, create: !rule, idea: idea?.id, text: item.scanContains.join('\n') });
  }
  async function save(change: object) {
    setBusy(true);
    fail('');
    try {
      const result = await post<IntakeBoard>(url, { revision: board!.revision, change });
      setBoard(result);
      close();
      toast.success(t('Decision saved'));
    } catch (e) {
      fail(
        e instanceof ApiError && e.status === 409
          ? t('Outdated version or duplicate ID. Keep a copy and reload.')
          : t('Not saved. Check input, metadata and write access.'),
      );
    } finally {
      setBusy(false);
    }
  }
  const action =
    editor?.item.action.type === 'review'
      ? { type: 'review' as const }
      : { type: 'assign' as const, fields: editor?.fields ?? {} };
  const phrases =
    editor?.text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
  const valid =
    editor &&
    /^[\w-]{1,48}$/.test(editor.item.id) &&
    board.accounts.includes(editor.item.account) &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(editor.item.sender) &&
    phrases.length > 0 &&
    phrases.length <= 8 &&
    phrases.every((s) => s.length >= 4 && s.length <= 120) &&
    (action.type === 'review' || !!caption(editor.fields));
  const submit = (op: 'draft' | 'approve') => {
    if (!editor || !valid) return;
    const { id, account, sender } = editor.item;
    void save({
      op,
      create: editor.create,
      idea: editor.idea,
      item: { id, account, sender: sender.trim(), scanContains: phrases, action },
    });
  };
  const active = board.rules.filter((r) => r.approved).length;
  const filtered = board.rules.filter((r) =>
    [r.id, r.sender, r.account, ...r.scanContains].join(' ').toLowerCase().includes(search.trim().toLowerCase()),
  );
  const patch = (change: Partial<IntakeRule>) => editor && edit({ ...editor, item: { ...editor.item, ...change } });
  return (
    <div className="space-y-5">
      {!seed && (
        <>
          {' '}
          <Card
            icon={<GraduationCap />}
            title={title}
            actions={
              <div className="flex flex-wrap gap-2">
                {retry}
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Plus className="size-4" />}
                  disabled={busy}
                  onClick={() => openEditor()}
                >
                  {t('New rule')}
                </Button>
              </div>
            }
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={board.autoImport ? 'warn' : 'info'}>
                {board.autoImport ? t('Automatic import') : t('Review only')}
              </Badge>
              <span className="text-sm text-muted">
                {board.autoImport ? t('Approvals affect future scans.') : t('Approved rules only propose changes.')}
              </span>
            </div>
            {error && !editor && (
              <Alert tone="danger" className="mt-3">
                {error}
              </Alert>
            )}
          </Card>
          <Card
            title={t('From corrections')}
            actions={<Badge tone="accent">{board.ideas.length}</Badge>}
            description={t('Changes from history. Only applied after approval.')}
          >
            {!board.ideas.length && (
              <p className="text-sm text-muted">
                {t('No pending suggestions. New tags and changed assignments will appear here.')}
              </p>
            )}
            <div className="max-h-80 divide-y divide-border overflow-auto">
              {board.ideas.map((idea) => (
                <div key={idea.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0 flex-1 basis-52">
                    <strong className="text-sm">
                      {t('Document')} #{idea.document}
                    </strong>
                    <p className="mt-1 text-sm break-words text-muted">{caption(idea.fields)}</p>
                  </div>
                  <div className="flex gap-1">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save({ op: 'dismiss', idea: idea.id })}>
                      {t('Dismiss')}
                    </Button>
                    <Button size="sm" variant="subtle" disabled={busy} onClick={() => openEditor(undefined, idea)}>
                      {t('Review suggestion')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </Card>
          <Card
            title={t('Rule memory')}
            icon={<ShieldCheck />}
            actions={
              <Badge tone="success">
                {active} {t('active')}
              </Badge>
            }
          >
            {!!board.rules.length && (
              <Input
                aria-label={t('Search rules')}
                placeholder={t('Search by rule, sender or scan phrase')}
                value={search}
                onChange={(e) => find(e.target.value)}
              />
            )}
            {!filtered.length && (
              <p className="py-3 text-sm text-muted">
                {board.rules.length ? t('No results') : t('Your drafts and approvals will appear here.')}
              </p>
            )}
            <div className="divide-y divide-border">
              {filtered.map((r) => (
                <div key={r.id} className="space-y-2 py-4 text-sm break-words">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>{r.id}</strong>
                    <Badge tone={r.approved ? 'success' : 'neutral'}>{r.approved ? t('Approved') : t('Inactive')}</Badge>
                  </div>
                  <p>
                    {r.account} · {r.sender}
                  </p>
                  <p className="text-muted">
                    {r.scanContains.join(' + ')} → {r.action.type === 'review' ? hand : caption(r.action.fields)}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" disabled={busy} icon={<Pencil className="size-3.5" />} onClick={() => openEditor(r)}>
                      {t('Edit')}
                    </Button>
                    {r.approved && (
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={busy}
                        onClick={async () => {
                          if (
                            await confirm({
                              title: t('Revoke approval?'),
                              message: r.id + ' · ' + t('Existing documents are unchanged.'),
                              confirmLabel: t('Revoke'),
                              danger: true,
                            })
                          )
                            void save({ op: 'revoke', id: r.id });
                        }}
                      >
                        {t('Revoke')}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </>
      )}{' '}
      {editor && (
        <Modal
          open
          size="lg"
          title={editor.idea ? t('Review suggestion') : t('Edit rule')}
          onClose={() => !busy && close()}
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <Button disabled={busy} onClick={close}>
                {t('Cancel')}
              </Button>
              {!editor.item.approved && (
                <Button disabled={busy || !valid} onClick={() => submit('draft')}>
                  {t('Save draft')}
                </Button>
              )}
              <Button
                variant="primary"
                icon={<Check className="size-4" />}
                disabled={!valid}
                loading={busy}
                onClick={() => submit('approve')}
              >
                {t('Approve rule')}
              </Button>
            </div>
          }
        >
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('Rule ID')} hint={t('Letters, digits, _ and -')}>
                <Input
                  value={editor.item.id}
                  maxLength={48}
                  disabled={!editor.create}
                  onChange={(e) => patch({ id: e.target.value })}
                />
              </Field>
              <Field label={t('Mailbox')}>
                <Select value={editor.item.account} onChange={(e) => patch({ account: e.target.value })}>
                  <option value="">{t('Choose')}</option>
                  {board.accounts.map((a) => (
                    <option key={a}>{a}</option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label={t('Sender address')}>
              <Input
                type="email"
                placeholder="mail@example.invalid"
                value={editor.item.sender}
                onChange={(e) => patch({ sender: e.target.value })}
              />
            </Field>
            <Field label={t('Scan phrases')} hint={t('Use 1–8 lines of 4–120 characters each. All must match.')}>
              <Textarea rows={2} value={editor.text} onChange={(e) => edit({ ...editor, text: e.target.value })} />
            </Field>
            <Field label={t('Action')}>
              <Select
                value={action.type}
                onChange={(e) =>
                  patch({ action: e.target.value === 'review' ? { type: 'review' } : { type: 'assign', fields: editor.fields } })
                }
              >
                <option value="assign">{t('Assign metadata')}</option>
                <option value="review">{hand}</option>
              </Select>
            </Field>
            {action.type === 'assign' && (
              <IntakeAssignments fields={editor.fields} change={(fields) => edit({ ...editor, fields })} />
            )}
            <p className="rounded-xl bg-surface-2 p-3 text-sm break-words">
              {action.type === 'review' ? hand : caption(editor.fields) || t('Select at least one assignment.')}
            </p>
            {error && <Alert tone="danger">{error}</Alert>}
          </div>
        </Modal>
      )}
    </div>
  );
}
