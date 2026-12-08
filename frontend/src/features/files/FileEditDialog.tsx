import { WorkspaceDialogHeading } from '@/components/WorkspaceDialogHeading';
import { ActionIcon } from './ActionIcon';
import { useEffect, useRef, useState } from 'react';
import { ShareAccessList } from './ShareAccessList';
import { sileo } from '@/lib/notifications';
import { authenticatedFetch } from '@/lib/api-client';
import type { FileEditDialogProps, ResolvedShareRecipient } from '@/types';
import { isShareRecipient } from './is-share-recipient';
import { canInviteByEmail, isShareGrantResult } from './share-invitations';

export function FileEditDialog({ file, mode, copy, onClose, onSaved }: FileEditDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(mode === 'rename' ? file.name : '');
  const [role, setRole] = useState('READER');
  const [shareVersion, setShareVersion] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [conflictId, setConflictId] = useState<string | null>(null);
  const [resolved, setResolved] = useState<ResolvedShareRecipient | null>(null);
  const [lookupState, setLookupState] = useState<'idle' | 'loading' | 'missing' | 'error' | 'ready'>('idle');
  const [lookupVersion, setLookupVersion] = useState(0);
  const matchingRecipient = resolved?.identifier === value.trim() ? resolved.recipient : null;
  const invitingByEmail = mode === 'share' && !matchingRecipient && canInviteByEmail(value, lookupState);
  useEffect(() => {
    if (mode !== 'share') return;
    const identifier = value.trim();
    setResolved(null);
    if (identifier.length < 3) { setLookupState('idle'); return; }
    setLookupState('loading');
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const response = await authenticatedFetch(`/api/files/${encodeURIComponent(file.id)}/recipients?identifier=${encodeURIComponent(identifier)}`, { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (response.status === 404) { setLookupState('missing'); return; }
          if (!response.ok) throw new Error();
          const payload: unknown = await response.json();
          if (!isShareRecipient(payload)) throw new Error();
          if (!controller.signal.aborted) { setResolved({ identifier, recipient: payload }); setLookupState('ready'); }
        } catch { if (!controller.signal.aborted) setLookupState('error'); }
      })();
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [file.id, mode, value, lookupVersion]);
  useEffect(() => { dialog.current?.showModal(); input.current?.focus(); if (mode === 'rename') input.current?.select(); }, [mode]);
  async function save() {
    if (busy) return;
    if (mode === 'share' && !matchingRecipient && !invitingByEmail) return;
    if (mode === 'rename' && (!value.trim() || /[\\/\u0000-\u001f\u007f]/u.test(value))) { setError(copy.folderNameInvalid); return; }
    setBusy(true); setError('');
    try {
      const response = await authenticatedFetch(`/api/files/${encodeURIComponent(file.id)}${mode === 'share' ? '/permissions' : ''}`, {
        method: mode === 'share' ? 'PUT' : 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(mode === 'share' ? { identifier: value.trim(), ...(matchingRecipient ? { recipientId: matchingRecipient.userId } : {}), role } : { name: value.trim(), ...(conflictId ? { replaceFileId: conflictId } : {}) }),
      });
      if (response.status === 409) {
        if (mode === 'share') { setError(copy.shareRecipientChanged); setResolved(null); setLookupVersion((version) => version + 1); return; }
        const payload: unknown = await response.json();
        if (typeof payload === 'object' && payload !== null && 'conflictId' in payload && typeof payload.conflictId === 'string') { setConflictId(payload.conflictId); return; }
      }
      if (!response.ok) throw new Error(copy.fileActionFailed);
      const granted: unknown = mode === 'share' ? await response.json().catch(() => null) : null;
      sileo.success({ title: mode === 'share' ? (isShareGrantResult(granted) && granted.status === 'INVITED' ? copy.shareInvited : copy.shareSuccess) : copy.renameSuccess });
      await onSaved();
      if (mode === 'share') { setValue(''); setResolved(null); setShareVersion((previous) => previous + 1); } else onClose();
    } catch { setError(copy.fileActionFailed); } finally { setBusy(false); }
  }
  return <dialog ref={dialog} onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }} aria-labelledby="edit-file-title" className="fixed inset-0 m-auto max-h-[90svh] w-[min(92vw,520px)] overflow-y-auto rounded-2xl border border-line bg-surface p-6 text-ink shadow-panel backdrop:bg-black/60">
    <WorkspaceDialogHeading id="edit-file-title" title={conflictId ? copy.fileNameConflict : mode === 'rename' ? copy.renameFile : copy.shareFile} resource={file.name} warning={!!conflictId} icon={<ActionIcon name={mode === 'share' ? 'share' : 'rename'} />} />
    <form onSubmit={(event) => { event.preventDefault(); void save(); }} className="grid gap-4">
      <label className="grid gap-2 text-xs text-muted">{mode === 'rename' ? copy.fileName : copy.shareEmail}<input ref={input} type="text" autoComplete="off" aria-describedby={mode === 'share' ? 'share-recipient-status' : undefined} required maxLength={255} disabled={busy} value={value} onChange={(event) => { setValue(event.target.value); setConflictId(null); setError(''); }} className="min-h-11 rounded-xl border border-line bg-raised px-3 text-sm text-ink" /></label>
      {mode === 'share' && <div id="share-recipient-status" role="status" aria-live="polite" className="text-xs text-muted">
        {matchingRecipient ? <div className="grid gap-1 rounded-xl border border-accent-line bg-accent-soft p-3"><span className="font-semibold text-ink">{matchingRecipient.username ? `@${matchingRecipient.username}` : matchingRecipient.name ?? matchingRecipient.email}</span><span className="break-all">{matchingRecipient.email}</span></div> : lookupState === 'loading' ? copy.shareSearching : lookupState === 'missing' ? (invitingByEmail ? copy.shareInviteHint : copy.shareNotFound) : lookupState === 'error' ? <span>{copy.shareLookupError} <button type="button" className="font-semibold text-accent underline" onClick={() => setLookupVersion((version) => version + 1)}>{copy.shareRetry}</button></span> : null}
      </div>}
      {mode === 'share' && <select aria-label={copy.shareFile} disabled={busy} value={role} onChange={(event) => setRole(event.target.value)} className="min-h-11 rounded-xl border border-line bg-raised px-3 text-sm"><option value="READER">{copy.shareReader}</option><option value="EDITOR">{copy.shareEditor}</option></select>}
      {conflictId && <p className="text-sm leading-6 text-muted">{copy.replaceDescription}</p>}
      {error && <p role="alert" className="text-sm text-status">{error}</p>}
      <div className="flex justify-end gap-2">{mode !== 'share' && <button type="button" disabled={busy} className="min-h-11 rounded-xl px-4 text-sm hover:bg-raised" onClick={onClose}>{copy.cancel}</button>}<button type="submit" disabled={busy || (mode === 'share' && !matchingRecipient && !invitingByEmail)} className="min-h-11 rounded-xl bg-accent px-4 text-sm font-semibold text-surface disabled:opacity-50">{conflictId ? copy.replaceFile : mode === 'share' ? (invitingByEmail ? copy.addInvitation : copy.addPerson) : copy.saveChanges}</button></div>
    </form>
    {mode === 'share' && <ShareAccessList resourceId={file.id} kind="files" copy={copy} refreshKey={shareVersion} onChanged={onSaved} />}
    {mode === 'share' && <div className="mt-5 flex justify-end border-t border-line pt-4"><button type="button" disabled={busy} onClick={onClose} className="min-h-11 rounded-full bg-accent px-6 text-sm font-semibold text-surface disabled:opacity-50">{copy.done}</button></div>}
  </dialog>;
}
