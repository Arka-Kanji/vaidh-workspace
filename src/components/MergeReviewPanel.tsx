import { useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitMerge,
  ShieldCheck,
} from 'lucide-react';
import { apiFetch } from '../api.ts';
import type {
  BranchRecord,
  CaseRole,
  MergePreview,
  ReviewRequestRecord,
} from '../types.ts';

interface MergeReviewPanelProps {
  documentId: string;
  branches: BranchRecord[];
  reviewRequests: ReviewRequestRecord[];
  role: CaseRole;
  onRefreshWorkspace: () => Promise<void>;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

export function MergeReviewPanel({
  documentId,
  branches,
  reviewRequests,
  role,
  onRefreshWorkspace,
  onNotify,
}: MergeReviewPanelProps) {
  const canEdit = role === 'editor' || role === 'partner';
  const isPartner = role === 'partner';

  const [sourceBranchId, setSourceBranchId] = useState(branches.find((b) => !b.isMain)?.id || branches[0]?.id || '');
  const [targetBranchId, setTargetBranchId] = useState(branches.find((b) => b.isMain)?.id || branches[0]?.id || '');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [selectedRrId, setSelectedRrId] = useState<string | null>(reviewRequests[0]?.id || null);
  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, { resolution: 'keep_source' | 'keep_target' | 'custom'; customText: string; reason: string }>>({});
  const [approvalNote, setApprovalNote] = useState('');
  const [simulateCrash, setSimulateCrash] = useState(false);

  const selectedRr = reviewRequests.find((r) => r.id === selectedRrId) || null;

  async function handleCreateReview(e: FormEvent) {
    e.preventDefault();
    try {
      const res = await apiFetch<{ reviewRequest: ReviewRequestRecord }>(`/api/documents/${documentId}/review-requests`, {
        method: 'POST',
        body: JSON.stringify({
          sourceBranchId,
          targetBranchId,
          title: title.trim() || 'Merge branch draft changes',
          description,
          submitImmediately: true,
        }),
      });
      setTitle('');
      setDescription('');
      setSelectedRrId(res.reviewRequest.id);
      setPreview(null);
      await onRefreshWorkspace();
      onNotify('Review request opened.', 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not open review request.', 'error');
    }
  }

  async function handleGeneratePreview(rrId: string) {
    try {
      const res = await apiFetch<{ preview: MergePreview; invalidatedPreviousApproval?: boolean }>(
        `/api/review-requests/${rrId}/preview`,
        { method: 'POST' }
      );
      setPreview(res.preview);
      const init: typeof resolutions = {};
      for (const c of res.preview.conflicts) {
        init[c.clauseId] = {
          resolution: c.resolution || 'keep_source',
          customText: c.customText || c.sourceText || c.targetText,
          reason: c.reason || '',
        };
      }
      setResolutions(init);
      await onRefreshWorkspace();
      if (res.invalidatedPreviousApproval) {
        onNotify('Branch head or wording changed — previous partner approval was invalidated. Re-approve before merging.', 'info');
      } else {
        onNotify(
          res.preview.error
            ? res.preview.error
            : res.preview.canMergeCleanly
            ? '3-way merge preview clean — ready for partner approval.'
            : `${res.preview.conflicts.length} conflict(s) found — resolve before approval.`,
          res.preview.canMergeCleanly ? 'success' : 'info'
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Preview failed.', 'error');
    }
  }

  async function handleSaveResolutions(rrId: string) {
    if (!preview) return;
    const payload = preview.conflicts.map((c) => {
      const r = resolutions[c.clauseId];
      return {
        clauseId: c.clauseId,
        resolution: r?.resolution || 'keep_source',
        customText: r?.customText,
        reason: r?.reason || '',
      };
    });
    try {
      const res = await apiFetch<{ preview: MergePreview }>(`/api/review-requests/${rrId}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ resolutions: payload }),
      });
      setPreview(res.preview);
      await onRefreshWorkspace();
      onNotify('Conflict resolutions saved and preview digest refreshed.', 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not save resolutions.', 'error');
    }
  }

  async function handleApprove(rrId: string) {
    if (!preview) {
      onNotify('Generate a fresh preview first.', 'error');
      return;
    }
    try {
      const idempotencyKey = `apr_${rrId}_${preview.previewDigest.slice(0, 12)}`;
      await apiFetch(`/api/review-requests/${rrId}/approve`, {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey,
          expectedDigest: preview.previewDigest,
          note: approvalNote || 'Approved combined draft after reviewing changes.',
        }),
      });
      setApprovalNote('');
      await onRefreshWorkspace();
      onNotify(`Partner approval bound to digest ${preview.previewDigest.slice(0, 12)}.`, 'success');
    } catch (err) {
      await onRefreshWorkspace();
      onNotify(err instanceof Error ? err.message : 'Approval blocked.', 'error');
    }
  }

  async function handleRequestChanges(rrId: string) {
    try {
      await apiFetch(`/api/review-requests/${rrId}/state`, {
        method: 'PATCH',
        body: JSON.stringify({ state: 'changes_requested', note: approvalNote || 'Please revise before approval.' }),
      });
      await onRefreshWorkspace();
      onNotify('Marked as Changes Requested.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'State update failed.', 'error');
    }
  }

  async function handleMerge(rrId: string) {
    try {
      const idempotencyKey = `mrg_${rrId}_${Date.now()}`;
      const res = await apiFetch<{ mergedRevision: { versionNumber: number } }>(`/api/review-requests/${rrId}/merge`, {
        method: 'POST',
        body: JSON.stringify({ idempotencyKey, simulateCrashMidMerge: simulateCrash }),
      });
      setSimulateCrash(false);
      await onRefreshWorkspace();
      onNotify(`Merged atomically into immutable revision v${res.mergedRevision.versionNumber}.`, 'success');
    } catch (err) {
      await onRefreshWorkspace();
      onNotify(err instanceof Error ? err.message : 'Merge blocked.', 'error');
    }
  }

  return (
    <div className="space-y-6">
      {/* Open review request form */}
      {canEdit && branches.length >= 2 && (
        <form onSubmit={handleCreateReview} className="bg-white border border-[#E2E6EA] rounded-lg p-4 space-y-3">
          <h3 className="text-xs font-semibold text-[#111827] flex items-center gap-1.5">
            <GitMerge className="w-3.5 h-3.5 text-[#8B1E24]" /> Open new review &amp; merge request
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] text-[#4B5563] mb-1">Source branch</label>
              <select
                value={sourceBranchId}
                onChange={(e) => setSourceBranchId(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded-md bg-white"
              >
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-[#4B5563] mb-1">Target branch</label>
              <select
                value={targetBranchId}
                onChange={(e) => setTargetBranchId(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded-md bg-white"
              >
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-[#4B5563] mb-1">Title</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Incorporate payment & notice edits"
                className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded-md"
              />
            </div>
          </div>
          <div className="flex justify-end">
            <button type="submit" className="px-3.5 py-1.5 text-xs font-medium bg-[#8B1E24] hover:bg-[#6E151A] text-white rounded-md">
              Open review request
            </button>
          </div>
        </form>
      )}

      {branches.length < 2 && (
        <div className="bg-white border border-[#E2E6EA] rounded-lg p-5 text-xs text-[#4B5563]">
          Create at least two branches (for example <span className="font-mono">arjun-draft</span> and <span className="font-mono">nisha-draft</span>) from the editor header to run three-way merges, conflict resolution, and partner approvals.
        </div>
      )}

      {/* Existing review requests */}
      {reviewRequests.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-4 space-y-2">
            {reviewRequests.map((rr) => (
              <button
                key={rr.id}
                type="button"
                onClick={() => { setSelectedRrId(rr.id); setPreview(null); }}
                className={`w-full text-left p-3.5 rounded-lg border transition-colors ${
                  selectedRrId === rr.id ? 'bg-[#F9EFF0] border-[#D8A5A8]' : 'bg-white border-[#E2E6EA] hover:bg-[#F9FAFB]'
                }`}
              >
                <div className="text-xs font-semibold text-[#111827]">{rr.title}</div>
                <div className="text-[11px] font-mono text-[#6B7280] mt-1">
                  {rr.sourceBranchName} → {rr.targetBranchName}
                </div>
                <div className="text-[11px] text-[#4B5563] mt-1">
                  State: <span className="font-semibold capitalize">{rr.state.replace('_', ' ')}</span> · By {rr.createdByName}
                </div>
              </button>
            ))}
          </div>

          <div className="lg:col-span-8 space-y-4">
            {selectedRr && (
              <div className="bg-white border border-[#E2E6EA] rounded-lg p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-[#EEF0F2]">
                  <div>
                    <h4 className="text-sm font-semibold text-[#111827]">{selectedRr.title}</h4>
                    <div className="text-xs font-mono text-[#6B7280] mt-0.5">
                      {selectedRr.sourceBranchName} → {selectedRr.targetBranchName} · State: {selectedRr.state.replace('_', ' ')}
                    </div>
                  </div>
                  {selectedRr.state !== 'merged' && (
                    <button
                      type="button"
                      onClick={() => void handleGeneratePreview(selectedRr.id)}
                      className="px-3 py-1.5 text-xs font-medium bg-[#111827] text-white rounded-md hover:bg-[#1F2937]"
                    >
                      Generate fresh 3-way preview
                    </button>
                  )}
                </div>

                {/* Approval History */}
                {selectedRr.approvals.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold text-[#374151]">Approval history</div>
                    {selectedRr.approvals.map((a) => (
                      <div key={a.id} className="text-[11px] p-2 bg-[#F9FAFB] border border-[#EEF0F2] rounded flex flex-wrap items-center justify-between gap-2">
                        <span>
                          <strong>{a.approverName}</strong> · {a.decision} · <span className={a.status === 'valid' ? 'text-[#065F46] font-semibold' : 'text-[#991B1B]'}>{a.status}</span>
                        </span>
                        <span className="font-mono text-[10px] text-[#6B7280]">digest: {a.combinedDigest.slice(0, 12)}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Merge Preview */}
                {preview && preview.reviewRequestId === selectedRr.id && (
                  <div className="space-y-4">
                    {preview.error ? (
                      <div className="p-3 bg-[#FEF2F2] border border-[#FECACA] rounded-lg text-xs text-[#991B1B] flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                        <span>{preview.error}</span>
                      </div>
                    ) : (
                      <>
                        <div className="p-3 bg-[#F9FAFB] border border-[#E2E6EA] rounded-lg text-[11px] font-mono text-[#374151] flex flex-wrap items-center justify-between gap-2">
                          <span>
                            Common ancestor (LCA): r{preview.commonAncestorVersionNumber} · src r{preview.sourceVersionNumber} · tgt r{preview.targetVersionNumber}
                          </span>
                          <span>Digest: {preview.previewDigest.slice(0, 14)}…</span>
                        </div>

                        {/* Conflicts */}
                        {preview.conflicts.length > 0 && (
                          <div className="space-y-3">
                            <div className="text-xs font-semibold text-[#8B1E24]">
                              Conflicts requiring explicit resolution ({preview.conflicts.length})
                            </div>
                            {preview.conflicts.map((c) => {
                              const r = resolutions[c.clauseId] || { resolution: 'keep_source', customText: c.sourceText, reason: '' };
                              return (
                                <div key={c.clauseId} className="p-3.5 bg-[#FDF7F7] border border-[#E8C5C7] rounded-lg space-y-2.5">
                                  <div className="flex items-center justify-between text-xs">
                                    <span className="font-semibold text-[#6E151A]">{c.label} ({c.kind.replace('_', ' ')})</span>
                                    <span className="text-[11px] text-[#6B7280]">{c.openCommentCount} open comment(s) retained</span>
                                  </div>
                                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-[11px]">
                                    <div className="p-2 bg-white border border-[#E2E6EA] rounded">
                                      <div className="font-medium text-[#6B7280] mb-1">Starting copy (LCA)</div>
                                      <div className="doc-prose">{c.baseText || '(Not present)'}</div>
                                    </div>
                                    <div className="p-2 bg-white border border-[#E2E6EA] rounded">
                                      <div className="font-medium text-[#1D4E89] mb-1">{preview.sourceBranchName}</div>
                                      <div className="doc-prose">{c.sourceText || '(Deleted)'}</div>
                                    </div>
                                    <div className="p-2 bg-white border border-[#E2E6EA] rounded">
                                      <div className="font-medium text-[#2E6F5E] mb-1">{preview.targetBranchName}</div>
                                      <div className="doc-prose">{c.targetText || '(Deleted)'}</div>
                                    </div>
                                  </div>

                                  {canEdit && (
                                    <div className="space-y-2 pt-1">
                                      <div className="flex flex-wrap gap-2 text-xs">
                                        {(['keep_source', 'keep_target', 'custom'] as const).map((opt) => (
                                          <button
                                            key={opt}
                                            type="button"
                                            onClick={() => setResolutions((prev) => ({ ...prev, [c.clauseId]: { ...r, resolution: opt } }))}
                                            className={`px-2.5 py-1 rounded border ${
                                              r.resolution === opt ? 'bg-[#8B1E24] text-white border-[#8B1E24]' : 'bg-white text-[#374151] border-[#D1D5DB]'
                                            }`}
                                          >
                                            {opt === 'keep_source' ? `Keep ${preview.sourceBranchName}` : opt === 'keep_target' ? `Keep ${preview.targetBranchName}` : 'Custom wording'}
                                          </button>
                                        ))}
                                      </div>
                                      {r.resolution === 'custom' && (
                                        <textarea
                                          rows={2}
                                          value={r.customText}
                                          onChange={(e) => setResolutions((prev) => ({ ...prev, [c.clauseId]: { ...r, customText: e.target.value } }))}
                                          className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded bg-white"
                                        />
                                      )}
                                      <input
                                        type="text"
                                        value={r.reason}
                                        onChange={(e) => setResolutions((prev) => ({ ...prev, [c.clauseId]: { ...r, reason: e.target.value } }))}
                                        placeholder="Required reason for chosen resolution..."
                                        className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded bg-white"
                                      />
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                            {canEdit && (
                              <button
                                type="button"
                                onClick={() => void handleSaveResolutions(selectedRr.id)}
                                className="px-3.5 py-1.5 text-xs font-medium bg-[#111827] text-white rounded-md"
                              >
                                Save resolutions &amp; refresh digest
                              </button>
                            )}
                          </div>
                        )}

                        {/* Change summary table */}
                        <div className="border border-[#E2E6EA] rounded-lg overflow-hidden">
                          <table className="w-full text-left text-[11px]">
                            <thead className="bg-[#F9FAFB] border-b border-[#E2E6EA] text-[#6B7280]">
                              <tr>
                                <th className="py-2 px-3">Clause</th>
                                <th className="py-2 px-3">Merge action</th>
                                <th className="py-2 px-3">Combined result</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[#EEF0F2]">
                              {preview.changesSummary.map((ch) => (
                                <tr key={ch.clauseId}>
                                  <td className="py-2 px-3 font-medium text-[#111827] whitespace-nowrap">{ch.label}</td>
                                  <td className="py-2 px-3 font-mono text-[10px] text-[#4B5563] whitespace-nowrap">{ch.action}</td>
                                  <td className="py-2 px-3 doc-prose text-[#374151]">{ch.resultText}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {/* Partner approval & atomic merge controls */}
                {selectedRr.state !== 'merged' && (
                  <div className="pt-3 border-t border-[#EEF0F2] space-y-3">
                    {isPartner ? (
                      <>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            value={approvalNote}
                            onChange={(e) => setApprovalNote(e.target.value)}
                            placeholder="Partner review note (optional)"
                            className="flex-1 min-w-[200px] px-3 py-1.5 text-xs border border-[#D1D5DB] rounded-md"
                          />
                          <button
                            type="button"
                            onClick={() => void handleRequestChanges(selectedRr.id)}
                            className="px-3 py-1.5 text-xs font-medium border border-[#D1D5DB] bg-white rounded-md hover:bg-[#F3F4F6]"
                          >
                            Request changes
                          </button>
                          <button
                            type="button"
                            disabled={!preview?.canMergeCleanly}
                            onClick={() => void handleApprove(selectedRr.id)}
                            className="px-3 py-1.5 text-xs font-medium bg-[#065F46] text-white rounded-md hover:bg-[#047857] disabled:opacity-50 inline-flex items-center gap-1"
                          >
                            <ShieldCheck className="w-3.5 h-3.5" /> Approve digest
                          </button>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 p-3 bg-[#F9FAFB] border border-[#E2E6EA] rounded-lg">
                          <label className="flex items-center gap-2 text-xs text-[#374151]">
                            <input
                              type="checkbox"
                              checked={simulateCrash}
                              onChange={(e) => setSimulateCrash(e.target.checked)}
                            />
                            <span>Simulate backend crash mid-merge (proves atomic rollback)</span>
                          </label>
                          <button
                            type="button"
                            disabled={selectedRr.state !== 'approved'}
                            onClick={() => void handleMerge(selectedRr.id)}
                            className="px-4 py-1.5 text-xs font-medium bg-[#8B1E24] hover:bg-[#6E151A] text-white rounded-md disabled:opacity-40 inline-flex items-center gap-1.5"
                          >
                            <GitMerge className="w-3.5 h-3.5" /> Merge approved version
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="text-xs text-[#6B7280] flex items-center gap-1.5">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Only partners with current case access (e.g. Maya Sen) may approve or execute merges.</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
