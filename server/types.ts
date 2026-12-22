export type CaseRole = 'partner' | 'editor' | 'reviewer';

export type ReviewState =
  | 'draft'
  | 'in_review'
  | 'changes_requested'
  | 'approved'
  | 'merged';

export type AIRequestState =
  | 'queued'
  | 'running'
  | 'waiting_review'
  | 'completed'
  | 'cancelled'
  | 'failed';

export type BlockType = 'heading1' | 'heading2' | 'heading3' | 'paragraph' | 'bullet' | 'numbered';

export interface TextRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
}

export interface DocumentClause {
  clauseId: string;
  label: string; // e.g., "Clause 1", "Clause 2", "Heading"
  type: BlockType;
  runs: TextRun[];
  text: string; // canonical plain-text representation for diff/search/anchors
  orderIndex: number;
  version: number;
  updatedBy?: string;
  updatedAt?: string;
}

export interface FirmRecord {
  id: string;
  name: string;
  slug: string;
}

export interface ClientRecord {
  id: string;
  firmId: string;
  name: string;
}

export interface CaseRecord {
  id: string;
  firmId: string;
  firmName?: string;
  clientId: string;
  clientName?: string;
  title: string;
  summary: string;
  restricted: boolean;
  role?: CaseRole;
}

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  title: string;
  firmId: string;
  firmName?: string;
  invited?: boolean;
  avatarColor: string;
}

export interface CaseMemberRecord {
  id: string;
  caseId: string;
  userId: string;
  userName: string;
  userEmail: string;
  userTitle: string;
  userFirmName: string;
  invited: boolean;
  role: CaseRole;
  avatarColor: string;
  grantedBy: string;
  grantedAt: string;
  revokedAt: string | null;
}

export interface FolderRecord {
  id: string;
  caseId: string;
  parentId: string | null;
  name: string;
  createdBy: string;
  createdAt: string;
}

export interface DocumentRecord {
  id: string;
  sourceId?: string;
  caseId: string;
  folderId: string | null;
  title: string;
  originalFilename: string;
  mimeType: string;
  docType: 'agreement' | 'supporting' | 'note' | 'checklist' | 'amendment';
  sourceVersionLabel: string;
  currentVersionNumber: number;
  encryptedBlobKey: string;
  fileSha256: string;
  fileSizeBytes: number;
  archived: boolean;
  replacedByDocId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  isEditable: boolean;
  extractedText?: string;
  branches?: BranchRecord[];
}

export interface BranchRecord {
  id: string;
  documentId: string;
  caseId: string;
  name: string;
  isMain: boolean;
  headRevisionId: string;
  baseRevisionId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface RevisionRecord {
  id: string;
  documentId: string;
  branchId: string;
  caseId: string;
  versionNumber: number;
  parentRevisionId: string | null;
  secondParentRevisionId: string | null;
  authorId: string;
  authorName: string;
  changeNote: string;
  clauses: DocumentClause[];
  contentDigest: string;
  sourceFileSha256: string | null;
  createdAt: string;
}

export interface CommentRecord {
  id: string;
  caseId: string;
  documentId: string;
  branchId: string;
  revisionId: string;
  clauseId: string;
  quotedText: string;
  sourceVersionLabel: string;
  anchorStatus: 'anchored' | 'moved' | 'unresolved' | 'older_version';
  body: string;
  status: 'open' | 'resolved';
  authorId: string;
  authorName: string;
  authorRole: CaseRole;
  createdAt: string;
  resolvedBy: string | null;
  resolvedAt: string | null;
}

export interface FindingRecord {
  id: string;
  caseId: string;
  fieldKey: 'effective_date' | 'liability_cap' | 'notice_period';
  fieldLabel: string;
  documentId: string;
  documentTitle: string;
  sourceFilename: string;
  sourceVersionLabel: string;
  revisionId: string | null;
  clauseId: string | null;
  clauseLabel: string | null;
  extractedValue: string; // e.g., "15 June 2027" or "UNKNOWN"
  excerpt: string;
  status: 'ok' | 'conflict' | 'unknown' | 'older_version' | 'source_unavailable';
  lawyerCorrection: string | null;
  lawyerCorrectionBy: string | null;
  lawyerCorrectionNote: string | null;
  lawyerCorrectionAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MergeConflictItem {
  clauseId: string;
  label: string;
  kind: 'both_modified' | 'delete_modify' | 'both_added' | 'moved_and_modified';
  baseText: string;
  sourceText: string;
  targetText: string;
  openCommentCount: number;
  resolution?: 'keep_source' | 'keep_target' | 'custom';
  customText?: string;
  reason?: string;
}

export interface MergePreview {
  reviewRequestId: string;
  sourceBranchId: string;
  sourceBranchName: string;
  sourceRevisionId: string;
  sourceVersionNumber: number;
  targetBranchId: string;
  targetBranchName: string;
  targetRevisionId: string;
  targetVersionNumber: number;
  commonAncestorRevisionId: string | null;
  commonAncestorVersionNumber: number | null;
  canMergeCleanly: boolean;
  error?: string;
  mergedClauses: DocumentClause[];
  conflicts: MergeConflictItem[];
  changesSummary: Array<{
    clauseId: string;
    label: string;
    action: 'unchanged' | 'kept_source' | 'kept_target' | 'added_source' | 'added_target' | 'deleted_source' | 'deleted_target' | 'conflict' | 'resolved';
    baseText: string;
    sourceText: string;
    targetText: string;
    resultText: string;
  }>;
  previewDigest: string;
}

export interface ReviewRequestRecord {
  id: string;
  caseId: string;
  documentId: string;
  sourceBranchId: string;
  sourceBranchName: string;
  targetBranchId: string;
  targetBranchName: string;
  title: string;
  description: string;
  state: ReviewState;
  sourceRevisionIdSnapshot: string | null;
  targetRevisionIdSnapshot: string | null;
  commonAncestorRevisionId: string | null;
  combinedDigest: string | null;
  conflictsJson: MergeConflictItem[];
  mergedClausesJson: DocumentClause[] | null;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  mergedRevisionId: string | null;
  approvals: ApprovalRecord[];
}

export interface ApprovalRecord {
  id: string;
  reviewRequestId: string;
  approverId: string;
  approverName: string;
  sourceRevisionId: string;
  targetRevisionId: string;
  combinedDigest: string;
  decision: 'approved' | 'changes_requested';
  note: string;
  status: 'valid' | 'superseded' | 'invalidated';
  createdAt: string;
}

export interface CaseContextRecord {
  id: string;
  caseId: string;
  title: string;
  instruction: string;
  sourceRef: string;
  allowedForAi: boolean;
  authorId: string;
  authorName: string;
  updatedAt: string;
  deleted: boolean;
}

export interface AIRequestRecord {
  id: string;
  caseId: string;
  documentId: string;
  branchId: string;
  inputRevisionId: string;
  inputVersionNumber: number;
  clauseId: string;
  clauseLabel: string;
  originalText: string;
  proposedText: string | null;
  rationale: string | null;
  sourceRefs: string[];
  contextSnapshotIds: string[];
  contextSnapshotDigest: string;
  instructionPrompt: string;
  mode: 'demo' | 'live';
  scenario: 'standard' | 'delayed' | 'failure' | 'duplicate' | 'cancel_race';
  state: AIRequestState;
  progress: number;
  errorMessage: string | null;
  statusNote: string | null;
  userFeedback: 'helpful' | 'needs_work' | null;
  appliedRevisionId: string | null;
  previousRevisionIdForUndo: string | null;
  requestedBy: string;
  requestedByName: string;
  createdAt: string;
  updatedAt: string;
  deliveryCount: number;
  attemptNumber?: number;
  parentAiRequestId?: string | null;
}

export interface AuditLogRecord {
  id: string;
  caseId: string;
  actorId: string | null;
  actorName: string;
  action: string;
  entityType: string;
  entityId: string | null;
  summary: string;
  createdAt: string;
}

export interface InvitationRecord {
  id: string;
  caseId: string;
  email: string;
  role: CaseRole;
  createdBy: string;
  createdByName: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: string | null;
  createdAt: string;
}
