import { useState, type FormEvent } from 'react';
import {
  Check,
  Play,
  RotateCcw,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Undo2,
  X,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../api.ts';
import type {
  AIRequestRecord,
  CaseContextRecord,
  CaseRole,
  DocumentClause,
  RevisionRecord,
} from '../types.ts';

interface AiPanelProps {
  documentId: string;
  branchId: string;
  headRevision: RevisionRecord | null;
  clauses: DocumentClause[];
  selectedClauseId: string | null;
  aiRequests: AIRequestRecord[];
  contexts: CaseContextRecord[];
  role: CaseRole;
  liveAiConfigured: boolean;
  onRefreshWorkspace: () => Promise<void>;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

export function AiPanel({
  documentId,
  branchId,
  headRevision,
  clauses,
  selectedClauseId,
  aiRequests,
  contexts,
  role,
  liveAiConfigured,
  onRefreshWorkspace,
  onNotify,
}: AiPanelProps) {
  const canEdit = role === 'editor' || role === 'partner';
  const [clauseId, setClauseId] = useState(selectedClauseId || clauses[2]?.clauseId || clauses[0]?.clauseId || '');
  const [prompt, setPrompt] = useState('Propose a clearer, balanced version preserving exact defined terms.');
  const [mode, setMode] = useState<'demo' | 'live'>('demo');
  const [scenario, setScenario] = useState<'standard' | 'delayed' | 'failure' | 'duplicate' | 'cancel_race'>('standard');
  const [busy, setBusy] = useState(false);

  const effectiveClauseId = clauses.some((c) => c.clauseId === selectedClauseId)
    ? selectedClauseId!
    : clauses.some((c) => c.clauseId === clauseId)
    ? clauseId
    : clauses[0]?.clauseId || '';

  const allowedContexts = contexts.filter((c) => c.allowedForAi && !c.deleted);

  async function handleStart(e: FormEvent) {
    e.preventDefault();
    if (!effectiveClauseId || !headRevision) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ aiRequest: AIRequestRecord }>('/api/ai/rewrite', {
        method: 'POST',
        body: JSON.stringify({
          documentId,
          branchId,
          clauseId: effectiveClauseId,
          instructionPrompt: prompt,
          mode,
          scenario,
        }),
      });
      await onRefreshWorkspace();
      onNotify(`AI request created (${res.aiRequest.state}).`, res.aiRequest.state === 'failed' ? 'error' : 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'AI request failed.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleAction(url: string, successMsg: string, body: Record<string, unknown> = {}) {
    try {
      await apiFetch(url, { method: 'POST', body: JSON.stringify(body) });
      await onRefreshWorkspace();
      onNotify(successMsg, 'success');
    } catch (err) {
      await onRefreshWorkspace();
      onNotify(err instanceof Error ? err.message : 'Action rejected.', 'error');
    }
  }

  const branchRequests = aiRequests.filter((r) => r.branchId === branchId);

  return (
    <div className="space-y-4">
      <div className="p-3 bg-[#F9FAFB] border border-[#E2E6EA] rounded-lg space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="text-xs font-semibold text-[#111827] flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-[#8B1E24]" /> Selected-text rewrite
          </div>
          <span className="text-[11px] font-mono text-[#6B7280]">
            {mode === 'demo' ? 'Demo mode (no key)' : 'Live Gemini'}
          </span>
        </div>

        {!canEdit ? (
          <p className="text-xs text-[#6B7280]">Reviewers can inspect AI proposals and leave feedback, but cannot start or accept rewrites.</p>
        ) : (
          <form onSubmit={handleStart} className="space-y-2.5">
            <div>
              <label className="block text-[11px] text-[#4B5563] mb-1">Target clause</label>
              <select
                value={effectiveClauseId}
                onChange={(e) => setClauseId(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded-md bg-white"
              >
                {clauses.map((c) => (
                  <option key={c.clauseId} value={c.clauseId}>
                    {c.label}: {c.text.slice(0, 48)}…
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] text-[#4B5563] mb-1">Drafting instruction</label>
              <textarea
                rows={2}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded-md bg-white"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-[#4B5563] mb-1">Mode</label>
                <select
                  value={mode}
                  onChange={(e) => setMode(e.target.value as 'demo' | 'live')}
                  className="w-full px-2 py-1.5 text-xs border border-[#D1D5DB] rounded-md bg-white"
                >
                  <option value="demo">Demo prepared replies</option>
                  <option value="live" disabled={!liveAiConfigured}>
                    Live Gemini {liveAiConfigured ? '' : '(key unset)'}
                  </option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-[#4B5563] mb-1">Test scenario</label>
                <select
                  value={scenario}
                  onChange={(e) => setScenario(e.target.value as typeof scenario)}
                  className="w-full px-2 py-1.5 text-xs border border-[#D1D5DB] rounded-md bg-white"
                >
                  <option value="standard">Standard reply</option>
                  <option value="delayed">Delayed reply (race test)</option>
                  <option value="duplicate">Duplicate reply test</option>
                  <option value="cancel_race">Cancel before reply</option>
                  <option value="failure">Simulated failure</option>
                </select>
              </div>
            </div>

            <div className="text-[11px] text-[#6B7280] leading-snug">
              Case context sent: {allowedContexts.length > 0 ? allowedContexts.map((c) => c.title).join(', ') : 'None authorized'}.
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full py-2 px-3 bg-[#8B1E24] hover:bg-[#6E151A] text-white text-xs font-medium rounded-md disabled:opacity-60"
            >
              {busy ? 'Requesting...' : 'Start rewrite proposal'}
            </button>
          </form>
        )}
      </div>

      {/* Proposal list */}
      <div className="space-y-3">
        {branchRequests.length === 0 ? (
          <div className="text-xs text-[#6B7280] text-center py-4">
            No AI proposals on this branch yet.
          </div>
        ) : (
          branchRequests.map((req) => (
            <div key={req.id} className="border border-[#E2E6EA] rounded-lg bg-white p-3 space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-[#111827]">
                    {req.clauseLabel} · Attempt #{req.attemptNumber || 1}
                  </div>
                  <div className="text-[11px] text-[#6B7280] font-mono">
                    {req.state} · input r{req.inputVersionNumber} · {req.scenario} · deliveries: {req.deliveryCount}
                    {req.parentAiRequestId ? ` · retry of ${req.parentAiRequestId.slice(0, 8)}` : ''}
                  </div>
                </div>
                <span className="text-[10px] font-mono text-[#6B7280]">{req.mode}</span>
              </div>

              {/* Progress bar for active/queued */}
              {(req.state === 'queued' || req.state === 'running') && (
                <div className="h-1.5 w-full bg-[#EEF0F2] rounded-full overflow-hidden">
                  <div className="h-full bg-[#8B1E24]" style={{ width: `${req.progress}%` }} />
                </div>
              )}

              {req.errorMessage && (
                <div className="p-2 bg-[#FEF2F2] border border-[#FECACA] rounded text-[11px] text-[#991B1B]">
                  {req.errorMessage}
                </div>
              )}

              {req.statusNote && (
                <div className="p-2 bg-[#F9FAFB] border border-[#E2E6EA] rounded text-[11px] text-[#374151]">
                  {req.statusNote}
                </div>
              )}

              <div className="space-y-1.5 text-[11px]">
                <div>
                  <div className="text-[#6B7280] font-medium">Original (input r{req.inputVersionNumber})</div>
                  <div className="p-2 bg-[#F9FAFB] rounded border border-[#EEF0F2] doc-prose text-[#374151]">
                    {req.originalText}
                  </div>
                </div>
                {req.proposedText && (
                  <div>
                    <div className="text-[#065F46] font-medium">Proposed wording</div>
                    <div className="p-2 bg-[#ECFDF5] rounded border border-[#A7F3D0] doc-prose text-[#111827]">
                      {req.proposedText}
                    </div>
                  </div>
                )}
              </div>

              {req.rationale && (
                <p className="text-[11px] text-[#4B5563] leading-relaxed">{req.rationale}</p>
              )}

              <div className="text-[10px] font-mono text-[#6B7280]">
                Sources: {req.sourceRefs.join(' · ')}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[#F1F3F5]">
                {canEdit && (req.state === 'running' || req.state === 'cancelled' || req.scenario === 'duplicate') && (
                  <button
                    type="button"
                    onClick={() => void handleAction(`/api/ai/requests/${req.id}/deliver`, 'Delivery event processed safely.')}
                    className="px-2 py-1 text-[11px] font-medium border border-[#D1D5DB] bg-white rounded hover:bg-[#F3F4F6] inline-flex items-center gap-1"
                  >
                    <Play className="w-3 h-3" /> Deliver {req.deliveryCount > 0 ? 'duplicate ' : 'late '}reply
                  </button>
                )}

                {canEdit && (req.state === 'queued' || req.state === 'running' || req.state === 'waiting_review') && (
                  <button
                    type="button"
                    onClick={() => void handleAction(`/api/ai/requests/${req.id}/cancel`, 'AI request cancelled.')}
                    className="px-2 py-1 text-[11px] font-medium text-[#6B7280] border border-[#E2E6EA] bg-white rounded hover:bg-[#F3F4F6] inline-flex items-center gap-1"
                  >
                    <XCircle className="w-3 h-3" /> Cancel
                  </button>
                )}

                {canEdit && req.state === 'waiting_review' && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleAction(`/api/ai/requests/${req.id}/accept`, 'Accepted AI proposal as a new immutable revision.')}
                      className="px-2.5 py-1 text-[11px] font-medium bg-[#8B1E24] text-white rounded hover:bg-[#6E151A] inline-flex items-center gap-1"
                    >
                      <Check className="w-3 h-3" /> Accept as revision
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleAction(`/api/ai/requests/${req.id}/reject`, 'Proposal rejected; draft unchanged.')}
                      className="px-2 py-1 text-[11px] font-medium border border-[#D1D5DB] bg-white rounded hover:bg-[#F3F4F6] inline-flex items-center gap-1"
                    >
                      <X className="w-3 h-3" /> Reject
                    </button>
                  </>
                )}

                {canEdit && req.previousRevisionIdForUndo && (
                  <button
                    type="button"
                    onClick={() => void handleAction(`/api/ai/requests/${req.id}/undo`, 'Restored pre-AI wording as a new revision.')}
                    className="px-2 py-1 text-[11px] font-medium border border-[#D1D5DB] bg-white rounded hover:bg-[#F3F4F6] inline-flex items-center gap-1"
                  >
                    <Undo2 className="w-3 h-3" /> Undo
                  </button>
                )}

                {canEdit && (req.state === 'failed' || req.state === 'cancelled') && (
                  <button
                    type="button"
                    onClick={() => void handleAction(`/api/ai/requests/${req.id}/retry`, `Created linked retry Attempt #${(req.attemptNumber || 1) + 1}. Old attempt replies stay isolated.`)}
                    className="px-2 py-1 text-[11px] font-medium border border-[#D1D5DB] bg-white rounded hover:bg-[#F3F4F6] inline-flex items-center gap-1"
                  >
                    <RotateCcw className="w-3 h-3" /> Retry as Attempt #{(req.attemptNumber || 1) + 1}
                  </button>
                )}

                <div className="ml-auto flex items-center gap-1">
                  <button
                    type="button"
                    title="Helpful"
                    onClick={() => void handleAction(`/api/ai/requests/${req.id}/feedback`, 'Feedback saved.', { feedback: 'helpful' })}
                    className={`p-1 rounded ${req.userFeedback === 'helpful' ? 'text-[#065F46] bg-[#ECFDF5]' : 'text-[#6B7280] hover:bg-[#F3F4F6]'}`}
                  >
                    <ThumbsUp className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    title="Needs work"
                    onClick={() => void handleAction(`/api/ai/requests/${req.id}/feedback`, 'Feedback saved.', { feedback: 'needs_work' })}
                    className={`p-1 rounded ${req.userFeedback === 'needs_work' ? 'text-[#991B1B] bg-[#FEF2F2]' : 'text-[#6B7280] hover:bg-[#F3F4F6]'}`}
                  >
                    <ThumbsDown className="w-3 h-3" />
                  </button>
                </div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
