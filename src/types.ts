export type {
  CaseRole,
  ReviewState,
  AIRequestState,
  BlockType,
  TextRun,
  DocumentClause,
  CaseRecord,
  UserRecord,
  CaseMemberRecord,
  FolderRecord,
  DocumentRecord,
  BranchRecord,
  RevisionRecord,
  CommentRecord,
  FindingRecord,
  MergeConflictItem,
  MergePreview,
  ReviewRequestRecord,
  ApprovalRecord,
  CaseContextRecord,
  AIRequestRecord,
  AuditLogRecord,
  InvitationRecord,
} from '../server/types.ts';

export interface DemoAccount {
  email: string;
  name: string;
  title: string;
  firmName: string;
  invited: boolean;
  avatarColor: string;
}

export interface PresenceUser {
  userId: string;
  userName: string;
  avatarColor: string;
  activeClauseId: string | null;
}

export interface CaseOverviewPayload {
  case: import('../server/types.ts').CaseRecord;
  folders: import('../server/types.ts').FolderRecord[];
  documents: import('../server/types.ts').DocumentRecord[];
  members: import('../server/types.ts').CaseMemberRecord[];
  reviewRequests: import('../server/types.ts').ReviewRequestRecord[];
  findings: import('../server/types.ts').FindingRecord[];
  contexts: import('../server/types.ts').CaseContextRecord[];
  invitations: import('../server/types.ts').InvitationRecord[];
  auditLogs: import('../server/types.ts').AuditLogRecord[];
}

export interface DocumentWorkspacePayload {
  role: import('../server/types.ts').CaseRole;
  document: import('../server/types.ts').DocumentRecord;
  branches: import('../server/types.ts').BranchRecord[];
  revisions: import('../server/types.ts').RevisionRecord[];
  comments: import('../server/types.ts').CommentRecord[];
  findings: import('../server/types.ts').FindingRecord[];
  reviewRequests: import('../server/types.ts').ReviewRequestRecord[];
  aiRequests: import('../server/types.ts').AIRequestRecord[];
  contexts: import('../server/types.ts').CaseContextRecord[];
}
