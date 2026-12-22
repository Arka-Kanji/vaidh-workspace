import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bold,
  Check,
  Download,
  GitBranch,
  History,
  Italic,
  MessageSquare,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Table2,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { apiDownloadBlob, apiFetch } from '../api.ts';
import type {
  BlockType,
  CommentRecord,
  DocumentClause,
  DocumentWorkspacePayload,
  FindingRecord,
  MergeConflictItem,
  PresenceUser,
  RevisionRecord,
  UserRecord,
} from '../types.ts';
import { AiPanel } from './AiPanel.tsx';
import { MergeReviewPanel } from './MergeReviewPanel.tsx';

interface DocumentEditorProps {
  workspace: DocumentWorkspacePayload;
  currentUser: UserRecord;
  activeBranchId: string;
  onSelectBranch: (branchId: string) => void;
  onBackToCase: () => void;
  onOpenOtherDoc: (docId: string) => void;
  onRefreshWorkspace: () => Promise<void>;
  presenceUsers: PresenceUser[];
  lastSyncLatencyMs: number | null;
  wsConnected: boolean;
  onClauseFocus: (clauseId: string | null) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
  liveAiConfigured: boolean;
  revokedBanner: string | null;
  isOfflineSimulated: boolean;
  onToggleOffline: () => void;
}

export function DocumentEditor({
  workspace,
  currentUser,
  activeBranchId,
  onSelectBranch,
  onBackToCase,
  onOpenOtherDoc,
  onRefreshWorkspace,
  presenceUsers,
  lastSyncLatencyMs,
  wsConnected,
  onClauseFocus,
  onNotify,
  liveAiConfigured,
  revokedBanner,
  isOfflineSimulated,
  onToggleOffline,
}: DocumentEditorProps) {
  const { document: doc, branches, revisions, comments, findings, reviewRequests, aiRequests, contexts, role } = workspace;
  const canEdit = (role === 'editor' || role === 'partner') && !revokedBanner && !doc.archived;
  const canComment = !revokedBanner;

  const activeBranch = useMemo(
    () => branches.find((b) => b.id === activeBranchId) || branches[0] || null,
    [branches, activeBranchId]
  );

  const headRevision = useMemo(
    () => revisions.find((r) => r.id === activeBranch?.headRevisionId) || null,
    [revisions, activeBranch]
  );

  const [mainView, setMainView] = useState<'editor' | 'merge'>('editor');
  const [rightTab, setRightTab] = useState<'comments' | 'review_table' | 'history' | 'ai'>('review_table');

  const [clauses, setClauses] = useState<DocumentClause[]>(headRevision?.clauses || []);
  const [baseRevisionId, setBaseRevisionId] = useState<string>(headRevision?.id || '');
  const [isDirty, setIsDirty] = useState(false);
  const [saveState, setSaveState] = useState<'saved' | 'unsaved' | 'saving' | 'offline' | 'conflict' | 'error'>('saved');
  const [changeNote, setChangeNote] = useState('');
  const [simulateDropReply, setSimulateDropReply] = useState(false);
  const pendingMutationRef = useRef<{ id: string; clauses: DocumentClause[]; baseRevisionId: string; note: string } | null>(null);
  const [pendingRetryAvailable, setPendingRetryAvailable] = useState(false);

  // Offline / concurrent edit conflict state (never silently discards either draft!)
  const [syncConflict, setSyncConflict] = useState<{
    serverRevision: RevisionRecord;
    conflicts: MergeConflictItem[];
    incomingClauses: DocumentClause[];
  } | null>(null);

  const [selectedClauseId, setSelectedClauseId] = useState<string | null>(null);
  const [newBranchName, setNewBranchName] = useState('');
  const [showNewBranch, setShowNewBranch] = useState(false);

  // Comment composer
  const [commentBody, setCommentBody] = useState('');
  const [commentQuote, setCommentQuote] = useState('');

  // Finding correction state
  const [editingFindingId, setEditingFindingId] = useState<string | null>(null);
  const [correctionVal, setCorrectionVal] = useState('');
  const [correctionNote, setCorrectionNote] = useState('');

  // Diff compare in History tab
  const [compareRevId, setCompareRevId] = useState<string | null>(null);

  // Sync local editor when switching branch or receiving a clean remote update (only when NOT dirty/offline/conflicted!)
  useEffect(() => {
    if (!headRevision) return;
    if (!isDirty && !syncConflict && !isOfflineSimulated) {
      setClauses(headRevision.clauses);
      setBaseRevisionId(headRevision.id);
      setSaveState('saved');
    }
  }, [headRevision?.id, activeBranch?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Track offline status visibly
  useEffect(() => {
    if (isOfflineSimulated && saveState !== 'conflict') {
      setSaveState('offline');
    } else if (!isOfflineSimulated && saveState === 'offline') {
      setSaveState(isDirty ? 'unsaved' : 'saved');
    }
  }, [isOfflineSimulated, isDirty, saveState]);

  function markDirty(nextClauses: DocumentClause[]) {
    setClauses(nextClauses);
    setIsDirty(true);
    setSaveState(isOfflineSimulated ? 'offline' : 'unsaved');
  }

  function updateClauseText(clauseId: string, nextText: string) {
    markDirty(
      clauses.map((c) =>
        c.clauseId === clauseId
          ? {
              ...c,
              text: nextText,
              runs: [{ text: nextText, bold: c.runs[0]?.bold, italic: c.runs[0]?.italic }],
              version: c.version + 1,
            }
          : c
      )
    );
  }

  function updateClauseType(clauseId: string, nextType: BlockType) {
    markDirty(clauses.map((c) => (c.clauseId === clauseId ? { ...c, type: nextType } : c)));
  }

  function toggleClauseStyle(clauseId: string, style: 'bold' | 'italic') {
    markDirty(
      clauses.map((c) => {
        if (c.clauseId !== clauseId) return c;
        const allHave = c.runs.length > 0 && c.runs.every((r) => Boolean(r[style]));
        return {
          ...c,
          runs: [{ text: c.text, bold: style === 'bold' ? !allHave : Boolean(c.runs[0]?.bold), italic: style === 'italic' ? !allHave : Boolean(c.runs[0]?.italic) }],
        };
      })
    );
  }

  function moveClause(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= clauses.length) return;
    const copy = [...clauses];
    const [item] = copy.splice(index, 1);
    copy.splice(target, 0, item);
    markDirty(copy.map((c, i) => ({ ...c, orderIndex: i })));
  }

  function deleteClause(clauseId: string) {
    markDirty(clauses.filter((c) => c.clauseId !== clauseId).map((c, i) => ({ ...c, orderIndex: i })));
    if (selectedClauseId === clauseId) setSelectedClauseId(null);
    onNotify('Clause removed locally. Any comments anchored to it will be marked Unresolved after saving.', 'info');
  }

  function addClause() {
    const newCl: DocumentClause = {
      clauseId: `cl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      label: `Clause ${clauses.length + 1}`,
      type: 'paragraph',
      runs: [{ text: '' }],
      text: '',
      orderIndex: clauses.length,
      version: 1,
    };
    markDirty([...clauses, newCl]);
    setSelectedClauseId(newCl.clauseId);
  }

  async function executeSave(options: { retryExisting?: boolean } = {}) {
    if (!activeBranch) return;
    if (isOfflineSimulated) {
      setSaveState('offline');
      onNotify('You are offline. Your unsent text stays safely in this tab until you reconnect.', 'info');
      return;
    }

    const mutation =
      options.retryExisting && pendingMutationRef.current
        ? pendingMutationRef.current
        : {
            id: `mut_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
            clauses,
            baseRevisionId,
            note: changeNote.trim() || 'Saved draft edits',
          };

    pendingMutationRef.current = mutation;
    setSaveState('saving');

    try {
      const res = await apiFetch<{ revision: RevisionRecord; autoMerged?: boolean; idempotentReplay?: boolean }>(
        `/api/branches/${activeBranch.id}/save`,
        {
          method: 'POST',
          body: JSON.stringify({
            clientMutationId: mutation.id,
            baseRevisionId: mutation.baseRevisionId,
            changeNote: mutation.note,
            clauses: mutation.clauses,
            simulateDropReply: options.retryExisting ? false : simulateDropReply,
            clientSentAt: Date.now(),
          }),
        }
      );

      pendingMutationRef.current = null;
      setPendingRetryAvailable(false);
      setSimulateDropReply(false);
      setSyncConflict(null);
      setClauses(res.revision.clauses);
      setBaseRevisionId(res.revision.id);
      setIsDirty(false);
      setChangeNote('');
      setSaveState('saved');
      await onRefreshWorkspace();
      onNotify(
        res.idempotentReplay
          ? `Idempotent retry confirmed: revision r${res.revision.versionNumber} was saved exactly once.`
          : res.autoMerged
          ? `Saved r${res.revision.versionNumber} (disjoint concurrent edits auto-merged).`
          : `Saved immutable revision r${res.revision.versionNumber}.`,
        'success'
      );
    } catch (err: unknown) {
      const apiErr = err as { status?: number; message?: string; data?: Record<string, unknown> };
      if (apiErr.status === 409 && apiErr.data?.conflict) {
        setSaveState('conflict');
        setSyncConflict({
          serverRevision: apiErr.data.serverRevision as RevisionRecord,
          conflicts: (apiErr.data.conflicts as MergeConflictItem[]) || [],
          incomingClauses: (apiErr.data.incomingClauses as DocumentClause[]) || clauses,
        });
        onNotify('Conflict detected: both edits are preserved below for explicit resolution.', 'error');
      } else if (apiErr.status === 502 && apiErr.data?.droppedAfterCommit) {
        setPendingRetryAvailable(true);
        setSaveState('error');
        onNotify('Simulated lost "Saved" reply after commit! Click "Retry pending save" to verify the revision is saved only once.', 'info');
      } else if (apiErr.status === 403) {
        setSaveState('error');
        onNotify(apiErr.message || 'Access revoked. Unsent text was NOT saved.', 'error');
      } else {
        setSaveState('error');
        onNotify(apiErr.message || 'Save failed.', 'error');
      }
    }
  }

  function resolveOfflineConflict(choice: 'keep_mine' | 'keep_server') {
    if (!syncConflict) return;
    if (choice === 'keep_server') {
      setClauses(syncConflict.serverRevision.clauses);
      setBaseRevisionId(syncConflict.serverRevision.id);
      setIsDirty(false);
      setSyncConflict(null);
      setSaveState('saved');
      onNotify('Accepted server revision. Reloaded latest text.', 'info');
    } else {
      // Base on latest server head so next save explicitly applies user's text on top
      setBaseRevisionId(syncConflict.serverRevision.id);
      setSyncConflict(null);
      setSaveState('unsaved');
      setIsDirty(true);
      onNotify('Kept your wording on top of latest server revision — click Save to commit.', 'info');
    }
  }

  async function handleCreateBranch() {
    if (!newBranchName.trim() || !headRevision) return;
    try {
      const br = await apiFetch<{ id: string; name: string }>(`/api/documents/${doc.id}/branches`, {
        method: 'POST',
        body: JSON.stringify({ name: newBranchName.trim(), fromRevisionId: headRevision.id }),
      });
      setNewBranchName('');
      setShowNewBranch(false);
      await onRefreshWorkspace();
      onSelectBranch(br.id);
      onNotify(`Created branch "${br.name}" from immutable revision r${headRevision.versionNumber}.`, 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not create branch.', 'error');
    }
  }

  async function handleRestoreRevision(revId: string, versionNumber: number) {
    if (!activeBranch) return;
    try {
      const res = await apiFetch<{ revision: RevisionRecord }>(`/api/branches/${activeBranch.id}/restore`, {
        method: 'POST',
        body: JSON.stringify({ revisionId: revId }),
      });
      setClauses(res.revision.clauses);
      setBaseRevisionId(res.revision.id);
      setIsDirty(false);
      await onRefreshWorkspace();
      onNotify(`Restored r${versionNumber} as new immutable revision r${res.revision.versionNumber}.`, 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Restore failed.', 'error');
    }
  }

  async function handleAddComment() {
    if (!selectedClauseId || !commentBody.trim() || !activeBranch || !headRevision) return;
    const cl = clauses.find((c) => c.clauseId === selectedClauseId);
    try {
      await apiFetch(`/api/documents/${doc.id}/comments`, {
        method: 'POST',
        body: JSON.stringify({
          branchId: activeBranch.id,
          revisionId: headRevision.id,
          clauseId: selectedClauseId,
          quotedText: commentQuote.trim() || cl?.text.slice(0, 120) || '',
          body: commentBody.trim(),
        }),
      });
      setCommentBody('');
      setCommentQuote('');
      await onRefreshWorkspace();
      onNotify('Comment linked to clause and exact revision.', 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Comment failed.', 'error');
    }
  }

  async function handleToggleCommentStatus(cmt: CommentRecord) {
    try {
      await apiFetch(`/api/comments/${cmt.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: cmt.status === 'open' ? 'resolved' : 'open' }),
      });
      await onRefreshWorkspace();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not update comment.', 'error');
    }
  }

  async function handleSaveCorrection(finding: FindingRecord) {
    try {
      await apiFetch(`/api/findings/${finding.id}/correction`, {
        method: 'PATCH',
        body: JSON.stringify({ correction: correctionVal, note: correctionNote }),
      });
      setEditingFindingId(null);
      setCorrectionVal('');
      setCorrectionNote('');
      await onRefreshWorkspace();
      onNotify('Saved lawyer correction (original document value retained; correction is not partner approval).', 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not save correction.', 'error');
    }
  }

  // Group review table rows by field_key (effective_date, liability_cap, notice_period)
  const groupedFindings = useMemo(() => {
    const order: Array<FindingRecord['fieldKey']> = ['effective_date', 'liability_cap', 'notice_period'];
    return order.map((key) => ({
      key,
      label: key === 'effective_date' ? 'Effective date' : key === 'liability_cap' ? 'Liability cap' : 'Notice period',
      items: findings.filter((f) => f.fieldKey === key),
    }));
  }, [findings]);

  const compareRevision = revisions.find((r) => r.id === compareRevId) || null;
  const openCommentsCount = comments.filter((c) => c.status === 'open').length;

  return (
    <div className="flex flex-col h-[calc(100vh-57px)]">
      {/* Revocation warning banner */}
      {revokedBanner && (
        <div className="px-6 py-3 bg-[#FEF2F2] border-b border-[#FECACA] text-xs text-[#991B1B] font-medium flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{revokedBanner}</span>
        </div>
      )}

      {/* Editor Sub-Toolbar */}
      <div className="px-6 py-2.5 bg-white border-b border-[#E2E6EA] flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBackToCase}
            className="text-xs text-[#4B5563] hover:text-[#111827] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> Back to files
          </button>
          <span className="text-[#D1D5DB]">|</span>
          <div className="min-w-0">
            <span className="text-xs font-semibold text-[#111827] truncate">{doc.title}</span>
            <span className="ml-2 text-[11px] font-mono text-[#6B7280]">
              {doc.sourceVersionLabel}{headRevision ? ` · r${headRevision.versionNumber}` : ''}
              {doc.archived ? ' · Older version (read-only)' : ''}
            </span>
          </div>

          {/* Branch selector */}
          <div className="flex items-center gap-1.5">
            <GitBranch className="w-3.5 h-3.5 text-[#6B7280]" />
            <select
              aria-label="Active branch"
              value={activeBranch?.id || ''}
              onChange={(e) => {
                setIsDirty(false);
                setSyncConflict(null);
                onSelectBranch(e.target.value);
              }}
              className="px-2 py-1 text-xs font-mono border border-[#D1D5DB] rounded-md bg-white"
            >
              {branches.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
            {canEdit && (
              <button
                type="button"
                onClick={() => setShowNewBranch((v) => !v)}
                className="text-[11px] text-[#8B1E24] hover:underline whitespace-nowrap"
              >
                + Branch
              </button>
            )}
          </div>

          {showNewBranch && (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder="branch-name"
                className="px-2 py-1 text-xs font-mono border border-[#D1D5DB] rounded-md w-32"
              />
              <button
                type="button"
                onClick={() => void handleCreateBranch()}
                className="px-2 py-1 text-xs font-medium bg-[#111827] text-white rounded-md"
              >
                Create
              </button>
            </div>
          )}
        </div>

        {/* Right: Presence + Offline Simulator + View Toggle + Export */}
        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {/* Genuine presence users on this exact document & branch */}
          <div className="flex items-center -space-x-1.5" title="Lawyers live on this document and branch">
            {presenceUsers.map((u) => (
              <span
                key={`${u.userId}-${u.avatarColor}`}
                title={`${u.userName}${u.activeClauseId ? ' (editing clause)' : ''}`}
                className="w-6 h-6 rounded-full border-2 border-white flex items-center justify-center text-[10px] font-semibold text-white"
                style={{ backgroundColor: u.avatarColor }}
              >
                {u.userName.split(' ').map((p) => p[0]).join('').slice(0, 2)}
              </span>
            ))}
          </div>

          {lastSyncLatencyMs !== null && (
            <span className="text-[10px] font-mono text-[#6B7280] tabular-nums" title="Measured propagation time from last remote save">
              {lastSyncLatencyMs} ms
            </span>
          )}

          {/* Genuine Offline Simulation Toggle (Task 03) */}
          <button
            type="button"
            onClick={onToggleOffline}
            className={`px-2.5 py-1 text-[11px] font-medium rounded-md border inline-flex items-center gap-1 whitespace-nowrap ${
              isOfflineSimulated
                ? 'bg-[#FEF3C7] border-[#FCD34D] text-[#92400E]'
                : wsConnected
                ? 'bg-white border-[#D1D5DB] text-[#374151] hover:bg-[#F3F4F6]'
                : 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
            }`}
          >
            {isOfflineSimulated ? <WifiOff className="w-3 h-3" /> : <Wifi className="w-3 h-3" />}
            <span>{isOfflineSimulated ? 'Reconnect' : 'Go offline'}</span>
          </button>

          <div className="flex items-center gap-1 p-0.5 bg-[#EAECEF] rounded-md">
            <button
              type="button"
              onClick={() => setMainView('editor')}
              className={`px-2.5 py-1 text-[11px] font-medium rounded ${mainView === 'editor' ? 'bg-white text-[#111827] shadow-sm' : 'text-[#4B5563]'}`}
            >
              Draft editor
            </button>
            <button
              type="button"
              onClick={() => setMainView('merge')}
              className={`px-2.5 py-1 text-[11px] font-medium rounded ${mainView === 'merge' ? 'bg-white text-[#111827] shadow-sm' : 'text-[#4B5563]'}`}
            >
              Review &amp; merge ({reviewRequests.length})
            </button>
          </div>

          <button
            type="button"
            onClick={() =>
              void apiDownloadBlob(
                `/api/documents/${doc.id}/export-docx?branchId=${encodeURIComponent(activeBranch?.id || '')}`,
                doc.originalFilename
              ).catch((e) => onNotify(e.message, 'error'))
            }
            className="px-2.5 py-1 text-[11px] font-medium border border-[#D1D5DB] bg-white rounded-md hover:bg-[#F3F4F6] inline-flex items-center gap-1 whitespace-nowrap"
          >
            <Download className="w-3 h-3" /> Export DOCX
          </button>
        </div>
      </div>

      {/* Main Content */}
      {mainView === 'merge' ? (
        <div className="flex-1 overflow-auto p-6 bg-[#F6F7F8]">
          <div className="max-w-5xl mx-auto">
            <MergeReviewPanel
              documentId={doc.id}
              branches={branches}
              reviewRequests={reviewRequests}
              role={role}
              onRefreshWorkspace={onRefreshWorkspace}
              onNotify={onNotify}
            />
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12">
          {/* LEFT: Structured Legal Document Editor */}
          <div className="lg:col-span-8 flex flex-col min-h-0 border-r border-[#E2E6EA] bg-[#F6F7F8]">
            {/* Save & Recovery Action Strip */}
            <div className="px-6 py-2 bg-[#FAFAFB] border-b border-[#E2E6EA] flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-3">
                <span
                  className={`font-medium ${
                    saveState === 'saved'
                      ? 'text-[#065F46]'
                      : saveState === 'offline'
                      ? 'text-[#92400E]'
                      : saveState === 'conflict' || saveState === 'error'
                      ? 'text-[#991B1B]'
                      : 'text-[#1D4E89]'
                  }`}
                >
                  {saveState === 'saved' && 'Saved on server'}
                  {saveState === 'unsaved' && 'Unsaved local changes'}
                  {saveState === 'saving' && 'Saving revision...'}
                  {saveState === 'offline' && 'Offline — edits kept in this tab'}
                  {saveState === 'conflict' && 'Conflict — both edits preserved'}
                  {saveState === 'error' && 'Save reply interrupted'}
                </span>

                {canEdit && (
                  <label className="hidden sm:inline-flex items-center gap-1.5 text-[11px] text-[#6B7280]">
                    <input
                      type="checkbox"
                      checked={simulateDropReply}
                      onChange={(e) => setSimulateDropReply(e.target.checked)}
                    />
                    <span>Drop next &ldquo;Saved&rdquo; reply (idempotency test)</span>
                  </label>
                )}
              </div>

              <div className="flex items-center gap-2">
                {pendingRetryAvailable && (
                  <button
                    type="button"
                    onClick={() => void executeSave({ retryExisting: true })}
                    className="px-2.5 py-1 text-[11px] font-medium bg-[#92400E] text-white rounded hover:bg-[#78350F] inline-flex items-center gap-1"
                  >
                    <RotateCcw className="w-3 h-3" /> Retry pending save
                  </button>
                )}
                {canEdit && (
                  <>
                    <input
                      type="text"
                      value={changeNote}
                      onChange={(e) => setChangeNote(e.target.value)}
                      placeholder="Change note..."
                      className="px-2.5 py-1 text-xs border border-[#D1D5DB] rounded bg-white w-44"
                    />
                    <button
                      type="button"
                      disabled={saveState === 'saving' || (!isDirty && !simulateDropReply)}
                      onClick={() => void executeSave()}
                      className="px-3 py-1 text-xs font-medium bg-[#8B1E24] hover:bg-[#6E151A] text-white rounded inline-flex items-center gap-1 disabled:opacity-45"
                    >
                      <Save className="w-3 h-3" /> Save revision
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Side-by-Side Concurrent / Offline Conflict Resolution Banner */}
            {syncConflict && (
              <div className="mx-6 mt-4 p-4 bg-[#FDF7F7] border border-[#E8C5C7] rounded-lg space-y-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#6E151A]">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>
                    Concurrent edit conflict against server revision r{syncConflict.serverRevision.versionNumber} ({syncConflict.serverRevision.authorName}). Neither draft was discarded.
                  </span>
                </div>
                {syncConflict.conflicts.map((c) => (
                  <div key={c.clauseId} className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                    <div className="p-2.5 bg-white border border-[#E2E6EA] rounded">
                      <div className="text-[11px] font-medium text-[#1D4E89] mb-1">Your unsent edit ({c.label})</div>
                      <div className="doc-prose">{c.sourceText || '(Deleted)'}</div>
                    </div>
                    <div className="p-2.5 bg-white border border-[#E2E6EA] rounded">
                      <div className="text-[11px] font-medium text-[#2E6F5E] mb-1">Server revision r{syncConflict.serverRevision.versionNumber}</div>
                      <div className="doc-prose">{c.targetText || '(Deleted)'}</div>
                    </div>
                  </div>
                ))}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => resolveOfflineConflict('keep_mine')}
                    className="px-3 py-1.5 text-xs font-medium bg-[#8B1E24] text-white rounded"
                  >
                    Keep my draft (rebase &amp; save)
                  </button>
                  <button
                    type="button"
                    onClick={() => resolveOfflineConflict('keep_server')}
                    className="px-3 py-1.5 text-xs font-medium border border-[#D1D5DB] bg-white rounded"
                  >
                    Load server revision r{syncConflict.serverRevision.versionNumber}
                  </button>
                </div>
              </div>
            )}

            {/* Document Paper Surface */}
            <div className="flex-1 overflow-auto p-6">
              <div className="max-w-3xl mx-auto bg-white border border-[#E2E6EA] rounded-xl p-6 sm:p-10 space-y-4">
                {clauses.map((clause, index) => {
                  const isSelected = selectedClauseId === clause.clauseId;
                  const clauseComments = comments.filter((c) => c.clauseId === clause.clauseId);
                  const peerHere = presenceUsers.filter(
                    (u) => u.userId !== currentUser.id && u.activeClauseId === clause.clauseId
                  );
                  const isHeading = clause.type === 'heading1' || clause.type === 'heading2' || clause.type === 'heading3';
                  const fontSizeClass =
                    clause.type === 'heading1'
                      ? 'text-xl font-bold'
                      : clause.type === 'heading2'
                      ? 'text-base font-bold'
                      : clause.type === 'heading3'
                      ? 'text-sm font-semibold'
                      : 'text-[15px]';

                  return (
                    <div
                      key={clause.clauseId}
                      onClick={() => {
                        setSelectedClauseId(clause.clauseId);
                        onClauseFocus(clause.clauseId);
                      }}
                      className={`group rounded-lg p-3 transition-colors border ${
                        isSelected ? 'border-[#D8A5A8] bg-[#FDF9F9]' : 'border-transparent hover:border-[#E2E6EA] hover:bg-[#FAFAFB]'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                        <div className="flex items-center gap-2 text-[11px] text-[#6B7280] font-mono">
                          <span>{clause.label}</span>
                          {clauseComments.length > 0 && (
                            <span className="text-[#8B1E24]">· {clauseComments.length} comment{clauseComments.length > 1 ? 's' : ''}</span>
                          )}
                          {peerHere.map((p) => (
                            <span key={p.userId} className="text-[#1D4E89] font-sans font-medium">
                              · {p.userName} editing
                            </span>
                          ))}
                        </div>

                        <div className="flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-opacity">
                          {canEdit && (
                            <>
                              <select
                                aria-label="Block type"
                                value={clause.type}
                                onChange={(e) => updateClauseType(clause.clauseId, e.target.value as BlockType)}
                                className="px-1.5 py-0.5 text-[10px] border border-[#D1D5DB] rounded bg-white"
                              >
                                <option value="paragraph">Paragraph</option>
                                <option value="heading1">Heading 1</option>
                                <option value="heading2">Heading 2</option>
                                <option value="heading3">Heading 3</option>
                                <option value="bullet">Bullet</option>
                                <option value="numbered">Numbered</option>
                              </select>
                              <button
                                type="button"
                                title="Toggle bold"
                                onClick={(e) => { e.stopPropagation(); toggleClauseStyle(clause.clauseId, 'bold'); }}
                                className="p-1 rounded hover:bg-[#EAECEF]"
                              >
                                <Bold className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                title="Toggle italic"
                                onClick={(e) => { e.stopPropagation(); toggleClauseStyle(clause.clauseId, 'italic'); }}
                                className="p-1 rounded hover:bg-[#EAECEF]"
                              >
                                <Italic className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                title="Move clause up"
                                onClick={(e) => { e.stopPropagation(); moveClause(index, -1); }}
                                className="p-1 rounded hover:bg-[#EAECEF]"
                              >
                                <ArrowUp className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                title="Move clause down"
                                onClick={(e) => { e.stopPropagation(); moveClause(index, 1); }}
                                className="p-1 rounded hover:bg-[#EAECEF]"
                              >
                                <ArrowDown className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                title="Delete clause"
                                onClick={(e) => { e.stopPropagation(); deleteClause(clause.clauseId); }}
                                className="p-1 rounded hover:bg-[#FEE2E2] text-[#6B7280] hover:text-[#991B1B]"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            title="Comment on this clause"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedClauseId(clause.clauseId);
                              setRightTab('comments');
                            }}
                            className="p-1 rounded hover:bg-[#EAECEF]"
                          >
                            <MessageSquare className="w-3 h-3" />
                          </button>
                          {canEdit && (
                            <button
                              type="button"
                              title="AI Rewrite"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedClauseId(clause.clauseId);
                                setRightTab('ai');
                              }}
                              className="p-1 rounded hover:bg-[#F9EFF0] text-[#8B1E24]"
                            >
                              <Sparkles className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex items-start gap-2">
                        {clause.type === 'bullet' && <span className="mt-1.5 text-[#4B5563] select-none">•</span>}
                        {clause.type === 'numbered' && (
                          <span className="mt-1 text-xs font-mono text-[#4B5563] select-none tabular-nums">
                            {clauses.slice(0, index + 1).filter((c) => c.type === 'numbered').length}.
                          </span>
                        )}
                        {canEdit ? (
                          <textarea
                            rows={Math.max(1, Math.ceil(clause.text.length / 86))}
                            value={clause.text}
                            onChange={(e) => updateClauseText(clause.clauseId, e.target.value)}
                            className={`w-full resize-none bg-transparent border-0 p-0 focus:outline-none doc-prose ${fontSizeClass} ${
                              !isHeading && clause.runs.length === 1 && clause.runs[0].bold ? 'font-bold' : ''
                            } ${clause.runs.length === 1 && clause.runs[0].italic ? 'italic' : ''}`}
                            placeholder="Type English or हिंदी legal clause text..."
                          />
                        ) : (
                          <p className={`doc-prose whitespace-pre-wrap ${fontSizeClass}`}>
                            {clause.runs && clause.runs.length > 0
                              ? clause.runs.map((r, ri) => (
                                  <span key={ri} className={`${r.bold ? 'font-bold' : ''} ${r.italic ? 'italic' : ''}`}>
                                    {r.text}
                                  </span>
                                ))
                              : clause.text}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}

                {canEdit && (
                  <div className="pt-3 border-t border-[#EEF0F2]">
                    <button
                      type="button"
                      onClick={addClause}
                      className="px-3 py-1.5 text-xs font-medium text-[#4B5563] border border-dashed border-[#D1D5DB] rounded-md hover:border-[#8B1E24] hover:text-[#8B1E24] inline-flex items-center gap-1.5"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add clause
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* RIGHT: Evidence, Comments, Review Table, Revision History & AI Drawer */}
          <div className="lg:col-span-4 flex flex-col min-h-0 bg-white">
            <div className="px-3 py-2 border-b border-[#E2E6EA] flex items-center gap-1">
              {([
                ['review_table', 'Sources', Table2],
                ['comments', `Comments (${openCommentsCount})`, MessageSquare],
                ['history', 'History', History],
                ['ai', 'AI', Sparkles],
              ] as const).map(([key, label, Icon]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setRightTab(key)}
                  className={`flex-1 py-1.5 px-2 text-[11px] font-medium rounded-md inline-flex items-center justify-center gap-1 transition-colors whitespace-nowrap ${
                    rightTab === key ? 'bg-[#F9EFF0] text-[#6E151A]' : 'text-[#4B5563] hover:bg-[#F3F4F6]'
                  }`}
                >
                  <Icon className="w-3 h-3 shrink-0" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <div className="flex-1 overflow-auto p-4 space-y-4">
              {/* RIGHT TAB 1: REVIEW TABLE (Task 02 Worked Example) */}
              {rightTab === 'review_table' && (
                <div className="space-y-4">
                  <div>
                    <h3 className="text-xs font-semibold text-[#111827]">Key legal terms &amp; sources</h3>
                    <p className="text-[11px] text-[#6B7280] mt-0.5 leading-snug">
                      Values stay linked to the exact source version. Missing notice periods appear as Unknown, never 0 days. Lawyer corrections are labelled separately and are not partner approval.
                    </p>
                  </div>

                  {groupedFindings.map((group) => (
                    <div key={group.key} className="border border-[#E2E6EA] rounded-lg overflow-hidden">
                      <div className="px-3 py-2 bg-[#F9FAFB] border-b border-[#E2E6EA] flex items-center justify-between">
                        <span className="text-xs font-semibold text-[#111827]">{group.label}</span>
                        {group.items.some((i) => i.status === 'conflict') ? (
                          <span className="text-[10px] font-medium text-[#8B1E24]">Different values — needs review</span>
                        ) : group.items.every((i) => i.status === 'unknown') ? (
                          <span className="text-[10px] font-medium text-[#92400E]">Unknown — not 0 days</span>
                        ) : (
                          <span className="text-[10px] font-medium text-[#065F46]">Linked</span>
                        )}
                      </div>

                      <div className="divide-y divide-[#EEF0F2]">
                        {group.items.map((item) => (
                          <div key={item.id} className="p-3 space-y-1.5 text-xs">
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <div className="font-semibold text-[#111827] font-mono tabular-nums">{item.extractedValue}</div>
                                <div className="text-[10px] font-mono text-[#6B7280]">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (item.documentId === doc.id && item.clauseId) {
                                        setSelectedClauseId(item.clauseId);
                                      } else {
                                        onOpenOtherDoc(item.documentId);
                                      }
                                    }}
                                    className="hover:underline text-[#1D4E89] text-left"
                                  >
                                    {item.sourceFilename} · {item.sourceVersionLabel}
                                    {item.clauseLabel ? ` · ${item.clauseLabel}` : ''}
                                  </button>
                                  {item.status === 'older_version' && <span className="text-[#92400E] font-semibold"> · Older version</span>}
                                  {item.status === 'source_unavailable' && <span className="text-[#991B1B] font-semibold"> · Source unavailable</span>}
                                </div>
                              </div>
                            </div>
                            <p className="text-[11px] text-[#4B5563] doc-prose">{item.excerpt}</p>

                            {item.lawyerCorrection && (
                              <div className="p-2 bg-[#F9EFF0] border border-[#E8C5C7] rounded text-[11px]">
                                <span className="font-semibold text-[#6E151A]">Lawyer correction: {item.lawyerCorrection}</span>
                                <span className="text-[#6B7280]"> · {item.lawyerCorrectionBy} (not partner approval)</span>
                                {item.lawyerCorrectionNote && <div className="text-[#4B5563] mt-0.5">{item.lawyerCorrectionNote}</div>}
                              </div>
                            )}

                            {canEdit && editingFindingId === item.id ? (
                              <div className="pt-1 space-y-1.5">
                                <input
                                  type="text"
                                  value={correctionVal}
                                  onChange={(e) => setCorrectionVal(e.target.value)}
                                  placeholder="e.g. INR 4,000,000"
                                  className="w-full px-2 py-1 text-xs border border-[#D1D5DB] rounded font-mono"
                                />
                                <input
                                  type="text"
                                  value={correctionNote}
                                  onChange={(e) => setCorrectionNote(e.target.value)}
                                  placeholder="Reason for correction..."
                                  className="w-full px-2 py-1 text-xs border border-[#D1D5DB] rounded"
                                />
                                <div className="flex gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => void handleSaveCorrection(item)}
                                    className="px-2.5 py-1 text-[11px] font-medium bg-[#8B1E24] text-white rounded"
                                  >
                                    Save correction
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEditingFindingId(null)}
                                    className="px-2 py-1 text-[11px] border border-[#D1D5DB] rounded"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            ) : canEdit ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingFindingId(item.id);
                                  setCorrectionVal(item.lawyerCorrection || '');
                                  setCorrectionNote(item.lawyerCorrectionNote || '');
                                }}
                                className="text-[11px] text-[#8B1E24] hover:underline"
                              >
                                {item.lawyerCorrection ? 'Edit correction' : 'Enter lawyer correction'}
                              </button>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* RIGHT TAB 2: COMMENTS (Kabir & team) */}
              {rightTab === 'comments' && (
                <div className="space-y-4">
                  {canComment && (
                    <div className="p-3 bg-[#F9FAFB] border border-[#E2E6EA] rounded-lg space-y-2">
                      <div className="text-[11px] font-medium text-[#374151]">
                        {selectedClauseId
                          ? `Anchor to: ${clauses.find((c) => c.clauseId === selectedClauseId)?.label || selectedClauseId}`
                          : 'Click any clause on the left to anchor a comment'}
                      </div>
                      <input
                        type="text"
                        value={commentQuote}
                        onChange={(e) => setCommentQuote(e.target.value)}
                        placeholder="Quoted phrase (optional)"
                        className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded bg-white"
                      />
                      <textarea
                        rows={2}
                        value={commentBody}
                        onChange={(e) => setCommentBody(e.target.value)}
                        placeholder="Add review comment..."
                        className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded bg-white"
                      />
                      <button
                        type="button"
                        disabled={!selectedClauseId || !commentBody.trim()}
                        onClick={() => void handleAddComment()}
                        className="w-full py-1.5 text-xs font-medium bg-[#8B1E24] text-white rounded disabled:opacity-40"
                      >
                        Post comment
                      </button>
                    </div>
                  )}

                  <div className="space-y-2.5">
                    {comments.length === 0 ? (
                      <div className="text-xs text-[#6B7280] text-center py-6">No comments on this document yet.</div>
                    ) : (
                      comments.map((cmt) => (
                        <div
                          key={cmt.id}
                          className={`p-3 rounded-lg border text-xs space-y-1.5 ${
                            cmt.status === 'resolved' ? 'bg-[#F9FAFB] border-[#EEF0F2] opacity-75' : 'bg-white border-[#E2E6EA]'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <span className="font-semibold text-[#111827]">{cmt.authorName}</span>
                              <span className="text-[11px] text-[#6B7280]"> · {cmt.authorRole}</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => void handleToggleCommentStatus(cmt)}
                              className="text-[11px] text-[#8B1E24] hover:underline whitespace-nowrap"
                            >
                              {cmt.status === 'open' ? 'Resolve' : 'Reopen'}
                            </button>
                          </div>

                          <div className="text-[10px] font-mono text-[#6B7280]">
                            {cmt.sourceVersionLabel} · anchor:{' '}
                            <span
                              className={
                                cmt.anchorStatus === 'unresolved'
                                  ? 'text-[#991B1B] font-semibold'
                                  : cmt.anchorStatus === 'moved' || cmt.anchorStatus === 'older_version'
                                  ? 'text-[#92400E] font-semibold'
                                  : 'text-[#065F46]'
                              }
                            >
                              {cmt.anchorStatus}
                            </span>
                          </div>

                          {cmt.quotedText && (
                            <div className="px-2 py-1 bg-[#F9FAFB] rounded text-[11px] doc-prose text-[#4B5563]">
                              “{cmt.quotedText}”
                            </div>
                          )}

                          <p className="text-xs text-[#1F2937] leading-relaxed">{cmt.body}</p>
                          {cmt.anchorStatus === 'unresolved' && (
                            <div className="text-[10px] text-[#991B1B]">
                              Original paragraph was deleted; comment retained without attaching to unrelated text.
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {/* RIGHT TAB 3: IMMUTABLE REVISION HISTORY */}
              {rightTab === 'history' && (
                <div className="space-y-3">
                  <div className="text-[11px] text-[#6B7280]">
                    Every saved revision is immutable. Restoring older text creates a new revision and leaves prior versions unchanged.
                  </div>
                  {revisions.map((rev) => {
                    const branchName = branches.find((b) => b.id === rev.branchId)?.name || 'branch';
                    const isHead = rev.id === activeBranch?.headRevisionId;
                    return (
                      <div key={rev.id} className="p-3 border border-[#E2E6EA] rounded-lg bg-white space-y-1.5 text-xs">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <span className="font-mono font-semibold text-[#111827]">r{rev.versionNumber}</span>
                            <span className="text-[#6B7280]"> · {branchName}</span>
                            {isHead && <span className="text-[#065F46] font-medium"> · HEAD</span>}
                          </div>
                          <span className="font-mono text-[10px] text-[#6B7280]">{rev.contentDigest.slice(0, 8)}</span>
                        </div>
                        <div className="text-[11px] text-[#374151]">{rev.changeNote}</div>
                        <div className="text-[10px] text-[#6B7280]">
                          By {rev.authorName} · {new Date(rev.createdAt).toLocaleString()}
                          {rev.secondParentRevisionId && ' · merge commit (2 parents)'}
                        </div>
                        <div className="flex items-center gap-3 pt-1">
                          <button
                            type="button"
                            onClick={() => setCompareRevId(compareRevId === rev.id ? null : rev.id)}
                            className="text-[11px] text-[#1D4E89] hover:underline"
                          >
                            {compareRevId === rev.id ? 'Hide snapshot' : 'Inspect text'}
                          </button>
                          {canEdit && !isHead && (
                            <button
                              type="button"
                              onClick={() => void handleRestoreRevision(rev.id, rev.versionNumber)}
                              className="text-[11px] text-[#8B1E24] hover:underline"
                            >
                              Restore as new revision
                            </button>
                          )}
                        </div>
                        {compareRevision?.id === rev.id && (
                          <div className="mt-2 p-2 bg-[#F9FAFB] border border-[#EEF0F2] rounded space-y-1.5 text-[11px] doc-prose max-h-56 overflow-auto">
                            {rev.clauses.map((c) => (
                              <p key={c.clauseId}>
                                <span className="font-mono text-[10px] text-[#6B7280] mr-1">[{c.label}]</span>
                                {c.text}
                              </p>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* RIGHT TAB 4: AI SUGGESTIONS */}
              {rightTab === 'ai' && (
                <AiPanel
                  documentId={doc.id}
                  branchId={activeBranch?.id || ''}
                  headRevision={headRevision}
                  clauses={clauses}
                  selectedClauseId={selectedClauseId}
                  aiRequests={aiRequests}
                  contexts={contexts}
                  role={role}
                  liveAiConfigured={liveAiConfigured}
                  onRefreshWorkspace={onRefreshWorkspace}
                  onNotify={onNotify}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* Subtle status line when saved */}
      {saveState === 'saved' && isDirty === false && (
        <div className="hidden" aria-hidden="true"><Check /></div>
      )}
    </div>
  );
}
