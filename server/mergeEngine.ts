import { sha256Hex } from './crypto.ts';
import type { DocumentClause, MergeConflictItem, MergePreview, RevisionRecord } from './types.ts';

/**
 * Computes a deterministic canonical SHA-256 digest of a list of structured clauses.
 * Order, type, label, clauseId, and exact text/runs are included so any wording or
 * structural change produces a different digest and invalidates prior merge approvals.
 */
export function computeContentDigest(clauses: DocumentClause[]): string {
  const canonical = clauses.map((c, idx) => ({
    clauseId: c.clauseId,
    label: c.label,
    type: c.type,
    orderIndex: idx,
    runs: (c.runs && c.runs.length > 0 ? c.runs : [{ text: c.text }]).map((r) => ({
      text: r.text,
      bold: Boolean(r.bold),
      italic: Boolean(r.italic),
    })),
    text: c.text,
  }));
  return sha256Hex(JSON.stringify(canonical));
}

export function computeMergePreviewDigest(
  sourceRevisionId: string,
  targetRevisionId: string,
  mergedClauses: DocumentClause[]
): string {
  return sha256Hex(
    JSON.stringify({
      sourceRevisionId,
      targetRevisionId,
      contentDigest: computeContentDigest(mergedClauses),
    })
  );
}

/**
 * Finds the Lowest Common Ancestor (LCA / shared starting copy) in the revision DAG
 * using BFS distance maps from both source and target heads.
 * Returns null if no common ancestor exists or if there is a tie/ambiguity between
 * two incomparable merge-bases (criss-cross merge).
 */
export function findCommonAncestor(
  sourceHeadId: string,
  targetHeadId: string,
  revisionsById: Map<string, RevisionRecord>
): { ancestor: RevisionRecord | null; ambiguous: boolean; reason?: string } {
  const collectAncestors = (startId: string): Map<string, number> => {
    const dist = new Map<string, number>();
    const queue: Array<{ id: string; d: number }> = [{ id: startId, d: 0 }];
    while (queue.length > 0) {
      const { id, d } = queue.shift()!;
      if (dist.has(id)) continue;
      const rev = revisionsById.get(id);
      if (!rev) continue;
      dist.set(id, d);
      if (rev.parentRevisionId) queue.push({ id: rev.parentRevisionId, d: d + 1 });
      if (rev.secondParentRevisionId) queue.push({ id: rev.secondParentRevisionId, d: d + 1 });
    }
    return dist;
  };

  const srcAnc = collectAncestors(sourceHeadId);
  const tgtAnc = collectAncestors(targetHeadId);

  const commonIds: string[] = [];
  for (const id of srcAnc.keys()) {
    if (tgtAnc.has(id)) commonIds.push(id);
  }

  if (commonIds.length === 0) {
    return {
      ancestor: null,
      ambiguous: true,
      reason: 'No shared starting revision found between the two branches in saved history.',
    };
  }

  // Keep only maximal common ancestors (those that are not ancestors of another common ancestor)
  const commonSet = new Set(commonIds);
  const ancestorsOfCommon = new Set<string>();
  for (const id of commonIds) {
    const rev = revisionsById.get(id);
    if (!rev) continue;
    const stack: string[] = [];
    if (rev.parentRevisionId) stack.push(rev.parentRevisionId);
    if (rev.secondParentRevisionId) stack.push(rev.secondParentRevisionId);
    const seen = new Set<string>();
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (commonSet.has(cur)) ancestorsOfCommon.add(cur);
      const curRev = revisionsById.get(cur);
      if (curRev?.parentRevisionId) stack.push(curRev.parentRevisionId);
      if (curRev?.secondParentRevisionId) stack.push(curRev.secondParentRevisionId);
    }
  }

  const mergeBases = commonIds.filter((id) => !ancestorsOfCommon.has(id));
  if (mergeBases.length === 1) {
    return { ancestor: revisionsById.get(mergeBases[0]) ?? null, ambiguous: false };
  }

  // Tie-break criss-cross only if unclear — assignment asks to stop & explain when starting version is unclear
  return {
    ancestor: null,
    ambiguous: true,
    reason: `Multiple conflicting starting revisions detected (${mergeBases.length} merge bases). Cannot auto-merge safely.`,
  };
}

function clausesEqual(a: DocumentClause | undefined, b: DocumentClause | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.text === b.text && a.type === b.type && a.label === b.label;
}

export function performThreeWayMerge(params: {
  reviewRequestId: string;
  sourceBranchId: string;
  sourceBranchName: string;
  targetBranchId: string;
  targetBranchName: string;
  sourceRevision: RevisionRecord;
  targetRevision: RevisionRecord;
  revisionsById: Map<string, RevisionRecord>;
  openCommentCountsByClause: Map<string, number>;
  existingResolutions?: Map<string, { resolution: 'keep_source' | 'keep_target' | 'custom'; customText?: string; reason?: string }>;
}): MergePreview {
  const {
    reviewRequestId,
    sourceBranchId,
    sourceBranchName,
    targetBranchId,
    targetBranchName,
    sourceRevision,
    targetRevision,
    revisionsById,
    openCommentCountsByClause,
    existingResolutions = new Map(),
  } = params;

  const lcaResult = findCommonAncestor(sourceRevision.id, targetRevision.id, revisionsById);
  if (lcaResult.ambiguous || !lcaResult.ancestor) {
    return {
      reviewRequestId,
      sourceBranchId,
      sourceBranchName,
      sourceRevisionId: sourceRevision.id,
      sourceVersionNumber: sourceRevision.versionNumber,
      targetBranchId,
      targetBranchName,
      targetRevisionId: targetRevision.id,
      targetVersionNumber: targetRevision.versionNumber,
      commonAncestorRevisionId: null,
      commonAncestorVersionNumber: null,
      canMergeCleanly: false,
      error: lcaResult.reason ?? 'Shared starting revision is unclear.',
      mergedClauses: [],
      conflicts: [],
      changesSummary: [],
      previewDigest: '',
    };
  }

  const baseRevision = lcaResult.ancestor;
  const baseMap = new Map(baseRevision.clauses.map((c) => [c.clauseId, c]));
  const srcMap = new Map(sourceRevision.clauses.map((c) => [c.clauseId, c]));
  const tgtMap = new Map(targetRevision.clauses.map((c) => [c.clauseId, c]));

  // Ordered union of clause IDs: start with target order, then insert source-only clauses near predecessor, then deleted base clauses for audit visibility
  const orderedIds: string[] = [];
  const added = new Set<string>();
  const pushUnique = (id: string) => {
    if (!added.has(id)) {
      added.add(id);
      orderedIds.push(id);
    }
  };

  for (const c of targetRevision.clauses) pushUnique(c.clauseId);
  for (let i = 0; i < sourceRevision.clauses.length; i++) {
    const c = sourceRevision.clauses[i];
    if (!added.has(c.clauseId)) {
      const prevId = i > 0 ? sourceRevision.clauses[i - 1].clauseId : null;
      const insertAt = prevId ? orderedIds.indexOf(prevId) : -1;
      if (insertAt >= 0) {
        orderedIds.splice(insertAt + 1, 0, c.clauseId);
        added.add(c.clauseId);
      } else {
        pushUnique(c.clauseId);
      }
    }
  }
  for (const c of baseRevision.clauses) pushUnique(c.clauseId);

  const mergedClauses: DocumentClause[] = [];
  const conflicts: MergeConflictItem[] = [];
  const changesSummary: MergePreview['changesSummary'] = [];

  for (const clauseId of orderedIds) {
    const base = baseMap.get(clauseId);
    const src = srcMap.get(clauseId);
    const tgt = tgtMap.get(clauseId);
    const openCommentCount = openCommentCountsByClause.get(clauseId) ?? 0;

    const baseText = base?.text ?? '';
    const srcText = src?.text ?? '';
    const tgtText = tgt?.text ?? '';
    const label = src?.label ?? tgt?.label ?? base?.label ?? 'Clause';

    // Both unchanged relative to base
    if (clausesEqual(base, src) && clausesEqual(base, tgt)) {
      if (tgt) {
        mergedClauses.push({ ...tgt, orderIndex: mergedClauses.length });
        changesSummary.push({
          clauseId,
          label,
          action: 'unchanged',
          baseText,
          sourceText: srcText,
          targetText: tgtText,
          resultText: tgtText,
        });
      }
      continue;
    }

    // Both made identical change
    if (clausesEqual(src, tgt)) {
      if (src) {
        mergedClauses.push({ ...src, orderIndex: mergedClauses.length });
        changesSummary.push({
          clauseId,
          label,
          action: base ? 'kept_source' : 'added_source',
          baseText,
          sourceText: srcText,
          targetText: tgtText,
          resultText: srcText,
        });
      } else {
        changesSummary.push({
          clauseId,
          label,
          action: 'deleted_source',
          baseText,
          sourceText: '',
          targetText: '',
          resultText: '',
        });
      }
      continue;
    }

    // Only source changed
    if (clausesEqual(base, tgt) && !clausesEqual(base, src)) {
      if (src) {
        mergedClauses.push({ ...src, orderIndex: mergedClauses.length });
        changesSummary.push({
          clauseId,
          label,
          action: base ? 'kept_source' : 'added_source',
          baseText,
          sourceText: srcText,
          targetText: tgtText,
          resultText: srcText,
        });
      } else {
        changesSummary.push({
          clauseId,
          label,
          action: 'deleted_source',
          baseText,
          sourceText: '',
          targetText: tgtText,
          resultText: '',
        });
      }
      continue;
    }

    // Only target changed
    if (clausesEqual(base, src) && !clausesEqual(base, tgt)) {
      if (tgt) {
        mergedClauses.push({ ...tgt, orderIndex: mergedClauses.length });
        changesSummary.push({
          clauseId,
          label,
          action: base ? 'kept_target' : 'added_target',
          baseText,
          sourceText: srcText,
          targetText: tgtText,
          resultText: tgtText,
        });
      } else {
        changesSummary.push({
          clauseId,
          label,
          action: 'deleted_target',
          baseText,
          sourceText: srcText,
          targetText: '',
          resultText: '',
        });
      }
      continue;
    }

    // CONFLICT: both sides diverged from base!
    const kind: MergeConflictItem['kind'] =
      !base && src && tgt
        ? 'both_added'
        : (src && !tgt) || (!src && tgt)
        ? 'delete_modify'
        : 'both_modified';

    const existing = existingResolutions.get(clauseId);
    const conflict: MergeConflictItem = {
      clauseId,
      label,
      kind,
      baseText,
      sourceText: srcText,
      targetText: tgtText,
      openCommentCount,
      resolution: existing?.resolution,
      customText: existing?.customText,
      reason: existing?.reason,
    };
    conflicts.push(conflict);

    if (existing?.resolution) {
      let chosenClause: DocumentClause | null = null;
      if (existing.resolution === 'keep_source' && src) {
        chosenClause = { ...src };
      } else if (existing.resolution === 'keep_target' && tgt) {
        chosenClause = { ...tgt };
      } else if (existing.resolution === 'custom') {
        const text = (existing.customText ?? '').trim();
        if (text.length > 0) {
          const template = src ?? tgt ?? base!;
          chosenClause = {
            ...template,
            text,
            runs: [{ text }],
            version: Math.max(src?.version ?? 1, tgt?.version ?? 1) + 1,
          };
        }
      }

      if (chosenClause) {
        chosenClause.orderIndex = mergedClauses.length;
        mergedClauses.push(chosenClause);
      }

      changesSummary.push({
        clauseId,
        label,
        action: 'resolved',
        baseText,
        sourceText: srcText,
        targetText: tgtText,
        resultText: chosenClause?.text ?? '(Deleted by resolution)',
      });
    } else {
      // Unresolved conflict — retain target tentatively in preview only (cannot merge until resolved!)
      if (tgt) {
        mergedClauses.push({ ...tgt, orderIndex: mergedClauses.length });
      } else if (src) {
        mergedClauses.push({ ...src, orderIndex: mergedClauses.length });
      }
      changesSummary.push({
        clauseId,
        label,
        action: 'conflict',
        baseText,
        sourceText: srcText,
        targetText: tgtText,
        resultText: 'Conflict requires resolution',
      });
    }
  }

  const unresolvedCount = conflicts.filter((c) => !c.resolution).length;
  const previewDigest = computeMergePreviewDigest(
    sourceRevision.id,
    targetRevision.id,
    mergedClauses
  );

  return {
    reviewRequestId,
    sourceBranchId,
    sourceBranchName,
    sourceRevisionId: sourceRevision.id,
    sourceVersionNumber: sourceRevision.versionNumber,
    targetBranchId,
    targetBranchName,
    targetRevisionId: targetRevision.id,
    targetVersionNumber: targetRevision.versionNumber,
    commonAncestorRevisionId: baseRevision.id,
    commonAncestorVersionNumber: baseRevision.versionNumber,
    canMergeCleanly: unresolvedCount === 0,
    mergedClauses,
    conflicts,
    changesSummary,
    previewDigest,
  };
}

/**
 * Re-anchors comments after a document revision changes.
 * Preserves identity across edits/moves. If a clause is deleted, marks the comment
 * 'unresolved' instead of attaching it to unrelated text.
 */
export function computeAnchorStatusAfterEdit(
  commentClauseId: string,
  quotedText: string,
  prevClauses: DocumentClause[],
  nextClauses: DocumentClause[]
): 'anchored' | 'moved' | 'unresolved' {
  const prevIdx = prevClauses.findIndex((c) => c.clauseId === commentClauseId);
  const nextIdx = nextClauses.findIndex((c) => c.clauseId === commentClauseId);

  if (nextIdx === -1) {
    // Check if the exact quoted text was split/copied? No, avoid silently mis-attaching to unrelated text!
    return 'unresolved';
  }

  if (prevIdx !== -1 && prevIdx !== nextIdx) {
    return 'moved';
  }

  const nextText = nextClauses[nextIdx].text;
  if (quotedText && !nextText.toLowerCase().includes(quotedText.toLowerCase().slice(0, Math.min(20, quotedText.length)))) {
    // Clause still exists but wording changed substantially
    return 'moved';
  }

  return 'anchored';
}
