import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { WebSocket, WebSocketServer } from 'ws';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import {
  decryptStoredFile,
  encryptAndStoreFile,
  generateOpaqueToken,
  hashPassword,
  newId,
  sha256Hex,
  verifyPassword,
} from './server/crypto.ts';
import { getDb, runInTransaction } from './server/db.ts';
import {
  extractLegalReviewDetails,
  generateDocxBuffer,
  importDocxBuffer,
} from './server/docxPdf.ts';
import {
  computeAnchorStatusAfterEdit,
  computeContentDigest,
  performThreeWayMerge,
} from './server/mergeEngine.ts';
import {
  DEMO_PASSWORD,
  generatePreparedAiRewrite,
  getEnvAiMode,
  seedDatabase,
  V2_FIXTURE_PATH,
} from './server/seedData.ts';
import type {
  AIRequestRecord,
  ApprovalRecord,
  BranchRecord,
  CaseContextRecord,
  CaseRole,
  CommentRecord,
  DocumentClause,
  FindingRecord,
  MergeConflictItem,
  ReviewRequestRecord,
  RevisionRecord,
  UserRecord,
} from './server/types.ts';

interface AuthContext {
  user: UserRecord;
  sessionId: string;
}

interface AuthedRequest extends Request {
  auth?: AuthContext;
}

interface WsClientMeta {
  ws: WebSocket;
  userId: string;
  userName: string;
  avatarColor: string;
  sessionId: string;
  caseId: string | null;
  documentId: string | null;
  branchId: string | null;
  activeClauseId: string | null;
}

const PORT = Number(process.env.PORT || 3000);
const ROLE_RANK: Record<CaseRole, number> = {
  reviewer: 1,
  editor: 2,
  partner: 3,
};

const ALLOWED_UPLOAD_EXTS = new Set(['.docx', '.pdf', '.txt']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

// Active WebSocket clients keyed by socket
const wsClients = new Set<WsClientMeta>();

function sanitizeAuditSummary(summary: string): string {
  // Operational audit logs keep attributable actor/action/case/version metadata without dumping raw body text
  return summary.slice(0, 240);
}

function logAudit(
  caseId: string,
  actor: { id: string | null; name: string },
  action: string,
  entityType: string,
  entityId: string | null,
  summary: string
): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO audit_logs (id, case_id, actor_id, actor_name, action, entity_type, entity_id, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(newId('aud'), caseId, actor.id, actor.name, action, entityType, entityId, sanitizeAuditSummary(summary), new Date().toISOString());
}

function getUserById(userId: string): UserRecord | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT u.id, u.email, u.name, u.title, u.firm_id, u.invited, u.avatar_color, f.name as firm_name
    FROM users u
    JOIN firms f ON f.id = u.firm_id
    WHERE u.id = ?
  `).get(userId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    title: String(row.title),
    firmId: String(row.firm_id),
    firmName: String(row.firm_name),
    invited: Number(row.invited) === 1,
    avatarColor: String(row.avatar_color),
  };
}

/**
 * Central server-side authorization guard.
 * Verifies BOTH active case membership AND firm boundary (invited reviewers may only join
 * the explicitly granted case; regular lawyers can never cross firm boundaries).
 */
function checkCaseAccess(userId: string, caseId: string, minRole?: CaseRole): {
  allowed: boolean;
  role: CaseRole | null;
  firmId: string | null;
} {
  const db = getDb();
  const row = db.prepare(`
    SELECT cm.role, cm.revoked_at, u.firm_id as user_firm_id, u.invited as user_invited, c.firm_id as case_firm_id
    FROM case_memberships cm
    JOIN users u ON u.id = cm.user_id
    JOIN cases c ON c.id = cm.case_id
    WHERE cm.case_id = ? AND cm.user_id = ?
  `).get(caseId, userId) as Record<string, unknown> | undefined;

  if (!row) return { allowed: false, role: null, firmId: null };
  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    return { allowed: false, role: null, firmId: null };
  }

  const userFirmId = String(row.user_firm_id);
  const caseFirmId = String(row.case_firm_id);
  const isInvited = Number(row.user_invited) === 1;

  // Enforce firm isolation strictly
  if (!isInvited && userFirmId !== caseFirmId) {
    return { allowed: false, role: null, firmId: null };
  }

  const role = String(row.role) as CaseRole;
  if (minRole && ROLE_RANK[role] < ROLE_RANK[minRole]) {
    return { allowed: false, role, firmId: caseFirmId };
  }

  return { allowed: true, role, firmId: caseFirmId };
}

function getDocumentCaseId(docId: string): string | null {
  const db = getDb();
  const row = db.prepare('SELECT case_id FROM documents WHERE id = ?').get(docId) as { case_id: string } | undefined;
  return row ? String(row.case_id) : null;
}

function getBranchRow(branchId: string): Record<string, unknown> | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM branches WHERE id = ?').get(branchId) as Record<string, unknown> | undefined;
  return row ?? null;
}

function mapRevisionRow(row: Record<string, unknown>): RevisionRecord {
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    branchId: String(row.branch_id),
    caseId: String(row.case_id),
    versionNumber: Number(row.version_number),
    parentRevisionId: row.parent_revision_id ? String(row.parent_revision_id) : null,
    secondParentRevisionId: row.second_parent_revision_id ? String(row.second_parent_revision_id) : null,
    authorId: String(row.author_id),
    authorName: String(row.author_name),
    changeNote: String(row.change_note),
    clauses: JSON.parse(String(row.clauses_json)) as DocumentClause[],
    contentDigest: String(row.content_digest),
    sourceFileSha256: row.source_file_sha256 ? String(row.source_file_sha256) : null,
    createdAt: String(row.created_at),
  };
}

function mapBranchRow(row: Record<string, unknown>): BranchRecord {
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    caseId: String(row.case_id),
    name: String(row.name),
    isMain: Number(row.is_main) === 1,
    headRevisionId: String(row.head_revision_id),
    baseRevisionId: row.base_revision_id ? String(row.base_revision_id) : null,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapCommentRow(row: Record<string, unknown>): CommentRecord {
  return {
    id: String(row.id),
    caseId: String(row.case_id),
    documentId: String(row.document_id),
    branchId: String(row.branch_id),
    revisionId: String(row.revision_id),
    clauseId: String(row.clause_id),
    quotedText: String(row.quoted_text),
    sourceVersionLabel: String(row.source_version_label),
    anchorStatus: String(row.anchor_status) as CommentRecord['anchorStatus'],
    body: String(row.body),
    status: String(row.status) as CommentRecord['status'],
    authorId: String(row.author_id),
    authorName: String(row.author_name),
    authorRole: String(row.author_role) as CaseRole,
    createdAt: String(row.created_at),
    resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
  };
}

function mapFindingRow(row: Record<string, unknown>): FindingRecord {
  return {
    id: String(row.id),
    caseId: String(row.case_id),
    fieldKey: String(row.field_key) as FindingRecord['fieldKey'],
    fieldLabel: String(row.field_label),
    documentId: String(row.document_id),
    documentTitle: String(row.document_title),
    sourceFilename: String(row.source_filename),
    sourceVersionLabel: String(row.source_version_label),
    revisionId: row.revision_id ? String(row.revision_id) : null,
    clauseId: row.clause_id ? String(row.clause_id) : null,
    clauseLabel: row.clause_label ? String(row.clause_label) : null,
    extractedValue: String(row.extracted_value),
    excerpt: String(row.excerpt),
    status: String(row.status) as FindingRecord['status'],
    lawyerCorrection: row.lawyer_correction ? String(row.lawyer_correction) : null,
    lawyerCorrectionBy: row.lawyer_correction_by ? String(row.lawyer_correction_by) : null,
    lawyerCorrectionNote: row.lawyer_correction_note ? String(row.lawyer_correction_note) : null,
    lawyerCorrectionAt: row.lawyer_correction_at ? String(row.lawyer_correction_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapReviewRequestRow(row: Record<string, unknown>): ReviewRequestRecord {
  const db = getDb();
  const approvalRows = db.prepare(`
    SELECT * FROM merge_approvals WHERE review_request_id = ? ORDER BY created_at DESC
  `).all(String(row.id)) as Array<Record<string, unknown>>;

  const approvals: ApprovalRecord[] = approvalRows.map((a) => ({
    id: String(a.id),
    reviewRequestId: String(a.review_request_id),
    approverId: String(a.approver_id),
    approverName: String(a.approver_name),
    sourceRevisionId: String(a.source_revision_id),
    targetRevisionId: String(a.target_revision_id),
    combinedDigest: String(a.combined_digest),
    decision: String(a.decision) as ApprovalRecord['decision'],
    note: String(a.note),
    status: String(a.status) as ApprovalRecord['status'],
    createdAt: String(a.created_at),
  }));

  return {
    id: String(row.id),
    caseId: String(row.case_id),
    documentId: String(row.document_id),
    sourceBranchId: String(row.source_branch_id),
    sourceBranchName: String(row.source_branch_name),
    targetBranchId: String(row.target_branch_id),
    targetBranchName: String(row.target_branch_name),
    title: String(row.title),
    description: String(row.description),
    state: String(row.state) as ReviewRequestRecord['state'],
    sourceRevisionIdSnapshot: row.source_revision_id_snapshot ? String(row.source_revision_id_snapshot) : null,
    targetRevisionIdSnapshot: row.target_revision_id_snapshot ? String(row.target_revision_id_snapshot) : null,
    commonAncestorRevisionId: row.common_ancestor_revision_id ? String(row.common_ancestor_revision_id) : null,
    combinedDigest: row.combined_digest ? String(row.combined_digest) : null,
    conflictsJson: JSON.parse(String(row.conflicts_json || '[]')) as MergeConflictItem[],
    mergedClausesJson: row.merged_clauses_json ? (JSON.parse(String(row.merged_clauses_json)) as DocumentClause[]) : null,
    createdBy: String(row.created_by),
    createdByName: String(row.created_by_name),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    mergedRevisionId: row.merged_revision_id ? String(row.merged_revision_id) : null,
    approvals,
  };
}

function mapAiRequestRow(row: Record<string, unknown>): AIRequestRecord {
  return {
    id: String(row.id),
    caseId: String(row.case_id),
    documentId: String(row.document_id),
    branchId: String(row.branch_id),
    inputRevisionId: String(row.input_revision_id),
    inputVersionNumber: Number(row.input_version_number),
    clauseId: String(row.clause_id),
    clauseLabel: String(row.clause_label),
    originalText: String(row.original_text),
    proposedText: row.proposed_text ? String(row.proposed_text) : null,
    rationale: row.rationale ? String(row.rationale) : null,
    sourceRefs: JSON.parse(String(row.source_refs_json || '[]')) as string[],
    contextSnapshotIds: JSON.parse(String(row.context_snapshot_ids_json || '[]')) as string[],
    contextSnapshotDigest: String(row.context_snapshot_digest),
    instructionPrompt: String(row.instruction_prompt || ''),
    mode: String(row.mode) as 'demo' | 'live',
    scenario: String(row.scenario) as AIRequestRecord['scenario'],
    state: String(row.state) as AIRequestRecord['state'],
    progress: Number(row.progress),
    errorMessage: row.error_message ? String(row.error_message) : null,
    statusNote: row.status_note ? String(row.status_note) : null,
    userFeedback: row.user_feedback ? (String(row.user_feedback) as 'helpful' | 'needs_work') : null,
    appliedRevisionId: row.applied_revision_id ? String(row.applied_revision_id) : null,
    previousRevisionIdForUndo: row.previous_revision_id_for_undo ? String(row.previous_revision_id_for_undo) : null,
    requestedBy: String(row.requested_by),
    requestedByName: String(row.requested_by_name),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    deliveryCount: Number(row.delivery_count || 0),
    attemptNumber: Number(row.attempt_number || 1),
    parentAiRequestId: row.parent_ai_request_id ? String(row.parent_ai_request_id) : null,
  };
}

function getRevisionsMapForDoc(docId: string): Map<string, RevisionRecord> {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM revisions WHERE document_id = ?').all(docId) as Array<Record<string, unknown>>;
  const map = new Map<string, RevisionRecord>();
  for (const r of rows) {
    const rev = mapRevisionRow(r);
    map.set(rev.id, rev);
  }
  return map;
}

function getOpenCommentCounts(docId: string): Map<string, number> {
  const db = getDb();
  const rows = db.prepare(`
    SELECT clause_id, COUNT(*) as cnt
    FROM comments
    WHERE document_id = ? AND status = 'open'
    GROUP BY clause_id
  `).all(docId) as Array<{ clause_id: string; cnt: number }>;
  const map = new Map<string, number>();
  for (const r of rows) map.set(String(r.clause_id), Number(r.cnt));
  return map;
}

function getActiveContextDigest(caseId: string): { ids: string[]; titles: string[]; digest: string } {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, title, instruction, updated_at
    FROM case_contexts
    WHERE case_id = ? AND deleted = 0 AND allowed_for_ai = 1
    ORDER BY id ASC
  `).all(caseId) as Array<{ id: string; title: string; instruction: string; updated_at: string }>;
  const digest = sha256Hex(JSON.stringify(rows));
  return {
    ids: rows.map((r) => String(r.id)),
    titles: rows.map((r) => String(r.title)),
    digest,
  };
}

function authenticateToken(token: string | null | undefined): AuthContext | null {
  if (!token || token.length < 16) return null;
  const db = getDb();
  const tokenHash = sha256Hex(token);
  const row = db.prepare(`
    SELECT id, user_id, expires_at, revoked_at
    FROM sessions
    WHERE token_hash = ?
  `).get(tokenHash) as Record<string, unknown> | undefined;

  if (!row) return null;
  if (row.revoked_at !== null && row.revoked_at !== undefined) return null;
  if (new Date(String(row.expires_at)).getTime() < Date.now()) return null;

  const user = getUserById(String(row.user_id));
  if (!user) return null;
  return { user, sessionId: String(row.id) };
}

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  const ctx = authenticateToken(token);
  if (!ctx) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  req.auth = ctx;
  next();
}

function listAccessibleCases(userId: string) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT c.id, c.firm_id, c.client_id, c.title, c.summary, c.restricted,
           f.name as firm_name, cl.name as client_name, cm.role
    FROM cases c
    JOIN case_memberships cm ON cm.case_id = c.id
    JOIN users u ON u.id = cm.user_id
    JOIN firms f ON f.id = c.firm_id
    JOIN clients cl ON cl.id = c.client_id
    WHERE cm.user_id = ?
      AND cm.revoked_at IS NULL
      AND (u.invited = 1 OR u.firm_id = c.firm_id)
    ORDER BY f.name ASC, cl.name ASC
  `).all(userId) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    firmId: String(r.firm_id),
    firmName: String(r.firm_name),
    clientId: String(r.client_id),
    clientName: String(r.client_name),
    title: String(r.title),
    summary: String(r.summary),
    restricted: Number(r.restricted) === 1,
    role: String(r.role) as CaseRole,
  }));
}

function sendWs(client: WsClientMeta, payload: Record<string, unknown>): void {
  if (client.ws.readyState === WebSocket.OPEN) {
    client.ws.send(JSON.stringify(payload));
  }
}

function broadcastPresence(caseId: string, documentId: string, branchId: string): void {
  const active: Array<{
    userId: string;
    userName: string;
    avatarColor: string;
    activeClauseId: string | null;
  }> = [];

  for (const c of wsClients) {
    if (c.caseId === caseId && c.documentId === documentId && c.branchId === branchId) {
      if (checkCaseAccess(c.userId, caseId).allowed) {
        active.push({
          userId: c.userId,
          userName: c.userName,
          avatarColor: c.avatarColor,
          activeClauseId: c.activeClauseId,
        });
      }
    }
  }

  for (const c of wsClients) {
    if (c.caseId === caseId && c.documentId === documentId && c.branchId === branchId) {
      if (checkCaseAccess(c.userId, caseId).allowed) {
        sendWs(c, { type: 'presence:update', caseId, documentId, branchId, users: active });
      }
    }
  }
}

function broadcastCaseEvent(
  caseId: string,
  payload: Record<string, unknown>,
  filter?: { documentId?: string; branchId?: string }
): void {
  for (const c of wsClients) {
    if (c.caseId !== caseId) continue;
    if (filter?.documentId && c.documentId !== filter.documentId) continue;
    if (filter?.branchId && c.branchId !== filter.branchId) continue;
    // Always re-verify access against DB before emitting any live update!
    const access = checkCaseAccess(c.userId, caseId);
    if (!access.allowed) {
      sendWs(c, { type: 'access:revoked', caseId, reason: 'Your access to this case has been removed.' });
      c.ws.close(4403, 'Access revoked');
      wsClients.delete(c);
      continue;
    }
    sendWs(c, payload);
  }
}

function revokeUserLiveConnections(userId: string, caseId: string, reason: string): number {
  let closed = 0;
  for (const c of [...wsClients]) {
    if (c.userId === userId && c.caseId === caseId) {
      sendWs(c, { type: 'access:revoked', caseId, reason });
      try {
        c.ws.close(4403, 'Access revoked');
      } catch {
        // ignore close errors
      }
      wsClients.delete(c);
      closed += 1;
    }
  }
  return closed;
}

function invalidateReviewApprovalsForBranch(docId: string, branchId: string, reason: string): void {
  const db = getDb();
  const affected = db.prepare(`
    SELECT id, state FROM review_requests
    WHERE document_id = ? AND (source_branch_id = ? OR target_branch_id = ?) AND state != 'merged'
  `).all(docId, branchId, branchId) as Array<{ id: string; state: string }>;

  const now = new Date().toISOString();
  for (const rr of affected) {
    db.prepare(`
      UPDATE merge_approvals SET status = 'invalidated'
      WHERE review_request_id = ? AND status = 'valid'
    `).run(String(rr.id));
    if (rr.state === 'approved') {
      db.prepare(`
        UPDATE review_requests SET state = 'in_review', updated_at = ?
        WHERE id = ?
      `).run(now, String(rr.id));
    }
  }
}

function recomputeFindingStatusesForCase(caseId: string): void {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, field_key, extracted_value, status, document_id
    FROM findings WHERE case_id = ?
  `).all(caseId) as Array<{ id: string; field_key: string; extracted_value: string; status: string; document_id: string }>;

  const activeDocs = new Set(
    (db.prepare('SELECT id FROM documents WHERE case_id = ? AND archived = 0').all(caseId) as Array<{ id: string }>)
      .map((d) => String(d.id))
  );

  const byField = new Map<string, Array<{ id: string; value: string; status: string }>>();
  for (const r of rows) {
    if (!activeDocs.has(String(r.document_id))) {
      // Never lose older version links — keep status 'older_version' unless 'source_unavailable'
      if (r.status !== 'source_unavailable') {
        db.prepare(`UPDATE findings SET status = 'older_version' WHERE id = ?`).run(String(r.id));
      }
      continue;
    }
    const list = byField.get(String(r.field_key)) ?? [];
    list.push({ id: String(r.id), value: String(r.extracted_value), status: String(r.status) });
    byField.set(String(r.field_key), list);
  }

  for (const [, list] of byField.entries()) {
    const knownVals = list.filter((x) => !/^unknown/i.test(x.value)).map((x) => x.value.replace(/\s*\(proposed\)/i, '').trim().toLowerCase());
    const distinct = new Set(knownVals);
    for (const item of list) {
      if (/^unknown/i.test(item.value)) {
        db.prepare(`UPDATE findings SET status = 'unknown' WHERE id = ?`).run(item.id);
      } else if (distinct.size > 1) {
        db.prepare(`UPDATE findings SET status = 'conflict' WHERE id = ?`).run(item.id);
      } else {
        db.prepare(`UPDATE findings SET status = 'ok' WHERE id = ?`).run(item.id);
      }
    }
  }
}

async function createApp() {
  await seedDatabase({ reset: false });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '4mb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Public status (no secrets leaked)
  app.get('/api/demo/status', (_req, res) => {
    res.json({
      liveAiConfigured: Boolean(process.env.GEMINI_API_KEY),
      defaultAiMode: getEnvAiMode(),
      demoPasswordHint: DEMO_PASSWORD,
      encryptionScheme: 'AES-256-GCM envelope encryption (per-file DEK)',
    });
  });

  // Public test-account directory for easy reviewer sign-in (NO private case/doc info)
  app.get('/api/auth/demo-directory', (_req, res) => {
    const db = getDb();
    const rows = db.prepare(`
      SELECT u.email, u.name, u.title, u.invited, u.avatar_color, f.name as firm_name
      FROM users u
      JOIN firms f ON f.id = u.firm_id
      ORDER BY f.name ASC, u.invited ASC, u.name ASC
    `).all() as Array<Record<string, unknown>>;

    res.json({
      accounts: rows.map((r) => ({
        email: String(r.email),
        name: String(r.name),
        title: String(r.title),
        firmName: String(r.firm_name),
        invited: Number(r.invited) === 1,
        avatarColor: String(r.avatar_color),
      })),
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const db = getDb();
    const row = db.prepare(`
      SELECT id, email, password_hash FROM users WHERE lower(email) = ?
    `).get(email) as { id: string; email: string; password_hash: string } | undefined;

    if (!row || !verifyPassword(password, String(row.password_hash))) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const token = generateOpaqueToken();
    const sessionId = newId('ses');
    const now = new Date();
    const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    db.prepare(`
      INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, NULL)
    `).run(sessionId, String(row.id), sha256Hex(token), now.toISOString(), expires.toISOString());

    const user = getUserById(String(row.id))!;
    const cases = listAccessibleCases(user.id);
    res.json({ token, user, cases });
  });

  app.post('/api/auth/logout', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    const sessionId = req.auth!.sessionId;
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), sessionId);
    for (const c of [...wsClients]) {
      if (c.sessionId === sessionId) {
        c.ws.close(4401, 'Logged out');
        wsClients.delete(c);
      }
    }
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
    const user = req.auth!.user;
    const cases = listAccessibleCases(user.id);
    res.json({ user, cases });
  });

  // Accept single-use expiring invitation link
  app.post('/api/invitations/accept', (req, res) => {
    const token = String(req.body?.token || '').trim();
    const name = String(req.body?.name || '').trim();
    const password = String(req.body?.password || '').trim();
    if (!token) {
      res.status(400).json({ error: 'Invitation token is required.' });
      return;
    }

    const db = getDb();
    const tokenHash = sha256Hex(token);

    try {
      const result = runInTransaction(() => {
        const inv = db.prepare(`
          SELECT * FROM invitations WHERE token_hash = ?
        `).get(tokenHash) as Record<string, unknown> | undefined;

        if (!inv) {
          throw Object.assign(new Error('Invitation not found or invalid.'), { status: 404 });
        }
        if (inv.used_at) {
          throw Object.assign(new Error('This invitation link has already been used.'), { status: 410 });
        }
        if (new Date(String(inv.expires_at)).getTime() < Date.now()) {
          throw Object.assign(new Error('This invitation link has expired.'), { status: 410 });
        }

        const caseRow = db.prepare('SELECT id, firm_id FROM cases WHERE id = ?').get(String(inv.case_id)) as { id: string; firm_id: string };
        const email = String(inv.email).toLowerCase();
        let userRow = db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email) as { id: string } | undefined;
        const now = new Date().toISOString();
        let userId: string;

        if (!userRow) {
          if (!name || password.length < 6) {
            throw Object.assign(new Error('New invited users must provide a name and password (min 6 characters).'), { status: 400 });
          }
          userId = newId('user');
          db.prepare(`
            INSERT INTO users (id, email, name, title, firm_id, invited, password_hash, avatar_color, created_at)
            VALUES (?, ?, ?, ?, ?, 1, ?, '#7C5828', ?)
          `).run(userId, email, name, `Invited Lawyer (${String(inv.role)})`, String(caseRow.firm_id), hashPassword(password), now);
        } else {
          userId = String(userRow.id);
        }

        // Upsert membership
        const existingMem = db.prepare('SELECT id FROM case_memberships WHERE case_id = ? AND user_id = ?').get(String(inv.case_id), userId) as { id: string } | undefined;
        if (existingMem) {
          db.prepare('UPDATE case_memberships SET role = ?, revoked_at = NULL, granted_by = ?, granted_at = ? WHERE id = ?')
            .run(String(inv.role), String(inv.created_by), now, String(existingMem.id));
        } else {
          db.prepare(`
            INSERT INTO case_memberships (id, case_id, user_id, role, granted_by, granted_at, revoked_at)
            VALUES (?, ?, ?, ?, ?, ?, NULL)
          `).run(newId('mem'), String(inv.case_id), userId, String(inv.role), String(inv.created_by), now);
        }

        // Single-use lock
        db.prepare('UPDATE invitations SET used_at = ?, used_by = ? WHERE id = ?').run(now, userId, String(inv.id));
        logAudit(String(inv.case_id), { id: userId, name: name || email }, 'invitation.accepted', 'invitation', String(inv.id), `Accepted single-use ${String(inv.role)} invitation for ${email}.`);

        // Issue session token
        const sessionToken = generateOpaqueToken();
        const sessionId = newId('ses');
        db.prepare(`
          INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, revoked_at)
          VALUES (?, ?, ?, ?, ?, NULL)
        `).run(sessionId, userId, sha256Hex(sessionToken), now, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());

        return { userId, sessionToken, caseId: String(inv.case_id) };
      });

      const user = getUserById(result.userId)!;
      res.json({
        token: result.sessionToken,
        user,
        cases: listAccessibleCases(user.id),
        joinedCaseId: result.caseId,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; message?: string };
      res.status(e.status || 400).json({ error: e.message || 'Could not accept invitation.' });
    }
  });

  // Cases list
  app.get('/api/cases', requireAuth, (req: AuthedRequest, res) => {
    res.json({ cases: listAccessibleCases(req.auth!.user.id) });
  });

  // Case workspace overview (strictly authorized)
  app.get('/api/cases/:caseId', requireAuth, (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    const access = checkCaseAccess(req.auth!.user.id, caseId);
    if (!access.allowed) {
      res.status(403).json({ error: 'Access denied or resource not found.' });
      return;
    }

    const db = getDb();
    const caseRow = db.prepare(`
      SELECT c.*, f.name as firm_name, cl.name as client_name
      FROM cases c
      JOIN firms f ON f.id = c.firm_id
      JOIN clients cl ON cl.id = c.client_id
      WHERE c.id = ?
    `).get(caseId) as Record<string, unknown>;

    const folders = (db.prepare('SELECT * FROM folders WHERE case_id = ? ORDER BY name ASC').all(caseId) as Array<Record<string, unknown>>)
      .map((f) => ({
        id: String(f.id),
        caseId: String(f.case_id),
        parentId: f.parent_id ? String(f.parent_id) : null,
        name: String(f.name),
        createdBy: String(f.created_by),
        createdAt: String(f.created_at),
      }));

    const docRows = db.prepare('SELECT * FROM documents WHERE case_id = ? ORDER BY archived ASC, original_filename ASC').all(caseId) as Array<Record<string, unknown>>;
    const branchRows = db.prepare('SELECT * FROM branches WHERE case_id = ? ORDER BY is_main DESC, created_at ASC').all(caseId) as Array<Record<string, unknown>>;
    const branchesByDoc = new Map<string, BranchRecord[]>();
    for (const b of branchRows) {
      const mapped = mapBranchRow(b);
      const list = branchesByDoc.get(mapped.documentId) ?? [];
      list.push(mapped);
      branchesByDoc.set(mapped.documentId, list);
    }

    const documents = docRows.map((d) => ({
      id: String(d.id),
      sourceId: d.source_id ? String(d.source_id) : '',
      caseId: String(d.case_id),
      folderId: d.folder_id ? String(d.folder_id) : null,
      title: String(d.title),
      originalFilename: String(d.original_filename),
      mimeType: String(d.mime_type),
      docType: String(d.doc_type),
      sourceVersionLabel: String(d.source_version_label),
      currentVersionNumber: Number(d.current_version_number),
      fileSha256: String(d.file_sha256),
      fileSizeBytes: Number(d.file_size_bytes),
      archived: Number(d.archived) === 1,
      replacedByDocId: d.replaced_by_doc_id ? String(d.replaced_by_doc_id) : null,
      isEditable: Number(d.is_editable) === 1,
      createdBy: String(d.created_by),
      createdAt: String(d.created_at),
      updatedAt: String(d.updated_at),
      branches: branchesByDoc.get(String(d.id)) ?? [],
    }));

    const memberRows = db.prepare(`
      SELECT cm.*, u.name as user_name, u.email as user_email, u.title as user_title,
             u.invited as user_invited, u.avatar_color, f.name as user_firm_name
      FROM case_memberships cm
      JOIN users u ON u.id = cm.user_id
      JOIN firms f ON f.id = u.firm_id
      WHERE cm.case_id = ?
      ORDER BY cm.revoked_at IS NOT NULL ASC, u.name ASC
    `).all(caseId) as Array<Record<string, unknown>>;

    const members = memberRows.map((m) => ({
      id: String(m.id),
      caseId: String(m.case_id),
      userId: String(m.user_id),
      userName: String(m.user_name),
      userEmail: String(m.user_email),
      userTitle: String(m.user_title),
      userFirmName: String(m.user_firm_name),
      invited: Number(m.user_invited) === 1,
      role: String(m.role) as CaseRole,
      avatarColor: String(m.avatar_color),
      grantedBy: String(m.granted_by),
      grantedAt: String(m.granted_at),
      revokedAt: m.revoked_at ? String(m.revoked_at) : null,
    }));

    const reviewRows = db.prepare('SELECT * FROM review_requests WHERE case_id = ? ORDER BY updated_at DESC').all(caseId) as Array<Record<string, unknown>>;
    const auditRows = db.prepare('SELECT * FROM audit_logs WHERE case_id = ? ORDER BY created_at DESC LIMIT 60').all(caseId) as Array<Record<string, unknown>>;
    const findingRows = db.prepare('SELECT * FROM findings WHERE case_id = ? ORDER BY field_key ASC, created_at ASC').all(caseId) as Array<Record<string, unknown>>;
    const contextRows = db.prepare('SELECT * FROM case_contexts WHERE case_id = ? AND deleted = 0 ORDER BY updated_at DESC').all(caseId) as Array<Record<string, unknown>>;
    const invitationRows = access.role === 'partner'
      ? (db.prepare('SELECT id, case_id, email, role, created_by, created_by_name, expires_at, used_at, used_by, created_at FROM invitations WHERE case_id = ? ORDER BY created_at DESC LIMIT 20').all(caseId) as Array<Record<string, unknown>>)
      : [];

    res.json({
      case: {
        id: String(caseRow.id),
        firmId: String(caseRow.firm_id),
        firmName: String(caseRow.firm_name),
        clientId: String(caseRow.client_id),
        clientName: String(caseRow.client_name),
        title: String(caseRow.title),
        summary: String(caseRow.summary),
        restricted: Number(caseRow.restricted) === 1,
        role: access.role,
      },
      folders,
      documents,
      members,
      reviewRequests: reviewRows.map(mapReviewRequestRow),
      findings: findingRows.map(mapFindingRow),
      contexts: contextRows.map((c) => ({
        id: String(c.id),
        caseId: String(c.case_id),
        title: String(c.title),
        instruction: String(c.instruction),
        sourceRef: String(c.source_ref),
        allowedForAi: Number(c.allowed_for_ai) === 1,
        authorId: String(c.author_id),
        authorName: String(c.author_name),
        updatedAt: String(c.updated_at),
        deleted: Number(c.deleted) === 1,
      })),
      invitations: invitationRows.map((i) => ({
        id: String(i.id),
        caseId: String(i.case_id),
        email: String(i.email),
        role: String(i.role) as CaseRole,
        createdBy: String(i.created_by),
        createdByName: String(i.created_by_name),
        expiresAt: String(i.expires_at),
        usedAt: i.used_at ? String(i.used_at) : null,
        usedBy: i.used_by ? String(i.used_by) : null,
        createdAt: String(i.created_at),
      })),
      auditLogs: auditRows.map((a) => ({
        id: String(a.id),
        caseId: String(a.case_id),
        actorId: a.actor_id ? String(a.actor_id) : null,
        actorName: String(a.actor_name),
        action: String(a.action),
        entityType: String(a.entity_type),
        entityId: a.entity_id ? String(a.entity_id) : null,
        summary: String(a.summary),
        createdAt: String(a.created_at),
      })),
    });
  });

  // Case-scoped search (never crosses firms or cases!)
  app.get('/api/cases/:caseId/search', requireAuth, (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    const access = checkCaseAccess(req.auth!.user.id, caseId);
    if (!access.allowed) {
      res.status(403).json({ error: 'Access denied or resource not found.' });
      return;
    }

    const q = String(req.query.q || '').trim().toLowerCase();
    if (!q) {
      res.json({ results: [] });
      return;
    }

    const db = getDb();
    const docs = db.prepare(`
      SELECT id, title, original_filename, source_version_label, archived, extracted_text
      FROM documents WHERE case_id = ?
    `).all(caseId) as Array<Record<string, unknown>>;

    const like = `%${q}%`;
    const matchedDocIds = new Set<string>();
    const results: Array<{
      documentId: string;
      title: string;
      originalFilename: string;
      sourceVersionLabel: string;
      archived: boolean;
      snippet: string;
      matchType: 'document' | 'clause';
    }> = [];

    for (const d of docs) {
      const title = String(d.title);
      const filename = String(d.original_filename);
      const extracted = String(d.extracted_text);
      const hitTitle = title.toLowerCase().includes(q) || filename.toLowerCase().includes(q);
      const idx = extracted.toLowerCase().indexOf(q);
      if (hitTitle || idx >= 0) {
        matchedDocIds.add(String(d.id));
        const start = idx >= 0 ? Math.max(0, idx - 40) : 0;
        const snippet = idx >= 0 ? extracted.slice(start, start + 140) : extracted.slice(0, 120);
        results.push({
          documentId: String(d.id),
          title,
          originalFilename: filename,
          sourceVersionLabel: String(d.source_version_label),
          archived: Number(d.archived) === 1,
          snippet,
          matchType: 'document',
        });
      }
    }

    // Also search latest revision clauses strictly inside THIS caseId
    const revMatches = db.prepare(`
      SELECT r.document_id, d.title, d.original_filename, d.source_version_label, d.archived, r.clauses_json
      FROM branches b
      JOIN revisions r ON r.id = b.head_revision_id
      JOIN documents d ON d.id = b.document_id
      WHERE b.case_id = ? AND r.clauses_json LIKE ?
    `).all(caseId, like) as Array<Record<string, unknown>>;

    for (const rm of revMatches) {
      const docId = String(rm.document_id);
      if (matchedDocIds.has(docId)) continue;
      const clauses = JSON.parse(String(rm.clauses_json)) as DocumentClause[];
      const hitClause = clauses.find((c) => c.text.toLowerCase().includes(q));
      if (hitClause) {
        matchedDocIds.add(docId);
        results.push({
          documentId: docId,
          title: String(rm.title),
          originalFilename: String(rm.original_filename),
          sourceVersionLabel: String(rm.source_version_label),
          archived: Number(rm.archived) === 1,
          snippet: `${hitClause.label}: ${hitClause.text.slice(0, 140)}`,
          matchType: 'clause',
        });
      }
    }

    res.json({ results });
  });

  // Create folder / nested folder
  app.post('/api/cases/:caseId/folders', requireAuth, (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    const access = checkCaseAccess(req.auth!.user.id, caseId, 'editor');
    if (!access.allowed) {
      res.status(403).json({ error: 'Only editors and partners in this case may create folders.' });
      return;
    }

    const name = String(req.body?.name || '').trim();
    const parentId = req.body?.parentId ? String(req.body.parentId) : null;
    if (!name || name.length > 80) {
      res.status(400).json({ error: 'Folder name is required (max 80 characters).' });
      return;
    }

    const db = getDb();
    if (parentId) {
      const parent = db.prepare('SELECT id FROM folders WHERE id = ? AND case_id = ?').get(parentId, caseId);
      if (!parent) {
        res.status(400).json({ error: 'Parent folder not found in this case.' });
        return;
      }
    }

    const id = newId('fld');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO folders (id, case_id, parent_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, caseId, parentId, name, req.auth!.user.id, now);
    logAudit(caseId, req.auth!.user, 'folder.created', 'folder', id, `Created folder "${name}".`);
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.status(201).json({ id, caseId, parentId, name, createdBy: req.auth!.user.id, createdAt: now });
  });

  // Upload DOCX / PDF / TXT (validated + AES-256-GCM encrypted at rest)
  app.post('/api/cases/:caseId/documents/upload', requireAuth, upload.single('file'), async (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    const access = checkCaseAccess(req.auth!.user.id, caseId, 'editor');
    if (!access.allowed) {
      res.status(403).json({ error: 'Only editors and partners in this case may upload files.' });
      return;
    }

    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'Please select a DOCX, PDF, or TXT file to upload.' });
      return;
    }

    const safeOriginal = path.basename(file.originalname).replace(/[^\w.\-\s()]/g, '_');
    const ext = path.extname(safeOriginal).toLowerCase();
    if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
      res.status(400).json({ error: 'Unsupported file type. Allowed: .docx, .pdf, .txt.' });
      return;
    }

    const folderId = req.body?.folderId ? String(req.body.folderId) : null;
    const title = String(req.body?.title || path.basename(safeOriginal, ext)).trim().slice(0, 120);
    const docType = (['agreement', 'supporting', 'note', 'checklist', 'amendment'].includes(String(req.body?.docType))
      ? String(req.body.docType)
      : 'supporting') as 'agreement' | 'supporting' | 'note' | 'checklist' | 'amendment';

    const db = getDb();
    if (folderId) {
      const f = db.prepare('SELECT id FROM folders WHERE id = ? AND case_id = ?').get(folderId, caseId);
      if (!f) {
        res.status(400).json({ error: 'Target folder does not belong to this case.' });
        return;
      }
    }

    try {
      const enc = encryptAndStoreFile(file.buffer);
      const docId = newId('doc');
      const now = new Date().toISOString();
      let isEditable = 0;
      let clauses: DocumentClause[] = [];
      let extractedText = '';
      let warnings: string[] = [];

      if (ext === '.docx') {
        const imported = await importDocxBuffer(file.buffer);
        clauses = imported.clauses;
        extractedText = imported.plainText;
        warnings = imported.warnings;
        isEditable = 1;
      } else if (ext === '.txt') {
        extractedText = file.buffer.toString('utf8');
        clauses = extractedText
          .split(/\r?\n\r?\n/)
          .map((p) => p.trim())
          .filter(Boolean)
          .map((p, idx) => ({
            clauseId: newId('cl'),
            label: `Clause ${idx + 1}`,
            type: 'paragraph' as const,
            runs: [{ text: p }],
            text: p,
            orderIndex: idx,
            version: 1,
          }));
        isEditable = 1;
      } else {
        // Basic safe ASCII/UTF-8 text scan fallback for uploaded PDFs without crashing
        extractedText = file.buffer
          .toString('latin1')
          .replace(/[^\x20-\x7E\n]/g, ' ')
          .replace(/\s+/g, ' ')
          .slice(0, 6000);
        isEditable = 0;
      }

      runInTransaction(() => {
        db.prepare(`
          INSERT INTO documents (
            id, case_id, folder_id, title, original_filename, mime_type, doc_type,
            source_version_label, current_version_number, encrypted_blob_key, file_sha256,
            file_size_bytes, archived, replaced_by_doc_id, is_editable, extracted_text,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'v1', 1, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)
        `).run(
          docId, caseId, folderId, title, safeOriginal, file.mimetype || 'application/octet-stream',
          docType, enc.blobKey, enc.sha256, enc.sizeBytes, isEditable, extractedText,
          req.auth!.user.id, now, now
        );

        if (isEditable) {
          const branchId = newId('br');
          const revId = newId('rev');
          const digest = computeContentDigest(clauses);
          db.prepare(`
            INSERT INTO revisions (
              id, document_id, branch_id, case_id, version_number, parent_revision_id, second_parent_revision_id,
              author_id, author_name, change_note, clauses_json, content_digest, source_file_sha256, created_at
            ) VALUES (?, ?, ?, ?, 1, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            revId, docId, branchId, caseId, req.auth!.user.id, req.auth!.user.name,
            `Uploaded ${safeOriginal}`, JSON.stringify(clauses), digest, enc.sha256, now
          );
          db.prepare(`
            INSERT INTO branches (id, document_id, case_id, name, is_main, head_revision_id, base_revision_id, created_by, created_at, updated_at)
            VALUES (?, ?, ?, 'main', 1, ?, NULL, ?, ?, ?)
          `).run(branchId, docId, caseId, revId, req.auth!.user.id, now, now);
        }

        logAudit(caseId, req.auth!.user, 'document.uploaded', 'document', docId, `Uploaded encrypted file ${safeOriginal} (${Math.round(enc.sizeBytes / 1024)} KB).`);
      });

      broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
      res.status(201).json({ id: docId, title, originalFilename: safeOriginal, warnings, sha256: enc.sha256 });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Upload failed.';
      res.status(400).json({ error: msg });
    }
  });

  // Replace agreement v1 with later draft (07_acquisition_agreement_v2.docx) while preserving old links!
  app.post('/api/cases/:caseId/documents/:docId/replace-with-v2', requireAuth, async (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    const oldDocId = String(req.params.docId);
    const access = checkCaseAccess(req.auth!.user.id, caseId, 'editor');
    if (!access.allowed) {
      res.status(403).json({ error: 'Only editors and partners may import a replacement draft.' });
      return;
    }

    const db = getDb();
    const oldDoc = db.prepare('SELECT * FROM documents WHERE id = ? AND case_id = ?').get(oldDocId, caseId) as Record<string, unknown> | undefined;
    if (!oldDoc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    if (!fs.existsSync(V2_FIXTURE_PATH)) {
      res.status(404).json({ error: 'Later draft fixture (07_acquisition_agreement_v2.docx) is missing. Run seed script.' });
      return;
    }

    const v2Buffer = fs.readFileSync(V2_FIXTURE_PATH);
    const imported = await importDocxBuffer(v2Buffer);
    const enc = encryptAndStoreFile(v2Buffer);
    const newDocId = newId('doc');
    const newBranchId = newId('br');
    const newRevId = newId('rev');
    const now = new Date().toISOString();

    runInTransaction(() => {
      // Mark old document archived, NEVER delete or overwrite its original file or revision!
      db.prepare('UPDATE documents SET archived = 1, replaced_by_doc_id = ?, updated_at = ? WHERE id = ?')
        .run(newDocId, now, oldDocId);

      // Mark prior findings & comments linked to v1 as 'older_version' (keeping their working link!)
      db.prepare(`UPDATE findings SET status = 'older_version', updated_at = ? WHERE document_id = ?`).run(now, oldDocId);
      db.prepare(`UPDATE comments SET anchor_status = 'older_version' WHERE document_id = ?`).run(oldDocId);

      // Insert v2 as a new immutable document + main branch
      db.prepare(`
        INSERT INTO documents (
          id, case_id, folder_id, title, original_filename, mime_type, doc_type,
          source_version_label, current_version_number, encrypted_blob_key, file_sha256,
          file_size_bytes, archived, replaced_by_doc_id, is_editable, extracted_text,
          created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, '07_acquisition_agreement_v2.docx', ?, 'agreement', 'v2', 1, ?, ?, ?, 0, NULL, 1, ?, ?, ?, ?)
      `).run(
        newDocId,
        caseId,
        oldDoc.folder_id ? String(oldDoc.folder_id) : null,
        'Sahyadri agreement — later draft',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        enc.blobKey,
        enc.sha256,
        enc.sizeBytes,
        imported.plainText,
        req.auth!.user.id,
        now,
        now
      );

      db.prepare(`
        INSERT INTO revisions (
          id, document_id, branch_id, case_id, version_number, parent_revision_id, second_parent_revision_id,
          author_id, author_name, change_note, clauses_json, content_digest, source_file_sha256, created_at
        ) VALUES (?, ?, ?, ?, 1, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newRevId, newDocId, newBranchId, caseId, req.auth!.user.id, req.auth!.user.name,
        'Imported later draft 07_acquisition_agreement_v2.docx (original v1 preserved unchanged).',
        JSON.stringify(imported.clauses), computeContentDigest(imported.clauses), enc.sha256, now
      );

      db.prepare(`
        INSERT INTO branches (id, document_id, case_id, name, is_main, head_revision_id, base_revision_id, created_by, created_at, updated_at)
        VALUES (?, ?, ?, 'main', 1, ?, NULL, ?, ?, ?)
      `).run(newBranchId, newDocId, caseId, newRevId, req.auth!.user.id, now, now);

      // Extract new v2 findings (Effective Date 1 July 2027, Liability Cap INR 4,000,000, Notice Period 30 days)
      const details = extractLegalReviewDetails(imported.clauses);
      const insFinding = db.prepare(`
        INSERT INTO findings (
          id, case_id, field_key, field_label, document_id, document_title, source_filename,
          source_version_label, revision_id, clause_id, clause_label, extracted_value,
          excerpt, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const d of details) {
        insFinding.run(
          newId('fnd'), caseId, d.fieldKey, d.fieldLabel, newDocId,
          'Sahyadri agreement — later draft', '07_acquisition_agreement_v2.docx', 'v2',
          newRevId, d.clauseId, d.clauseLabel, d.extractedValue, d.excerpt,
          d.isUnknown ? 'unknown' : 'ok', now, now
        );
      }

      recomputeFindingStatusesForCase(caseId);
      logAudit(caseId, req.auth!.user, 'document.replaced_v2', 'document', newDocId,
        `Imported 07_acquisition_agreement_v2.docx. Original v1 archived unchanged; prior citations marked Older version.`);
    });

    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.status(201).json({ oldDocId, newDocId, newBranchId, warnings: imported.warnings });
  });

  // Rename / move document inside its case
  app.patch('/api/documents/:docId', requireAuth, (req: AuthedRequest, res) => {
    const docId = String(req.params.docId);
    const caseId = getDocumentCaseId(docId);
    if (!caseId || !checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Access denied or resource not found.' });
      return;
    }

    const db = getDb();
    const title = req.body?.title !== undefined ? String(req.body.title).trim() : undefined;
    const folderId = req.body?.folderId !== undefined ? (req.body.folderId ? String(req.body.folderId) : null) : undefined;
    if (folderId) {
      const f = db.prepare('SELECT id FROM folders WHERE id = ? AND case_id = ?').get(folderId, caseId);
      if (!f) {
        res.status(400).json({ error: 'Target folder does not belong to this case.' });
        return;
      }
    }

    const now = new Date().toISOString();
    if (title) {
      db.prepare('UPDATE documents SET title = ?, updated_at = ? WHERE id = ?').run(title.slice(0, 120), now, docId);
    }
    if (folderId !== undefined) {
      db.prepare('UPDATE documents SET folder_id = ?, updated_at = ? WHERE id = ?').run(folderId, now, docId);
    }
    logAudit(caseId, req.auth!.user, 'document.updated', 'document', docId, 'Renamed or moved document within case.');
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.json({ ok: true });
  });

  // Authorized preview (decrypts encrypted blob server-side; enforces firm + case check)
  app.get('/api/documents/:docId/preview', requireAuth, (req: AuthedRequest, res) => {
    const docId = String(req.params.docId);
    const caseId = getDocumentCaseId(docId);
    if (!caseId || !checkCaseAccess(req.auth!.user.id, caseId).allowed) {
      res.status(403).json({ error: 'Access denied or resource not found.' });
      return;
    }

    const db = getDb();
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId) as Record<string, unknown>;
    if (String(doc.mime_type) === 'application/pdf' && req.query.raw === '1') {
      try {
        const bytes = decryptStoredFile(String(doc.encrypted_blob_key));
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${path.basename(String(doc.original_filename))}"`);
        res.setHeader('Cache-Control', 'no-store');
        res.send(bytes);
        return;
      } catch {
        res.status(500).json({ error: 'Unable to decrypt source file.' });
        return;
      }
    }

    res.json({
      id: String(doc.id),
      title: String(doc.title),
      originalFilename: String(doc.original_filename),
      mimeType: String(doc.mime_type),
      sourceVersionLabel: String(doc.source_version_label),
      archived: Number(doc.archived) === 1,
      fileSha256: String(doc.file_sha256),
      extractedText: String(doc.extracted_text),
    });
  });

  // Authorized raw download of encrypted original
  app.get('/api/documents/:docId/download', requireAuth, (req: AuthedRequest, res) => {
    const docId = String(req.params.docId);
    const caseId = getDocumentCaseId(docId);
    if (!caseId || !checkCaseAccess(req.auth!.user.id, caseId).allowed) {
      res.status(403).json({ error: 'Access denied or resource not found.' });
      return;
    }

    const db = getDb();
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId) as Record<string, unknown>;
    try {
      const bytes = decryptStoredFile(String(doc.encrypted_blob_key));
      logAudit(caseId, req.auth!.user, 'document.downloaded', 'document', docId, `Downloaded original file ${String(doc.original_filename)}.`);
      res.setHeader('Content-Type', String(doc.mime_type));
      res.setHeader('Content-Disposition', `attachment; filename="${path.basename(String(doc.original_filename))}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(bytes);
    } catch {
      res.status(500).json({ error: 'Unable to decrypt stored file.' });
    }
  });

  // Export active branch or specific revision as a real .docx preserving formatting & Hindi!
  app.get('/api/documents/:docId/export-docx', requireAuth, async (req: AuthedRequest, res) => {
    const docId = String(req.params.docId);
    const caseId = getDocumentCaseId(docId);
    if (!caseId || !checkCaseAccess(req.auth!.user.id, caseId).allowed) {
      res.status(403).json({ error: 'Access denied or resource not found.' });
      return;
    }

    const db = getDb();
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId) as Record<string, unknown>;
    const revId = req.query.revisionId ? String(req.query.revisionId) : null;
    const branchId = req.query.branchId ? String(req.query.branchId) : null;

    let revRow: Record<string, unknown> | undefined;
    if (revId) {
      revRow = db.prepare('SELECT * FROM revisions WHERE id = ? AND document_id = ?').get(revId, docId) as Record<string, unknown> | undefined;
    } else if (branchId) {
      revRow = db.prepare(`
        SELECT r.* FROM branches b JOIN revisions r ON r.id = b.head_revision_id
        WHERE b.id = ? AND b.document_id = ?
      `).get(branchId, docId) as Record<string, unknown> | undefined;
    } else {
      revRow = db.prepare(`
        SELECT r.* FROM branches b JOIN revisions r ON r.id = b.head_revision_id
        WHERE b.document_id = ? ORDER BY b.is_main DESC LIMIT 1
      `).get(docId) as Record<string, unknown> | undefined;
    }

    if (!revRow) {
      res.status(404).json({ error: 'No editable revision found for export.' });
      return;
    }

    const clauses = JSON.parse(String(revRow.clauses_json)) as DocumentClause[];
    const { buffer } = await generateDocxBuffer(String(doc.title), clauses);
    const baseName = path.basename(String(doc.original_filename), path.extname(String(doc.original_filename)));
    const exportName = `${baseName}_v${Number(revRow.version_number)}.docx`;
    logAudit(caseId, req.auth!.user, 'document.exported_docx', 'document', docId, `Exported ${exportName}.`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${exportName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  });

  // Partner: create single-use, expiring invitation link
  app.post('/api/cases/:caseId/invitations', requireAuth, (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    const access = checkCaseAccess(req.auth!.user.id, caseId, 'partner');
    if (!access.allowed) {
      res.status(403).json({ error: 'Only partners in this case may create invitations.' });
      return;
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const role = String(req.body?.role || 'reviewer') as CaseRole;
    const ttlMinutes = Math.max(5, Math.min(7 * 24 * 60, Number(req.body?.ttlMinutes || 60)));
    if (!email || !['partner', 'editor', 'reviewer'].includes(role)) {
      res.status(400).json({ error: 'Valid email and role (partner, editor, reviewer) required.' });
      return;
    }

    const rawToken = generateOpaqueToken();
    const id = newId('inv');
    const now = new Date();
    const expires = new Date(now.getTime() + ttlMinutes * 60 * 1000);
    const db = getDb();
    db.prepare(`
      INSERT INTO invitations (id, case_id, email, role, token_hash, created_by, created_by_name, expires_at, used_at, used_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
    `).run(id, caseId, email, role, sha256Hex(rawToken), req.auth!.user.id, req.auth!.user.name, expires.toISOString(), now.toISOString());

    logAudit(caseId, req.auth!.user, 'invitation.created', 'invitation', id, `Created single-use ${role} invitation for ${email} (expires in ${ttlMinutes}m).`);
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.status(201).json({
      id,
      email,
      role,
      expiresAt: expires.toISOString(),
      inviteToken: rawToken, // returned ONCE so Maya can copy/test immediately
    });
  });

  // Partner: change member role
  app.patch('/api/cases/:caseId/members/:userId', requireAuth, (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    const targetUserId = String(req.params.userId);
    const access = checkCaseAccess(req.auth!.user.id, caseId, 'partner');
    if (!access.allowed) {
      res.status(403).json({ error: 'Only partners in this case may change member roles.' });
      return;
    }

    const newRole = String(req.body?.role || '') as CaseRole;
    if (!['partner', 'editor', 'reviewer'].includes(newRole)) {
      res.status(400).json({ error: 'Invalid role.' });
      return;
    }

    const db = getDb();
    db.prepare('UPDATE case_memberships SET role = ? WHERE case_id = ? AND user_id = ? AND revoked_at IS NULL')
      .run(newRole, caseId, targetUserId);
    const target = getUserById(targetUserId);
    logAudit(caseId, req.auth!.user, 'member.role_changed', 'member', targetUserId, `Changed ${target?.name ?? targetUserId} role to ${newRole}.`);

    // Notify live sockets immediately so UI updates capabilities without reload!
    broadcastCaseEvent(caseId, { type: 'member:role_changed', caseId, userId: targetUserId, role: newRole });
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.json({ ok: true, role: newRole });
  });

  // Partner: remove member access (immediately severs live WebSockets & blocks reconnects/offline edits!)
  app.delete('/api/cases/:caseId/members/:userId', requireAuth, (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    const targetUserId = String(req.params.userId);
    const access = checkCaseAccess(req.auth!.user.id, caseId, 'partner');
    if (!access.allowed) {
      res.status(403).json({ error: 'Only partners in this case may remove members.' });
      return;
    }
    if (targetUserId === req.auth!.user.id) {
      res.status(400).json({ error: 'You cannot remove your own partner access.' });
      return;
    }

    const db = getDb();
    const now = new Date().toISOString();
    db.prepare('UPDATE case_memberships SET revoked_at = ? WHERE case_id = ? AND user_id = ?')
      .run(now, caseId, targetUserId);

    const target = getUserById(targetUserId);
    const closedSockets = revokeUserLiveConnections(
      targetUserId,
      caseId,
      `Your access to this case was removed by ${req.auth!.user.name}. Any unsent local edits were NOT saved.`
    );

    logAudit(caseId, req.auth!.user, 'member.removed', 'member', targetUserId,
      `Removed ${target?.name ?? targetUserId} from case. Closed ${closedSockets} active live session(s). Note: already-downloaded files cannot be erased.`);
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.json({ ok: true, closedSockets, revokedAt: now });
  });

  // Partner helper: restore removed member (useful when repeating tests)
  app.post('/api/cases/:caseId/members/:userId/restore', requireAuth, (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    const targetUserId = String(req.params.userId);
    const access = checkCaseAccess(req.auth!.user.id, caseId, 'partner');
    if (!access.allowed) {
      res.status(403).json({ error: 'Only partners may restore access.' });
      return;
    }

    const db = getDb();
    const role = ['partner', 'editor', 'reviewer'].includes(String(req.body?.role)) ? String(req.body.role) : null;
    if (role) {
      db.prepare('UPDATE case_memberships SET revoked_at = NULL, role = ?, granted_by = ?, granted_at = ? WHERE case_id = ? AND user_id = ?')
        .run(role, req.auth!.user.id, new Date().toISOString(), caseId, targetUserId);
    } else {
      db.prepare('UPDATE case_memberships SET revoked_at = NULL, granted_by = ?, granted_at = ? WHERE case_id = ? AND user_id = ?')
        .run(req.auth!.user.id, new Date().toISOString(), caseId, targetUserId);
    }

    const target = getUserById(targetUserId);
    logAudit(caseId, req.auth!.user, 'member.restored', 'member', targetUserId, `Restored case access for ${target?.name ?? targetUserId}.`);
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.json({ ok: true });
  });

  // Full document editor workspace payload
  app.get('/api/documents/:docId/workspace', requireAuth, (req: AuthedRequest, res) => {
    const docId = String(req.params.docId);
    const caseId = getDocumentCaseId(docId);
    if (!caseId || !checkCaseAccess(req.auth!.user.id, caseId).allowed) {
      res.status(403).json({ error: 'Access denied or resource not found.' });
      return;
    }

    const access = checkCaseAccess(req.auth!.user.id, caseId);
    const db = getDb();
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId) as Record<string, unknown>;
    const branches = (db.prepare('SELECT * FROM branches WHERE document_id = ? ORDER BY is_main DESC, created_at ASC').all(docId) as Array<Record<string, unknown>>)
      .map(mapBranchRow);
    const revisions = (db.prepare('SELECT * FROM revisions WHERE document_id = ? ORDER BY created_at DESC, version_number DESC').all(docId) as Array<Record<string, unknown>>)
      .map(mapRevisionRow);
    const comments = (db.prepare('SELECT * FROM comments WHERE document_id = ? ORDER BY created_at ASC').all(docId) as Array<Record<string, unknown>>)
      .map(mapCommentRow);
    const findings = (db.prepare('SELECT * FROM findings WHERE case_id = ? ORDER BY field_key ASC, created_at ASC').all(caseId) as Array<Record<string, unknown>>)
      .map(mapFindingRow);
    const reviewRequests = (db.prepare('SELECT * FROM review_requests WHERE document_id = ? ORDER BY updated_at DESC').all(docId) as Array<Record<string, unknown>>)
      .map(mapReviewRequestRow);
    const aiRequests = (db.prepare('SELECT * FROM ai_requests WHERE document_id = ? ORDER BY created_at DESC').all(docId) as Array<Record<string, unknown>>)
      .map(mapAiRequestRow);
    const contexts = (db.prepare('SELECT * FROM case_contexts WHERE case_id = ? AND deleted = 0 ORDER BY updated_at DESC').all(caseId) as Array<Record<string, unknown>>)
      .map((c) => ({
        id: String(c.id),
        caseId: String(c.case_id),
        title: String(c.title),
        instruction: String(c.instruction),
        sourceRef: String(c.source_ref),
        allowedForAi: Number(c.allowed_for_ai) === 1,
        authorId: String(c.author_id),
        authorName: String(c.author_name),
        updatedAt: String(c.updated_at),
        deleted: Number(c.deleted) === 1,
      }));

    res.json({
      role: access.role,
      document: {
        id: String(doc.id),
        sourceId: doc.source_id ? String(doc.source_id) : '',
        caseId: String(doc.case_id),
        folderId: doc.folder_id ? String(doc.folder_id) : null,
        title: String(doc.title),
        originalFilename: String(doc.original_filename),
        mimeType: String(doc.mime_type),
        docType: String(doc.doc_type),
        sourceVersionLabel: String(doc.source_version_label),
        currentVersionNumber: Number(doc.current_version_number),
        fileSha256: String(doc.file_sha256),
        fileSizeBytes: Number(doc.file_size_bytes),
        archived: Number(doc.archived) === 1,
        replacedByDocId: doc.replaced_by_doc_id ? String(doc.replaced_by_doc_id) : null,
        isEditable: Number(doc.is_editable) === 1,
        extractedText: String(doc.extracted_text),
        createdAt: String(doc.created_at),
        updatedAt: String(doc.updated_at),
      },
      branches,
      revisions,
      comments,
      findings,
      reviewRequests,
      aiRequests,
      contexts,
    });
  });

  // Save a new immutable revision on a branch with idempotency, RBAC, and clause-level 3-way conflict check!
  app.post('/api/branches/:branchId/save', requireAuth, (req: AuthedRequest, res) => {
    const branchId = String(req.params.branchId);
    const branchRow = getBranchRow(branchId);
    if (!branchRow) {
      res.status(404).json({ error: 'Branch not found or access denied.' });
      return;
    }

    const caseId = String(branchRow.case_id);
    const docId = String(branchRow.document_id);
    const access = checkCaseAccess(req.auth!.user.id, caseId, 'editor');
    if (!access.allowed) {
      res.status(403).json({
        error: 'Access denied: you no longer have edit permission on this case. Your unsent text was NOT saved.',
        revoked: true,
      });
      return;
    }

    const clientMutationId = String(req.body?.clientMutationId || '').trim();
    const baseRevisionId = String(req.body?.baseRevisionId || '').trim();
    const changeNote = String(req.body?.changeNote || 'Saved draft edits').trim().slice(0, 200);
    const incomingClauses = Array.isArray(req.body?.clauses) ? (req.body.clauses as DocumentClause[]) : null;
    const simulateDropReply = Boolean(req.body?.simulateDropReply);
    const clientSentAt = Number(req.body?.clientSentAt || Date.now());

    if (!incomingClauses || incomingClauses.length === 0) {
      res.status(400).json({ error: 'Document clauses are required.' });
      return;
    }

    const db = getDb();

    // Idempotency check: retrying a mutation after a lost "Saved" reply returns the EXACT saved revision!
    if (clientMutationId) {
      const existing = db.prepare('SELECT response_status, response_json FROM idempotency_keys WHERE idempotency_key = ? AND user_id = ?')
        .get(`save:${clientMutationId}`, req.auth!.user.id) as { response_status: number; response_json: string } | undefined;
      if (existing) {
        const parsed = JSON.parse(existing.response_json);
        res.status(existing.response_status).json({ ...parsed, idempotentReplay: true });
        return;
      }
    }

    try {
      const txResult = runInTransaction(() => {
        const currentBranch = getBranchRow(branchId)!;
        const headRevId = String(currentBranch.head_revision_id);
        const headRevRow = db.prepare('SELECT * FROM revisions WHERE id = ?').get(headRevId) as Record<string, unknown>;
        const headRev = mapRevisionRow(headRevRow);

        let finalClauses: DocumentClause[] = incomingClauses.map((c, idx) => ({
          clauseId: String(c.clauseId || newId('cl')),
          label: String(c.label || `Clause ${idx + 1}`).slice(0, 80),
          type: (['heading1', 'heading2', 'heading3', 'paragraph', 'bullet', 'numbered'].includes(c.type) ? c.type : 'paragraph'),
          runs: Array.isArray(c.runs) && c.runs.length > 0 ? c.runs.map((r) => ({ text: String(r.text || ''), ...(r.bold ? { bold: true } : {}), ...(r.italic ? { italic: true } : {}) })) : [{ text: String(c.text || '') }],
          text: String(c.text ?? (Array.isArray(c.runs) ? c.runs.map((r) => r.text).join('') : '')),
          orderIndex: idx,
          version: Number(c.version || 1),
          updatedBy: req.auth!.user.name,
          updatedAt: new Date().toISOString(),
        }));

        let autoMerged = false;

        // Optimistic concurrency / offline conflict check!
        if (baseRevisionId && baseRevisionId !== headRevId) {
          const baseRevRow = db.prepare('SELECT * FROM revisions WHERE id = ? AND document_id = ?').get(baseRevisionId, docId) as Record<string, unknown> | undefined;
          if (baseRevRow) {
            const baseRev = mapRevisionRow(baseRevRow);
            const syntheticSource: RevisionRecord = {
              ...headRev,
              id: 'incoming_unsaved',
              parentRevisionId: baseRev.id,
              clauses: finalClauses,
            };
            const map = getRevisionsMapForDoc(docId);
            map.set(syntheticSource.id, syntheticSource);

            const mergeCheck = performThreeWayMerge({
              reviewRequestId: 'live_sync',
              sourceBranchId: branchId,
              sourceBranchName: String(currentBranch.name),
              targetBranchId: branchId,
              targetBranchName: String(currentBranch.name),
              sourceRevision: syntheticSource,
              targetRevision: headRev,
              revisionsById: map,
              openCommentCountsByClause: getOpenCommentCounts(docId),
            });

            if (!mergeCheck.canMergeCleanly || mergeCheck.error) {
              return {
                conflict: true as const,
                serverRevision: headRev,
                baseRevision: baseRev,
                conflicts: mergeCheck.conflicts,
                incomingClauses: finalClauses,
                error: mergeCheck.error,
              };
            }

            finalClauses = mergeCheck.mergedClauses;
            autoMerged = true;
          } else {
            return {
              conflict: true as const,
              serverRevision: headRev,
              baseRevision: null,
              conflicts: [],
              incomingClauses: finalClauses,
              error: 'Base revision no longer found; please review latest server draft.',
            };
          }
        }

        // Skip creating duplicate revision if exact digest unchanged
        const digest = computeContentDigest(finalClauses);
        if (digest === headRev.contentDigest && !simulateDropReply) {
          return {
            conflict: false as const,
            revision: headRev,
            unchanged: true,
            autoMerged: false,
          };
        }

        const nextVerRow = db.prepare('SELECT MAX(version_number) as max_v FROM revisions WHERE document_id = ?').get(docId) as { max_v: number | null };
        const nextVersion = (nextVerRow.max_v ?? 0) + 1;
        const revId = newId('rev');
        const now = new Date().toISOString();

        db.prepare(`
          INSERT INTO revisions (
            id, document_id, branch_id, case_id, version_number, parent_revision_id, second_parent_revision_id,
            author_id, author_name, change_note, clauses_json, content_digest, source_file_sha256, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?)
        `).run(
          revId, docId, branchId, caseId, nextVersion, headRevId,
          req.auth!.user.id, req.auth!.user.name,
          autoMerged ? `${changeNote} (auto-merged disjoint concurrent edits)` : changeNote,
          JSON.stringify(finalClauses), digest, now
        );

        db.prepare('UPDATE branches SET head_revision_id = ?, updated_at = ? WHERE id = ?')
          .run(revId, now, branchId);
        db.prepare('UPDATE documents SET current_version_number = ?, updated_at = ?, extracted_text = ? WHERE id = ?')
          .run(nextVersion, now, finalClauses.map((c) => c.text).join('\n\n'), docId);

        // Re-anchor comments on this branch without attaching to unrelated text
        const branchComments = db.prepare(`SELECT id, clause_id, quoted_text, anchor_status FROM comments WHERE document_id = ? AND branch_id = ?`).all(docId, branchId) as Array<Record<string, unknown>>;
        for (const c of branchComments) {
          if (String(c.anchor_status) === 'older_version') continue;
          const nextAnchor = computeAnchorStatusAfterEdit(String(c.clause_id), String(c.quoted_text), headRev.clauses, finalClauses);
          db.prepare('UPDATE comments SET anchor_status = ? WHERE id = ?').run(nextAnchor, String(c.id));
        }

        // Invalidate any merge approvals tied to old head of this branch!
        invalidateReviewApprovalsForBranch(docId, branchId, 'Branch head changed after approval.');

        const savedRevision: RevisionRecord = {
          id: revId,
          documentId: docId,
          branchId,
          caseId,
          versionNumber: nextVersion,
          parentRevisionId: headRevId,
          secondParentRevisionId: null,
          authorId: req.auth!.user.id,
          authorName: req.auth!.user.name,
          changeNote: autoMerged ? `${changeNote} (auto-merged disjoint concurrent edits)` : changeNote,
          clauses: finalClauses,
          contentDigest: digest,
          sourceFileSha256: null,
          createdAt: now,
        };

        const payload = { revision: savedRevision, autoMerged, unchanged: false };

        if (clientMutationId) {
          db.prepare(`
            INSERT OR IGNORE INTO idempotency_keys (idempotency_key, user_id, route, response_status, response_json, created_at)
            VALUES (?, ?, 'save', 200, ?, ?)
          `).run(`save:${clientMutationId}`, req.auth!.user.id, JSON.stringify(payload), now);
        }

        logAudit(caseId, req.auth!.user, 'revision.saved', 'revision', revId,
          `Saved revision v${nextVersion} on branch "${String(currentBranch.name)}"${autoMerged ? ' (auto-merged)' : ''}.`);

        return { conflict: false as const, ...payload };
      });

      if (txResult.conflict) {
        res.status(409).json({
          conflict: true,
          error: txResult.error || 'Concurrent edit conflict detected on the same clause(s). Both drafts have been preserved for review.',
          serverRevision: txResult.serverRevision,
          conflicts: txResult.conflicts,
          incomingClauses: txResult.incomingClauses,
        });
        return;
      }

      broadcastCaseEvent(
        caseId,
        {
          type: 'revision:saved',
          caseId,
          documentId: docId,
          branchId,
          revision: txResult.revision,
          autoMerged: txResult.autoMerged,
          clientSentAt,
          serverBroadcastAt: Date.now(),
        },
        { documentId: docId, branchId }
      );

      // Broadcast case-level update for review state invalidation
      broadcastCaseEvent(caseId, { type: 'review:updated', caseId, documentId: docId });

      // Optional test hook: commit succeeds in DB, then intentionally drop reply to test retry idempotency!
      if (simulateDropReply) {
        res.status(502).json({
          error: 'Simulated lost "Saved" reply after commit. Retry with the same clientMutationId to verify idempotency.',
          droppedAfterCommit: true,
        });
        return;
      }

      res.json(txResult);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Save failed.';
      res.status(500).json({ error: msg });
    }
  });

  // Create branch from any immutable saved revision
  app.post('/api/documents/:docId/branches', requireAuth, (req: AuthedRequest, res) => {
    const docId = String(req.params.docId);
    const caseId = getDocumentCaseId(docId);
    if (!caseId || !checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Only editors and partners may create branches.' });
      return;
    }

    const name = String(req.body?.name || '').trim().replace(/\s+/g, '-').slice(0, 60);
    const fromRevisionId = String(req.body?.fromRevisionId || '').trim();
    if (!name || !fromRevisionId) {
      res.status(400).json({ error: 'Branch name and source revision are required.' });
      return;
    }

    const db = getDb();
    const revRow = db.prepare('SELECT * FROM revisions WHERE id = ? AND document_id = ?').get(fromRevisionId, docId) as Record<string, unknown> | undefined;
    if (!revRow) {
      res.status(404).json({ error: 'Source revision not found.' });
      return;
    }

    const existing = db.prepare('SELECT id FROM branches WHERE document_id = ? AND lower(name) = lower(?)').get(docId, name);
    if (existing) {
      res.status(409).json({ error: `Branch "${name}" already exists on this document.` });
      return;
    }

    const branchId = newId('br');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO branches (id, document_id, case_id, name, is_main, head_revision_id, base_revision_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
    `).run(branchId, docId, caseId, name, fromRevisionId, fromRevisionId, req.auth!.user.id, now, now);

    logAudit(caseId, req.auth!.user, 'branch.created', 'branch', branchId,
      `Created branch "${name}" from immutable revision v${Number(revRow.version_number)}.`);
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId, documentId: docId });

    res.status(201).json({
      id: branchId,
      documentId: docId,
      caseId,
      name,
      isMain: false,
      headRevisionId: fromRevisionId,
      baseRevisionId: fromRevisionId,
      createdBy: req.auth!.user.id,
      createdAt: now,
      updatedAt: now,
    });
  });

  // Restore an older revision as a NEW immutable revision (never alters history!)
  app.post('/api/branches/:branchId/restore', requireAuth, (req: AuthedRequest, res) => {
    const branchId = String(req.params.branchId);
    const branchRow = getBranchRow(branchId);
    if (!branchRow) {
      res.status(404).json({ error: 'Branch not found.' });
      return;
    }
    const caseId = String(branchRow.case_id);
    const docId = String(branchRow.document_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Only editors and partners may restore revisions.' });
      return;
    }

    const revisionId = String(req.body?.revisionId || '').trim();
    const db = getDb();
    const targetRev = db.prepare('SELECT * FROM revisions WHERE id = ? AND document_id = ?').get(revisionId, docId) as Record<string, unknown> | undefined;
    if (!targetRev) {
      res.status(404).json({ error: 'Target revision not found.' });
      return;
    }

    const saved = runInTransaction(() => {
      const currentBranch = getBranchRow(branchId)!;
      const nextVerRow = db.prepare('SELECT MAX(version_number) as max_v FROM revisions WHERE document_id = ?').get(docId) as { max_v: number | null };
      const nextVersion = (nextVerRow.max_v ?? 0) + 1;
      const revId = newId('rev');
      const now = new Date().toISOString();
      const clauses = JSON.parse(String(targetRev.clauses_json)) as DocumentClause[];

      db.prepare(`
        INSERT INTO revisions (
          id, document_id, branch_id, case_id, version_number, parent_revision_id, second_parent_revision_id,
          author_id, author_name, change_note, clauses_json, content_digest, source_file_sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?)
      `).run(
        revId, docId, branchId, caseId, nextVersion, String(currentBranch.head_revision_id),
        req.auth!.user.id, req.auth!.user.name,
        `Restored text from v${Number(targetRev.version_number)} as new revision v${nextVersion} (prior versions unchanged).`,
        JSON.stringify(clauses), computeContentDigest(clauses), now
      );
      db.prepare('UPDATE branches SET head_revision_id = ?, updated_at = ? WHERE id = ?').run(revId, now, branchId);
      db.prepare('UPDATE documents SET current_version_number = ?, updated_at = ? WHERE id = ?').run(nextVersion, now, docId);
      invalidateReviewApprovalsForBranch(docId, branchId, 'Branch head restored to earlier content.');
      logAudit(caseId, req.auth!.user, 'revision.restored', 'revision', revId,
        `Restored v${Number(targetRev.version_number)} as new immutable revision v${nextVersion}.`);

      return mapRevisionRow(db.prepare('SELECT * FROM revisions WHERE id = ?').get(revId) as Record<string, unknown>);
    });

    broadcastCaseEvent(caseId, { type: 'revision:saved', caseId, documentId: docId, branchId, revision: saved }, { documentId: docId, branchId });
    res.json({ revision: saved });
  });

  // Comments (Partner, Editor, OR Invited Reviewer Kabir Das!)
  app.post('/api/documents/:docId/comments', requireAuth, (req: AuthedRequest, res) => {
    const docId = String(req.params.docId);
    const caseId = getDocumentCaseId(docId);
    const access = caseId ? checkCaseAccess(req.auth!.user.id, caseId, 'reviewer') : { allowed: false, role: null, firmId: null };
    if (!caseId || !access.allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const branchId = String(req.body?.branchId || '');
    const revisionId = String(req.body?.revisionId || '');
    const clauseId = String(req.body?.clauseId || '');
    const quotedText = String(req.body?.quotedText || '').slice(0, 300);
    const body = String(req.body?.body || '').trim().slice(0, 1200);
    if (!branchId || !revisionId || !clauseId || !body) {
      res.status(400).json({ error: 'Branch, revision, clause, and comment text are required.' });
      return;
    }

    const db = getDb();
    const doc = db.prepare('SELECT source_version_label FROM documents WHERE id = ?').get(docId) as { source_version_label: string };
    const rev = db.prepare('SELECT version_number FROM revisions WHERE id = ?').get(revisionId) as { version_number: number } | undefined;
    const id = newId('cmt');
    const now = new Date().toISOString();
    const verLabel = rev ? `${String(doc.source_version_label)} (r${rev.version_number})` : String(doc.source_version_label);

    db.prepare(`
      INSERT INTO comments (
        id, case_id, document_id, branch_id, revision_id, clause_id, quoted_text,
        source_version_label, anchor_status, body, status, author_id, author_name,
        author_role, created_at, resolved_by, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'anchored', ?, 'open', ?, ?, ?, ?, NULL, NULL)
    `).run(id, caseId, docId, branchId, revisionId, clauseId, quotedText, verLabel, body, req.auth!.user.id, req.auth!.user.name, access.role!, now);

    logAudit(caseId, req.auth!.user, 'comment.created', 'comment', id, `Added comment anchored to ${clauseId} (${verLabel}).`);
    const created = mapCommentRow(db.prepare('SELECT * FROM comments WHERE id = ?').get(id) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'comment:updated', caseId, documentId: docId, comment: created });
    res.status(201).json({ comment: created });
  });

  app.patch('/api/comments/:commentId', requireAuth, (req: AuthedRequest, res) => {
    const commentId = String(req.params.commentId);
    const db = getDb();
    const row = db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Comment not found.' });
      return;
    }
    const caseId = String(row.case_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'reviewer').allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const nextStatus = req.body?.status === 'resolved' ? 'resolved' : 'open';
    const now = new Date().toISOString();
    if (nextStatus === 'resolved') {
      db.prepare('UPDATE comments SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ?').run('resolved', req.auth!.user.name, now, commentId);
    } else {
      db.prepare('UPDATE comments SET status = ?, resolved_by = NULL, resolved_at = NULL WHERE id = ?').run('open', commentId);
    }

    logAudit(caseId, req.auth!.user, `comment.${nextStatus}`, 'comment', commentId, `Marked comment ${nextStatus}.`);
    const updated = mapCommentRow(db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'comment:updated', caseId, documentId: updated.documentId, comment: updated });
    res.json({ comment: updated });
  });

  // Lawyer correction on Review Table finding (keeps original document value + source intact!)
  app.patch('/api/findings/:findingId/correction', requireAuth, (req: AuthedRequest, res) => {
    const findingId = String(req.params.findingId);
    const db = getDb();
    const row = db.prepare('SELECT * FROM findings WHERE id = ?').get(findingId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Finding not found.' });
      return;
    }
    const caseId = String(row.case_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Only editors and partners may record finding corrections.' });
      return;
    }

    const value = String(req.body?.correction || '').trim().slice(0, 120);
    const note = String(req.body?.note || '').trim().slice(0, 300);
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE findings
      SET lawyer_correction = ?, lawyer_correction_by = ?, lawyer_correction_note = ?, lawyer_correction_at = ?, updated_at = ?
      WHERE id = ?
    `).run(value || null, value ? req.auth!.user.name : null, note || null, value ? now : null, now, findingId);

    logAudit(caseId, req.auth!.user, 'finding.corrected', 'finding', findingId,
      `Recorded lawyer correction on ${String(row.field_label)} (original source value retained; not partner approval).`);
    const updated = mapFindingRow(db.prepare('SELECT * FROM findings WHERE id = ?').get(findingId) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.json({ finding: updated });
  });

  // Git-style Review Requests, Merge Preview, Conflict Resolution, Digest-Bound Partner Approval & Atomic Merge
  app.post('/api/documents/:docId/review-requests', requireAuth, (req: AuthedRequest, res) => {
    const docId = String(req.params.docId);
    const caseId = getDocumentCaseId(docId);
    if (!caseId || !checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Only editors and partners may open review requests.' });
      return;
    }

    const sourceBranchId = String(req.body?.sourceBranchId || '');
    const targetBranchId = String(req.body?.targetBranchId || '');
    const title = String(req.body?.title || 'Merge branch changes').trim().slice(0, 120);
    const description = String(req.body?.description || '').trim().slice(0, 600);
    const initialState = req.body?.submitImmediately ? 'in_review' : 'draft';

    if (!sourceBranchId || !targetBranchId || sourceBranchId === targetBranchId) {
      res.status(400).json({ error: 'Please select two distinct branches to compare and merge.' });
      return;
    }

    const db = getDb();
    const src = db.prepare('SELECT * FROM branches WHERE id = ? AND document_id = ?').get(sourceBranchId, docId) as Record<string, unknown> | undefined;
    const tgt = db.prepare('SELECT * FROM branches WHERE id = ? AND document_id = ?').get(targetBranchId, docId) as Record<string, unknown> | undefined;
    if (!src || !tgt) {
      res.status(404).json({ error: 'Branches not found on this document.' });
      return;
    }

    const id = newId('rr');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO review_requests (
        id, case_id, document_id, source_branch_id, source_branch_name, target_branch_id, target_branch_name,
        title, description, state, created_by, created_by_name, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, caseId, docId, sourceBranchId, String(src.name), targetBranchId, String(tgt.name), title, description, initialState, req.auth!.user.id, req.auth!.user.name, now, now);

    logAudit(caseId, req.auth!.user, 'review.created', 'review_request', id, `Opened review request "${title}" (${String(src.name)} → ${String(tgt.name)}).`);
    const created = mapReviewRequestRow(db.prepare('SELECT * FROM review_requests WHERE id = ?').get(id) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'review:updated', caseId, documentId: docId });
    res.status(201).json({ reviewRequest: created });
  });

  app.post('/api/review-requests/:id/preview', requireAuth, (req: AuthedRequest, res) => {
    const rrId = String(req.params.id);
    const db = getDb();
    const rrRow = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown> | undefined;
    if (!rrRow) {
      res.status(404).json({ error: 'Review request not found.' });
      return;
    }
    const caseId = String(rrRow.case_id);
    const docId = String(rrRow.document_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId).allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const srcBranch = getBranchRow(String(rrRow.source_branch_id));
    const tgtBranch = getBranchRow(String(rrRow.target_branch_id));
    if (!srcBranch || !tgtBranch) {
      res.status(404).json({ error: 'One of the branches no longer exists.' });
      return;
    }

    const revMap = getRevisionsMapForDoc(docId);
    const srcRev = revMap.get(String(srcBranch.head_revision_id));
    const tgtRev = revMap.get(String(tgtBranch.head_revision_id));
    if (!srcRev || !tgtRev) {
      res.status(500).json({ error: 'Branch head revision missing.' });
      return;
    }

    const storedConflicts = JSON.parse(String(rrRow.conflicts_json || '[]')) as MergeConflictItem[];
    const resolutionMap = new Map<string, { resolution: 'keep_source' | 'keep_target' | 'custom'; customText?: string; reason?: string }>();
    // Only reuse resolutions if snapshots match the current revisions
    if (String(rrRow.source_revision_id_snapshot) === srcRev.id && String(rrRow.target_revision_id_snapshot) === tgtRev.id) {
      for (const c of storedConflicts) {
        if (c.resolution) {
          resolutionMap.set(c.clauseId, { resolution: c.resolution, customText: c.customText, reason: c.reason });
        }
      }
    }

    const preview = performThreeWayMerge({
      reviewRequestId: rrId,
      sourceBranchId: String(srcBranch.id),
      sourceBranchName: String(srcBranch.name),
      targetBranchId: String(tgtBranch.id),
      targetBranchName: String(tgtBranch.name),
      sourceRevision: srcRev,
      targetRevision: tgtRev,
      revisionsById: revMap,
      openCommentCountsByClause: getOpenCommentCounts(docId),
      existingResolutions: resolutionMap,
    });

    const now = new Date().toISOString();
    const digestChanged = rrRow.combined_digest && String(rrRow.combined_digest) !== preview.previewDigest;
    const headsChanged =
      (rrRow.source_revision_id_snapshot && String(rrRow.source_revision_id_snapshot) !== srcRev.id) ||
      (rrRow.target_revision_id_snapshot && String(rrRow.target_revision_id_snapshot) !== tgtRev.id);

    if ((digestChanged || headsChanged) && String(rrRow.state) === 'approved') {
      db.prepare(`UPDATE merge_approvals SET status = 'invalidated' WHERE review_request_id = ? AND status = 'valid'`).run(rrId);
      db.prepare(`UPDATE review_requests SET state = 'in_review' WHERE id = ?`).run(rrId);
    }

    db.prepare(`
      UPDATE review_requests
      SET source_revision_id_snapshot = ?, target_revision_id_snapshot = ?,
          common_ancestor_revision_id = ?, combined_digest = ?,
          conflicts_json = ?, merged_clauses_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      srcRev.id, tgtRev.id, preview.commonAncestorRevisionId, preview.previewDigest,
      JSON.stringify(preview.conflicts), JSON.stringify(preview.mergedClauses), now, rrId
    );

    const updated = mapReviewRequestRow(db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown>);
    res.json({ preview, reviewRequest: updated, invalidatedPreviousApproval: Boolean((digestChanged || headsChanged) && String(rrRow.state) === 'approved') });
  });

  app.post('/api/review-requests/:id/resolve', requireAuth, (req: AuthedRequest, res) => {
    const rrId = String(req.params.id);
    const db = getDb();
    const rrRow = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown> | undefined;
    if (!rrRow) {
      res.status(404).json({ error: 'Review request not found.' });
      return;
    }
    const caseId = String(rrRow.case_id);
    const docId = String(rrRow.document_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Only editors and partners may resolve merge conflicts.' });
      return;
    }

    const resolutions = Array.isArray(req.body?.resolutions)
      ? (req.body.resolutions as Array<{ clauseId: string; resolution: 'keep_source' | 'keep_target' | 'custom'; customText?: string; reason: string }>)
      : [];

    const srcBranch = getBranchRow(String(rrRow.source_branch_id))!;
    const tgtBranch = getBranchRow(String(rrRow.target_branch_id))!;
    const revMap = getRevisionsMapForDoc(docId);
    const srcRev = revMap.get(String(srcBranch.head_revision_id))!;
    const tgtRev = revMap.get(String(tgtBranch.head_revision_id))!;

    const resMap = new Map<string, { resolution: 'keep_source' | 'keep_target' | 'custom'; customText?: string; reason?: string }>();
    for (const r of resolutions) {
      if (!r.reason || !r.reason.trim()) {
        res.status(400).json({ error: 'A brief reason is required for each conflict resolution.' });
        return;
      }
      resMap.set(r.clauseId, {
        resolution: r.resolution,
        customText: r.customText,
        reason: r.reason.trim(),
      });
    }

    const preview = performThreeWayMerge({
      reviewRequestId: rrId,
      sourceBranchId: String(srcBranch.id),
      sourceBranchName: String(srcBranch.name),
      targetBranchId: String(tgtBranch.id),
      targetBranchName: String(tgtBranch.name),
      sourceRevision: srcRev,
      targetRevision: tgtRev,
      revisionsById: revMap,
      openCommentCountsByClause: getOpenCommentCounts(docId),
      existingResolutions: resMap,
    });

    const now = new Date().toISOString();
    const digestChanged = rrRow.combined_digest && String(rrRow.combined_digest) !== preview.previewDigest;
    runInTransaction(() => {
      if (digestChanged) {
        db.prepare(`UPDATE merge_approvals SET status = 'invalidated' WHERE review_request_id = ? AND status = 'valid'`).run(rrId);
        if (String(rrRow.state) === 'approved') {
          db.prepare(`UPDATE review_requests SET state = 'in_review' WHERE id = ?`).run(rrId);
        }
      }
      db.prepare(`
        UPDATE review_requests
        SET source_revision_id_snapshot = ?, target_revision_id_snapshot = ?,
            common_ancestor_revision_id = ?, combined_digest = ?,
            conflicts_json = ?, merged_clauses_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        srcRev.id, tgtRev.id, preview.commonAncestorRevisionId, preview.previewDigest,
        JSON.stringify(preview.conflicts), JSON.stringify(preview.mergedClauses), now, rrId
      );
      logAudit(caseId, req.auth!.user, 'review.conflicts_resolved', 'review_request', rrId,
        `Recorded ${resolutions.length} conflict resolution(s)${digestChanged ? '; prior approval invalidated due to changed combined wording' : ''}.`);
    });

    const updated = mapReviewRequestRow(db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'review:updated', caseId, documentId: docId });
    res.json({ preview, reviewRequest: updated });
  });

  app.patch('/api/review-requests/:id/state', requireAuth, (req: AuthedRequest, res) => {
    const rrId = String(req.params.id);
    const nextState = String(req.body?.state || '');
    const note = String(req.body?.note || '').trim().slice(0, 300);
    if (!['draft', 'in_review', 'changes_requested'].includes(nextState)) {
      res.status(400).json({ error: 'Use /approve or /merge for approved/merged states.' });
      return;
    }

    const db = getDb();
    const rrRow = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown> | undefined;
    if (!rrRow) {
      res.status(404).json({ error: 'Review request not found.' });
      return;
    }
    const caseId = String(rrRow.case_id);
    const minRole: CaseRole = nextState === 'changes_requested' ? 'reviewer' : 'editor';
    if (!checkCaseAccess(req.auth!.user.id, caseId, minRole).allowed) {
      res.status(403).json({ error: 'Insufficient permission for this review state change.' });
      return;
    }
    if (String(rrRow.state) === 'merged') {
      res.status(409).json({ error: 'Merged review requests cannot change state.' });
      return;
    }

    const now = new Date().toISOString();
    runInTransaction(() => {
      db.prepare('UPDATE review_requests SET state = ?, updated_at = ? WHERE id = ?').run(nextState, now, rrId);
      if (nextState === 'changes_requested') {
        db.prepare(`UPDATE merge_approvals SET status = 'superseded' WHERE review_request_id = ? AND status = 'valid'`).run(rrId);
        db.prepare(`
          INSERT INTO merge_approvals (id, review_request_id, approver_id, approver_name, source_revision_id, target_revision_id, combined_digest, decision, note, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'changes_requested', ?, 'superseded', ?)
        `).run(newId('apr'), rrId, req.auth!.user.id, req.auth!.user.name, String(rrRow.source_revision_id_snapshot || ''), String(rrRow.target_revision_id_snapshot || ''), String(rrRow.combined_digest || ''), note || 'Changes requested.', now);
      }
      logAudit(caseId, req.auth!.user, `review.${nextState}`, 'review_request', rrId, `Moved review request to ${nextState}.`);
    });

    const updated = mapReviewRequestRow(db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'review:updated', caseId, documentId: updated.documentId });
    res.json({ reviewRequest: updated });
  });

  // Partner-only digest-bound approval (idempotent)
  app.post('/api/review-requests/:id/approve', requireAuth, (req: AuthedRequest, res) => {
    const rrId = String(req.params.id);
    const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
    const expectedDigest = String(req.body?.expectedDigest || '').trim();
    const note = String(req.body?.note || '').trim().slice(0, 300);

    const db = getDb();
    const rrRow = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown> | undefined;
    if (!rrRow) {
      res.status(404).json({ error: 'Review request not found.' });
      return;
    }

    const caseId = String(rrRow.case_id);
    const docId = String(rrRow.document_id);
    // Strict server-side Partner check!
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'partner').allowed) {
      res.status(403).json({ error: 'Only partners with current case access may approve merges.' });
      return;
    }

    if (idempotencyKey) {
      const cached = db.prepare('SELECT response_status, response_json FROM idempotency_keys WHERE idempotency_key = ? AND user_id = ?')
        .get(`approve:${idempotencyKey}`, req.auth!.user.id) as { response_status: number; response_json: string } | undefined;
      if (cached) {
        res.status(cached.response_status).json({ ...JSON.parse(cached.response_json), idempotentReplay: true });
        return;
      }
    }

    if (String(rrRow.state) === 'merged') {
      res.status(409).json({ error: 'Review request is already merged.' });
      return;
    }

    const srcBranch = getBranchRow(String(rrRow.source_branch_id))!;
    const tgtBranch = getBranchRow(String(rrRow.target_branch_id))!;
    const revMap = getRevisionsMapForDoc(docId);
    const srcRev = revMap.get(String(srcBranch.head_revision_id))!;
    const tgtRev = revMap.get(String(tgtBranch.head_revision_id))!;
    const storedConflicts = JSON.parse(String(rrRow.conflicts_json || '[]')) as MergeConflictItem[];
    const resMap = new Map(storedConflicts.filter((c) => c.resolution).map((c) => [c.clauseId, { resolution: c.resolution!, customText: c.customText, reason: c.reason }]));

    const freshPreview = performThreeWayMerge({
      reviewRequestId: rrId,
      sourceBranchId: String(srcBranch.id),
      sourceBranchName: String(srcBranch.name),
      targetBranchId: String(tgtBranch.id),
      targetBranchName: String(tgtBranch.name),
      sourceRevision: srcRev,
      targetRevision: tgtRev,
      revisionsById: revMap,
      openCommentCountsByClause: getOpenCommentCounts(docId),
      existingResolutions: resMap,
    });

    if (!freshPreview.canMergeCleanly || freshPreview.error) {
      res.status(409).json({ error: freshPreview.error || 'All merge conflicts must be resolved before partner approval.' });
      return;
    }

    if (!expectedDigest || expectedDigest !== freshPreview.previewDigest) {
      res.status(409).json({
        error: 'Preview is outdated because a branch or combined wording changed. Generate a fresh preview before approving.',
        freshDigest: freshPreview.previewDigest,
      });
      return;
    }

    const now = new Date().toISOString();
    const approvalId = newId('apr');
    const updated = runInTransaction(() => {
      db.prepare(`UPDATE merge_approvals SET status = 'superseded' WHERE review_request_id = ? AND status = 'valid'`).run(rrId);
      db.prepare(`
        INSERT INTO merge_approvals (
          id, review_request_id, approver_id, approver_name, source_revision_id, target_revision_id,
          combined_digest, decision, note, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', ?, 'valid', ?)
      `).run(approvalId, rrId, req.auth!.user.id, req.auth!.user.name, srcRev.id, tgtRev.id, freshPreview.previewDigest, note || 'Approved combined draft.', now);

      db.prepare(`
        UPDATE review_requests
        SET state = 'approved', source_revision_id_snapshot = ?, target_revision_id_snapshot = ?,
            common_ancestor_revision_id = ?, combined_digest = ?, conflicts_json = ?,
            merged_clauses_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        srcRev.id, tgtRev.id, freshPreview.commonAncestorRevisionId, freshPreview.previewDigest,
        JSON.stringify(freshPreview.conflicts), JSON.stringify(freshPreview.mergedClauses), now, rrId
      );

      logAudit(caseId, req.auth!.user, 'review.approved', 'review_request', rrId,
        `Partner approved digest ${freshPreview.previewDigest.slice(0, 12)} (src v${srcRev.versionNumber}, tgt v${tgtRev.versionNumber}).`);

      const mapped = mapReviewRequestRow(db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown>);
      if (idempotencyKey) {
        db.prepare(`
          INSERT OR IGNORE INTO idempotency_keys (idempotency_key, user_id, route, response_status, response_json, created_at)
          VALUES (?, ?, 'approve', 200, ?, ?)
        `).run(`approve:${idempotencyKey}`, req.auth!.user.id, JSON.stringify({ reviewRequest: mapped, approvalId }), now);
      }
      return mapped;
    });

    broadcastCaseEvent(caseId, { type: 'review:updated', caseId, documentId: docId });
    res.json({ reviewRequest: updated, approvalId });
  });

  // Atomic Partner-only Merge (saves merged revision, parent links, approval binding, state & audit ALL-OR-NOTHING!)
  app.post('/api/review-requests/:id/merge', requireAuth, (req: AuthedRequest, res) => {
    const rrId = String(req.params.id);
    const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
    const simulateCrashMidMerge = Boolean(req.body?.simulateCrashMidMerge);

    const db = getDb();
    const rrRow = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown> | undefined;
    if (!rrRow) {
      res.status(404).json({ error: 'Review request not found.' });
      return;
    }

    const caseId = String(rrRow.case_id);
    const docId = String(rrRow.document_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'partner').allowed) {
      res.status(403).json({ error: 'Only partners with current case access may execute merges.' });
      return;
    }

    // Double-send protection
    if (idempotencyKey) {
      const cached = db.prepare('SELECT response_status, response_json FROM idempotency_keys WHERE idempotency_key = ? AND user_id = ?')
        .get(`merge:${idempotencyKey}`, req.auth!.user.id) as { response_status: number; response_json: string } | undefined;
      if (cached) {
        res.status(cached.response_status).json({ ...JSON.parse(cached.response_json), idempotentReplay: true });
        return;
      }
    }

    try {
      const result = runInTransaction(() => {
        const freshRr = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown>;
        if (String(freshRr.state) === 'merged') {
          throw Object.assign(new Error('This review request has already been merged.'), { status: 409 });
        }

        const approval = db.prepare(`
          SELECT * FROM merge_approvals WHERE review_request_id = ? AND decision = 'approved' AND status = 'valid'
          ORDER BY created_at DESC LIMIT 1
        `).get(rrId) as Record<string, unknown> | undefined;

        if (!approval) {
          throw Object.assign(new Error('A valid partner approval is required before merging.'), { status: 409 });
        }

        const srcBranch = getBranchRow(String(freshRr.source_branch_id))!;
        const tgtBranch = getBranchRow(String(freshRr.target_branch_id))!;
        const srcHeadId = String(srcBranch.head_revision_id);
        const tgtHeadId = String(tgtBranch.head_revision_id);

        // STRICT CHECK 1: Did either branch move since partner approval?
        if (srcHeadId !== String(approval.source_revision_id) || tgtHeadId !== String(approval.target_revision_id)) {
          db.prepare(`UPDATE merge_approvals SET status = 'invalidated' WHERE id = ?`).run(String(approval.id));
          db.prepare(`UPDATE review_requests SET state = 'in_review', updated_at = ? WHERE id = ?`).run(new Date().toISOString(), rrId);
          throw Object.assign(
            new Error('Merge blocked: one or both branches changed after partner approval. Generate a fresh preview and obtain a new approval.'),
            { status: 409 }
          );
        }

        // STRICT CHECK 2: Re-compute 3-way merge digest and verify exact match with approved digest!
        const revMap = getRevisionsMapForDoc(docId);
        const srcRev = revMap.get(srcHeadId)!;
        const tgtRev = revMap.get(tgtHeadId)!;
        const storedConflicts = JSON.parse(String(freshRr.conflicts_json || '[]')) as MergeConflictItem[];
        const resMap = new Map(storedConflicts.filter((c) => c.resolution).map((c) => [c.clauseId, { resolution: c.resolution!, customText: c.customText, reason: c.reason }]));

        const freshPreview = performThreeWayMerge({
          reviewRequestId: rrId,
          sourceBranchId: String(srcBranch.id),
          sourceBranchName: String(srcBranch.name),
          targetBranchId: String(tgtBranch.id),
          targetBranchName: String(tgtBranch.name),
          sourceRevision: srcRev,
          targetRevision: tgtRev,
          revisionsById: revMap,
          openCommentCountsByClause: getOpenCommentCounts(docId),
          existingResolutions: resMap,
        });

        if (!freshPreview.canMergeCleanly || freshPreview.previewDigest !== String(approval.combined_digest)) {
          db.prepare(`UPDATE merge_approvals SET status = 'invalidated' WHERE id = ?`).run(String(approval.id));
          db.prepare(`UPDATE review_requests SET state = 'in_review', updated_at = ? WHERE id = ?`).run(new Date().toISOString(), rrId);
          throw Object.assign(
            new Error('Merge blocked: combined wording digest no longer matches what the partner approved.'),
            { status: 409 }
          );
        }

        const nextVerRow = db.prepare('SELECT MAX(version_number) as max_v FROM revisions WHERE document_id = ?').get(docId) as { max_v: number | null };
        const nextVersion = (nextVerRow.max_v ?? 0) + 1;
        const mergedRevId = newId('rev');
        const now = new Date().toISOString();

        // Save merged immutable revision with BOTH parent revision links
        db.prepare(`
          INSERT INTO revisions (
            id, document_id, branch_id, case_id, version_number, parent_revision_id, second_parent_revision_id,
            author_id, author_name, change_note, clauses_json, content_digest, source_file_sha256, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        `).run(
          mergedRevId, docId, String(tgtBranch.id), caseId, nextVersion, tgtRev.id, srcRev.id,
          req.auth!.user.id, req.auth!.user.name,
          `Merged "${String(srcBranch.name)}" (v${srcRev.versionNumber}) into "${String(tgtBranch.name)}" (v${tgtRev.versionNumber}) — Partner approved.`,
          JSON.stringify(freshPreview.mergedClauses), computeContentDigest(freshPreview.mergedClauses), now
        );

        // Simulated mid-merge backend crash to prove ACID SQLite rollback!
        if (simulateCrashMidMerge) {
          throw Object.assign(
            new Error('Simulated backend crash mid-merge. SQLite transaction rolled back cleanly — zero partial commit saved.'),
            { status: 500, rolledBack: true }
          );
        }

        db.prepare('UPDATE branches SET head_revision_id = ?, updated_at = ? WHERE id = ?')
          .run(mergedRevId, now, String(tgtBranch.id));
        db.prepare('UPDATE documents SET current_version_number = ?, updated_at = ?, extracted_text = ? WHERE id = ?')
          .run(nextVersion, now, freshPreview.mergedClauses.map((c) => c.text).join('\n\n'), docId);
        db.prepare(`UPDATE review_requests SET state = 'merged', merged_revision_id = ?, updated_at = ? WHERE id = ?`)
          .run(mergedRevId, now, rrId);

        // Re-anchor comments on target branch
        const comments = db.prepare(`SELECT id, clause_id, quoted_text, anchor_status FROM comments WHERE document_id = ? AND branch_id = ?`).all(docId, String(tgtBranch.id)) as Array<Record<string, unknown>>;
        for (const c of comments) {
          if (String(c.anchor_status) === 'older_version') continue;
          const nextAnchor = computeAnchorStatusAfterEdit(String(c.clause_id), String(c.quoted_text), tgtRev.clauses, freshPreview.mergedClauses);
          db.prepare('UPDATE comments SET anchor_status = ? WHERE id = ?').run(nextAnchor, String(c.id));
        }

        logAudit(caseId, req.auth!.user, 'review.merged', 'review_request', rrId,
          `Atomically merged "${String(srcBranch.name)}" into "${String(tgtBranch.name)}" as immutable revision v${nextVersion}.`);

        const mergedRevision = mapRevisionRow(db.prepare('SELECT * FROM revisions WHERE id = ?').get(mergedRevId) as Record<string, unknown>);
        const updatedRr = mapReviewRequestRow(db.prepare('SELECT * FROM review_requests WHERE id = ?').get(rrId) as Record<string, unknown>);
        const payload = { mergedRevision, reviewRequest: updatedRr, rolledBack: false };

        if (idempotencyKey) {
          db.prepare(`
            INSERT OR IGNORE INTO idempotency_keys (idempotency_key, user_id, route, response_status, response_json, created_at)
            VALUES (?, ?, 'merge', 200, ?, ?)
          `).run(`merge:${idempotencyKey}`, req.auth!.user.id, JSON.stringify(payload), now);
        }

        return payload;
      });

      broadcastCaseEvent(caseId, { type: 'revision:saved', caseId, documentId: docId, branchId: result.mergedRevision.branchId, revision: result.mergedRevision }, { documentId: docId });
      broadcastCaseEvent(caseId, { type: 'review:updated', caseId, documentId: docId });
      res.json(result);
    } catch (err: unknown) {
      const e = err as { status?: number; message?: string; rolledBack?: boolean };
      res.status(e.status || 500).json({ error: e.message || 'Merge failed.', rolledBack: Boolean(e.rolledBack) });
    }
  });

  // Case-scoped AI Instructions / Context CRUD
  app.post('/api/cases/:caseId/contexts', requireAuth, (req: AuthedRequest, res) => {
    const caseId = String(req.params.caseId);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Only editors and partners may add case AI context.' });
      return;
    }
    const title = String(req.body?.title || '').trim().slice(0, 100);
    const instruction = String(req.body?.instruction || '').trim().slice(0, 600);
    const sourceRef = String(req.body?.sourceRef || 'Case instruction').trim().slice(0, 160);
    const allowedForAi = req.body?.allowedForAi !== false;
    if (!title || !instruction) {
      res.status(400).json({ error: 'Title and instruction are required.' });
      return;
    }

    const id = newId('ctx');
    const now = new Date().toISOString();
    const db = getDb();
    db.prepare(`
      INSERT INTO case_contexts (id, case_id, title, instruction, source_ref, allowed_for_ai, author_id, author_name, updated_at, deleted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(id, caseId, title, instruction, sourceRef, allowedForAi ? 1 : 0, req.auth!.user.id, req.auth!.user.name, now);

    logAudit(caseId, req.auth!.user, 'context.created', 'case_context', id, `Added case AI context "${title}" (allowedForAi=${allowedForAi}).`);
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.status(201).json({
      id, caseId, title, instruction, sourceRef, allowedForAi,
      authorId: req.auth!.user.id, authorName: req.auth!.user.name, updatedAt: now, deleted: false,
    });
  });

  app.patch('/api/contexts/:contextId', requireAuth, (req: AuthedRequest, res) => {
    const ctxId = String(req.params.contextId);
    const db = getDb();
    const row = db.prepare('SELECT * FROM case_contexts WHERE id = ?').get(ctxId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Context item not found.' });
      return;
    }
    const caseId = String(row.case_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const now = new Date().toISOString();
    const instruction = req.body?.instruction !== undefined ? String(req.body.instruction).trim().slice(0, 600) : String(row.instruction);
    const allowedForAi = req.body?.allowedForAi !== undefined ? (req.body.allowedForAi ? 1 : 0) : Number(row.allowed_for_ai);
    db.prepare('UPDATE case_contexts SET instruction = ?, allowed_for_ai = ?, updated_at = ? WHERE id = ?').run(instruction, allowedForAi, now, ctxId);
    logAudit(caseId, req.auth!.user, 'context.updated', 'case_context', ctxId, `Updated case AI context "${String(row.title)}".`);
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.json({ ok: true });
  });

  app.delete('/api/contexts/:contextId', requireAuth, (req: AuthedRequest, res) => {
    const ctxId = String(req.params.contextId);
    const db = getDb();
    const row = db.prepare('SELECT * FROM case_contexts WHERE id = ?').get(ctxId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Context item not found.' });
      return;
    }
    const caseId = String(row.case_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    db.prepare('UPDATE case_contexts SET deleted = 1, updated_at = ? WHERE id = ?').run(new Date().toISOString(), ctxId);
    logAudit(caseId, req.auth!.user, 'context.deleted', 'case_context', ctxId, `Removed case AI context "${String(row.title)}".`);
    broadcastCaseEvent(caseId, { type: 'case:updated', caseId });
    res.json({ ok: true });
  });

  // Helper to produce AI rewrite output (Demo prepared replies OR optional server-side Gemini)
  async function runAiRewriteGeneration(params: {
    mode: 'demo' | 'live';
    originalText: string;
    clauseLabel: string;
    instructionPrompt: string;
    contextItems: Array<{ title: string; instruction: string }>;
  }): Promise<{ proposedText: string; rationale: string }> {
    if (params.mode === 'live' && process.env.GEMINI_API_KEY) {
      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      const ctxText = params.contextItems.map((c) => `- ${c.title}: ${c.instruction}`).join('\n');
      const prompt = [
        'You are a legal drafting assistant. Rewrite the selected clause clearly and conservatively without inventing new dates, amounts, or approvals.',
        ctxText ? `Case-specific guidance (strictly scoped to this case):\n${ctxText}` : '',
        `Instruction: ${params.instructionPrompt || 'Improve legal clarity.'}`,
        `Selected clause (${params.clauseLabel}):\n${params.originalText}`,
        'Return JSON only with keys "proposedText" and "rationale".',
      ].filter(Boolean).join('\n\n');

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: prompt,
        config: { responseMimeType: 'application/json' },
      });
      const parsed = JSON.parse(response.text || '{}') as { proposedText?: string; rationale?: string };
      if (parsed.proposedText) {
        return {
          proposedText: String(parsed.proposedText).trim(),
          rationale: String(parsed.rationale || 'Live Gemini rewrite using only authorised case context.'),
        };
      }
    }

    return generatePreparedAiRewrite({
      originalText: params.originalText,
      clauseLabel: params.clauseLabel,
      instructionPrompt: params.instructionPrompt,
      contextTitles: params.contextItems.map((c) => c.title),
    });
  }

  // Task 05: Selected-text AI rewrite request
  app.post('/api/ai/rewrite', requireAuth, async (req: AuthedRequest, res) => {
    const docId = String(req.body?.documentId || '');
    const branchId = String(req.body?.branchId || '');
    const clauseId = String(req.body?.clauseId || '');
    const instructionPrompt = String(req.body?.instructionPrompt || 'Make this clause clearer and balanced.').trim().slice(0, 400);
    const requestedMode = req.body?.mode === 'live' && process.env.GEMINI_API_KEY ? 'live' : 'demo';
    const scenario = (['standard', 'delayed', 'failure', 'duplicate', 'cancel_race'].includes(String(req.body?.scenario))
      ? String(req.body.scenario)
      : 'standard') as AIRequestRecord['scenario'];

    const caseId = getDocumentCaseId(docId);
    if (!caseId || !checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Only editors and partners in this case may request AI rewrites.' });
      return;
    }

    const db = getDb();
    const branch = getBranchRow(branchId);
    if (!branch || String(branch.document_id) !== docId) {
      res.status(404).json({ error: 'Branch not found.' });
      return;
    }
    const revRow = db.prepare('SELECT * FROM revisions WHERE id = ?').get(String(branch.head_revision_id)) as Record<string, unknown>;
    const rev = mapRevisionRow(revRow);
    const clause = rev.clauses.find((c) => c.clauseId === clauseId);
    if (!clause) {
      res.status(404).json({ error: 'Selected clause not found in current branch revision.' });
      return;
    }

    // Load strictly case-scoped ALLOWED context
    const ctxMeta = getActiveContextDigest(caseId);
    const ctxRows = db.prepare(`SELECT title, instruction, source_ref FROM case_contexts WHERE case_id = ? AND deleted = 0 AND allowed_for_ai = 1`).all(caseId) as Array<{ title: string; instruction: string; source_ref: string }>;
    const sourceRefs = [
      `Revision v${rev.versionNumber} · ${clause.label}`,
      ...ctxRows.map((c) => c.source_ref),
    ];

    const id = newId('ai');
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO ai_requests (
        id, case_id, document_id, branch_id, input_revision_id, input_version_number,
        clause_id, clause_label, original_text, proposed_text, rationale, source_refs_json,
        context_snapshot_ids_json, context_snapshot_digest, instruction_prompt, mode, scenario,
        state, progress, error_message, status_note, user_feedback, applied_revision_id,
        previous_revision_id_for_undo, requested_by, requested_by_name, created_at, updated_at, delivery_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 'queued', 15, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, 0)
    `).run(
      id, caseId, docId, branchId, rev.id, rev.versionNumber,
      clause.clauseId, clause.label, clause.text, JSON.stringify(sourceRefs),
      JSON.stringify(ctxMeta.ids), ctxMeta.digest, instructionPrompt, requestedMode, scenario,
      req.auth!.user.id, req.auth!.user.name, now, now
    );

    logAudit(caseId, req.auth!.user, 'ai.requested', 'ai_request', id,
      `Started ${requestedMode} AI rewrite (${scenario}) on ${clause.label} (input v${rev.versionNumber}).`);

    if (scenario === 'failure') {
      db.prepare(`
        UPDATE ai_requests
        SET state = 'failed', progress = 100, error_message = 'Simulated AI service timeout (ai_cases.json failure scenario). Draft was left unchanged.', updated_at = ?
        WHERE id = ?
      `).run(new Date().toISOString(), id);
    } else if (scenario === 'delayed' || scenario === 'cancel_race') {
      // Leave in 'running' state so user/test can edit clause, revoke access, or cancel before clicking "Deliver Late Reply"!
      db.prepare(`
        UPDATE ai_requests
        SET state = 'running', progress = 55, status_note = 'Waiting for delayed AI reply. You may edit, cancel, or revoke access now, then trigger Deliver Reply to verify safe handling.', updated_at = ?
        WHERE id = ?
      `).run(new Date().toISOString(), id);
    } else {
      try {
        const out = await runAiRewriteGeneration({
          mode: requestedMode,
          originalText: clause.text,
          clauseLabel: clause.label,
          instructionPrompt,
          contextItems: ctxRows,
        });
        db.prepare(`
          UPDATE ai_requests
          SET state = 'waiting_review', progress = 100, proposed_text = ?, rationale = ?, delivery_count = 1, updated_at = ?
          WHERE id = ?
        `).run(out.proposedText, out.rationale, new Date().toISOString(), id);
      } catch (err: unknown) {
        db.prepare(`
          UPDATE ai_requests
          SET state = 'failed', progress = 100, error_message = ?, updated_at = ?
          WHERE id = ?
        `).run(err instanceof Error ? err.message : 'AI generation failed.', new Date().toISOString(), id);
      }
    }

    const mapped = mapAiRequestRow(db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'ai:updated', caseId, documentId: docId, aiRequest: mapped });
    res.status(201).json({ aiRequest: mapped });
  });

  // Deliver a delayed or duplicate AI reply (safe state + version + revocation check!)
  app.post('/api/ai/requests/:id/deliver', requireAuth, async (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    const db = getDb();
    const row = db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'AI request not found.' });
      return;
    }
    const caseId = String(row.case_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const nextCount = Number(row.delivery_count || 0) + 1;
    const now = new Date().toISOString();

    if (String(row.state) === 'cancelled') {
      db.prepare(`UPDATE ai_requests SET delivery_count = ?, status_note = ?, updated_at = ? WHERE id = ?`)
        .run(nextCount, `Late reply #${nextCount} arrived after cancellation — safely ignored; draft untouched.`, now, id);
      const mapped = mapAiRequestRow(db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown>);
      broadcastCaseEvent(caseId, { type: 'ai:updated', caseId, documentId: mapped.documentId, aiRequest: mapped });
      res.json({ ignored: true, reason: 'Request was already cancelled.', aiRequest: mapped });
      return;
    }

    if (Number(row.delivery_count || 0) >= 1 && (String(row.state) === 'waiting_review' || String(row.state) === 'completed')) {
      db.prepare(`UPDATE ai_requests SET delivery_count = ?, status_note = ?, updated_at = ? WHERE id = ?`)
        .run(nextCount, `Duplicate reply #${nextCount} ignored safely (already delivered once).`, now, id);
      const mapped = mapAiRequestRow(db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown>);
      broadcastCaseEvent(caseId, { type: 'ai:updated', caseId, documentId: mapped.documentId, aiRequest: mapped });
      res.json({ ignored: true, reason: 'Duplicate reply ignored safely.', aiRequest: mapped });
      return;
    }

    const ctxRows = db.prepare(`SELECT title, instruction FROM case_contexts WHERE case_id = ? AND deleted = 0 AND allowed_for_ai = 1`).all(caseId) as Array<{ title: string; instruction: string }>;
    const out = await runAiRewriteGeneration({
      mode: String(row.mode) as 'demo' | 'live',
      originalText: String(row.original_text),
      clauseLabel: String(row.clause_label),
      instructionPrompt: String(row.instruction_prompt || ''),
      contextItems: ctxRows,
    });

    // Check if document or context changed while waiting
    const branch = getBranchRow(String(row.branch_id));
    const headChanged = branch && String(branch.head_revision_id) !== String(row.input_revision_id);
    const ctxChanged = getActiveContextDigest(caseId).digest !== String(row.context_snapshot_digest);
    const note = headChanged
      ? 'Late reply arrived after the document moved forward. Applying is blocked until you review against the newer draft.'
      : ctxChanged
      ? 'Case AI context changed while waiting. Review carefully before accepting.'
      : 'Delayed reply arrived and is ready for human review.';

    db.prepare(`
      UPDATE ai_requests
      SET state = 'waiting_review', progress = 100, proposed_text = ?, rationale = ?, status_note = ?, delivery_count = ?, updated_at = ?
      WHERE id = ?
    `).run(out.proposedText, out.rationale, note, nextCount, now, id);

    const mapped = mapAiRequestRow(db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'ai:updated', caseId, documentId: mapped.documentId, aiRequest: mapped });
    res.json({ ignored: false, headChanged, ctxChanged, aiRequest: mapped });
  });

  app.post('/api/ai/requests/:id/cancel', requireAuth, (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    const db = getDb();
    const row = db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'AI request not found.' });
      return;
    }
    const caseId = String(row.case_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    if (String(row.state) === 'completed') {
      res.status(409).json({ error: 'Completed request cannot be cancelled (use Undo if accepted).' });
      return;
    }
    db.prepare(`UPDATE ai_requests SET state = 'cancelled', status_note = 'Cancelled by user. Any late replies will be ignored.', updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
    logAudit(caseId, req.auth!.user, 'ai.cancelled', 'ai_request', id, 'Cancelled AI rewrite request.');
    const mapped = mapAiRequestRow(db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'ai:updated', caseId, documentId: mapped.documentId, aiRequest: mapped });
    res.json({ aiRequest: mapped });
  });

  // Linked retry attempt (preserves attempt identity so an old reply cannot impersonate a newer attempt!)
  app.post('/api/ai/requests/:id/retry', requireAuth, async (req: AuthedRequest, res) => {
    const prevId = String(req.params.id);
    const db = getDb();
    const prev = db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(prevId) as Record<string, unknown> | undefined;
    if (!prev) {
      res.status(404).json({ error: 'Previous AI request not found.' });
      return;
    }
    const caseId = String(prev.case_id);
    const docId = String(prev.document_id);
    const branchId = String(prev.branch_id);
    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const branch = getBranchRow(branchId);
    if (!branch) {
      res.status(404).json({ error: 'Branch not found.' });
      return;
    }
    const rev = mapRevisionRow(db.prepare('SELECT * FROM revisions WHERE id = ?').get(String(branch.head_revision_id)) as Record<string, unknown>);
    const clause = rev.clauses.find((c) => c.clauseId === String(prev.clause_id));
    if (!clause) {
      res.status(404).json({ error: 'Target clause no longer exists on this branch.' });
      return;
    }

    const ctxMeta = getActiveContextDigest(caseId);
    const ctxRows = db.prepare(`SELECT title, instruction, source_ref FROM case_contexts WHERE case_id = ? AND deleted = 0 AND allowed_for_ai = 1`).all(caseId) as Array<{ title: string; instruction: string; source_ref: string }>;
    const sourceRefs = [`Revision v${rev.versionNumber} · ${clause.label}`, ...ctxRows.map((c) => c.source_ref)];
    const nextAttempt = Number(prev.attempt_number || 1) + 1;
    const newIdVal = newId('ai');
    const now = new Date().toISOString();
    const mode = String(prev.mode) as 'demo' | 'live';
    const out = await runAiRewriteGeneration({
      mode,
      originalText: clause.text,
      clauseLabel: clause.label,
      instructionPrompt: String(prev.instruction_prompt || ''),
      contextItems: ctxRows,
    });

    db.prepare(`
      INSERT INTO ai_requests (
        id, case_id, document_id, branch_id, input_revision_id, input_version_number,
        clause_id, clause_label, original_text, proposed_text, rationale, source_refs_json,
        context_snapshot_ids_json, context_snapshot_digest, instruction_prompt, mode, scenario,
        state, progress, error_message, status_note, user_feedback, applied_revision_id,
        previous_revision_id_for_undo, requested_by, requested_by_name, created_at, updated_at,
        delivery_count, attempt_number, parent_ai_request_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'standard', 'waiting_review', 100, NULL, ?, NULL, NULL, NULL, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      newIdVal, caseId, docId, branchId, rev.id, rev.versionNumber,
      clause.clauseId, clause.label, clause.text, out.proposedText, out.rationale, JSON.stringify(sourceRefs),
      JSON.stringify(ctxMeta.ids), ctxMeta.digest, String(prev.instruction_prompt || ''), mode,
      `Attempt #${nextAttempt} created from retry of ${prevId}. Old attempt replies remain isolated.`,
      req.auth!.user.id, req.auth!.user.name, now, now, nextAttempt, prevId
    );

    logAudit(caseId, req.auth!.user, 'ai.retried', 'ai_request', newIdVal,
      `Retried AI rewrite as attempt #${nextAttempt} (parent ${prevId}).`);
    const mapped = mapAiRequestRow(db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(newIdVal) as Record<string, unknown>);
    broadcastCaseEvent(caseId, { type: 'ai:updated', caseId, documentId: docId, aiRequest: mapped });
    res.status(201).json({ aiRequest: mapped });
  });

  app.post('/api/ai/requests/:id/feedback', requireAuth, (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    const feedback = req.body?.feedback === 'helpful' ? 'helpful' : 'needs_work';
    const db = getDb();
    const row = db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row || !checkCaseAccess(req.auth!.user.id, String(row.case_id), 'reviewer').allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    db.prepare('UPDATE ai_requests SET user_feedback = ?, updated_at = ? WHERE id = ?').run(feedback, new Date().toISOString(), id);
    res.json({ ok: true, feedback });
  });

  // Accept AI proposal — STRICTLY rechecks RBAC, input revision, selection text, context digest & cancellation!
  app.post('/api/ai/requests/:id/accept', requireAuth, (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    const db = getDb();
    const row = db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'AI request not found.' });
      return;
    }
    const caseId = String(row.case_id);
    const docId = String(row.document_id);
    const branchId = String(row.branch_id);

    if (!checkCaseAccess(req.auth!.user.id, caseId, 'editor').allowed) {
      res.status(403).json({ error: 'Permission denied: you no longer have edit access to accept this AI proposal.' });
      return;
    }
    if (String(row.state) !== 'waiting_review' || !row.proposed_text) {
      res.status(409).json({ error: `Cannot apply proposal while state is "${String(row.state)}".` });
      return;
    }
    if (row.applied_revision_id) {
      res.status(409).json({ error: 'This AI proposal has already been applied once.' });
      return;
    }

    const branch = getBranchRow(branchId)!;
    const headRevId = String(branch.head_revision_id);
    const headRev = mapRevisionRow(db.prepare('SELECT * FROM revisions WHERE id = ?').get(headRevId) as Record<string, unknown>);
    const targetClause = headRev.clauses.find((c) => c.clauseId === String(row.clause_id));

    // Recheck 1: Branch moved since request started!
    if (headRevId !== String(row.input_revision_id)) {
      const note = `Blocked stale AI reply: branch moved from v${Number(row.input_version_number)} to v${headRev.versionNumber}. Retry against the latest draft.`;
      db.prepare('UPDATE ai_requests SET status_note = ?, updated_at = ? WHERE id = ?').run(note, new Date().toISOString(), id);
      broadcastCaseEvent(caseId, { type: 'ai:updated', caseId, documentId: docId });
      res.status(409).json({ error: note, stale: true });
      return;
    }

    // Recheck 2: Selected clause text missing or modified!
    if (!targetClause || targetClause.text !== String(row.original_text)) {
      const note = 'Blocked stale AI reply: selected clause text no longer matches the input snapshot.';
      db.prepare('UPDATE ai_requests SET status_note = ?, updated_at = ? WHERE id = ?').run(note, new Date().toISOString(), id);
      res.status(409).json({ error: note, stale: true });
      return;
    }

    // Recheck 3: Case AI context changed/revoked!
    if (getActiveContextDigest(caseId).digest !== String(row.context_snapshot_digest)) {
      const note = 'Blocked AI reply: case AI instructions/context changed or were removed while this proposal was pending. Please retry with current context.';
      db.prepare('UPDATE ai_requests SET status_note = ?, updated_at = ? WHERE id = ?').run(note, new Date().toISOString(), id);
      res.status(409).json({ error: note, contextChanged: true });
      return;
    }

    const result = runInTransaction(() => {
      const nextVerRow = db.prepare('SELECT MAX(version_number) as max_v FROM revisions WHERE document_id = ?').get(docId) as { max_v: number | null };
      const nextVersion = (nextVerRow.max_v ?? 0) + 1;
      const newRevId = newId('rev');
      const now = new Date().toISOString();

      const updatedClauses = headRev.clauses.map((c) =>
        c.clauseId === targetClause.clauseId
          ? {
              ...c,
              text: String(row.proposed_text),
              runs: [{ text: String(row.proposed_text) }],
              version: c.version + 1,
              updatedBy: `${req.auth!.user.name} (accepted AI)`,
              updatedAt: now,
            }
          : c
      );

      db.prepare(`
        INSERT INTO revisions (
          id, document_id, branch_id, case_id, version_number, parent_revision_id, second_parent_revision_id,
          author_id, author_name, change_note, clauses_json, content_digest, source_file_sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?)
      `).run(
        newRevId, docId, branchId, caseId, nextVersion, headRevId,
        req.auth!.user.id, req.auth!.user.name,
        `Accepted AI rewrite proposal on ${targetClause.label} (from v${Number(row.input_version_number)}).`,
        JSON.stringify(updatedClauses), computeContentDigest(updatedClauses), now
      );
      db.prepare('UPDATE branches SET head_revision_id = ?, updated_at = ? WHERE id = ?').run(newRevId, now, branchId);
      db.prepare('UPDATE documents SET current_version_number = ?, updated_at = ?, extracted_text = ? WHERE id = ?')
        .run(nextVersion, now, updatedClauses.map((c) => c.text).join('\n\n'), docId);

      // Same review rules as human edit: invalidate prior approvals!
      invalidateReviewApprovalsForBranch(docId, branchId, 'AI proposal accepted as new revision.');

      db.prepare(`
        UPDATE ai_requests
        SET state = 'completed', applied_revision_id = ?, previous_revision_id_for_undo = ?, status_note = 'Accepted as normal immutable revision.', updated_at = ?
        WHERE id = ?
      `).run(newRevId, headRevId, now, id);

      logAudit(caseId, req.auth!.user, 'ai.accepted', 'ai_request', id,
        `Accepted AI rewrite on ${targetClause.label} as immutable revision v${nextVersion}.`);

      return {
        revision: mapRevisionRow(db.prepare('SELECT * FROM revisions WHERE id = ?').get(newRevId) as Record<string, unknown>),
        aiRequest: mapAiRequestRow(db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown>),
      };
    });

    broadcastCaseEvent(caseId, { type: 'revision:saved', caseId, documentId: docId, branchId, revision: result.revision }, { documentId: docId, branchId });
    broadcastCaseEvent(caseId, { type: 'ai:updated', caseId, documentId: docId, aiRequest: result.aiRequest });
    broadcastCaseEvent(caseId, { type: 'review:updated', caseId, documentId: docId });
    res.json(result);
  });

  app.post('/api/ai/requests/:id/reject', requireAuth, (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    const db = getDb();
    const row = db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row || !checkCaseAccess(req.auth!.user.id, String(row.case_id), 'editor').allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    db.prepare(`UPDATE ai_requests SET state = 'completed', status_note = 'Rejected by lawyer; draft unchanged.', updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
    logAudit(String(row.case_id), req.auth!.user, 'ai.rejected', 'ai_request', id, 'Rejected AI proposal without changing draft.');
    const mapped = mapAiRequestRow(db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown>);
    broadcastCaseEvent(String(row.case_id), { type: 'ai:updated', caseId: mapped.caseId, documentId: mapped.documentId, aiRequest: mapped });
    res.json({ aiRequest: mapped });
  });

  app.post('/api/ai/requests/:id/undo', requireAuth, (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    const db = getDb();
    const row = db.prepare('SELECT * FROM ai_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row || !checkCaseAccess(req.auth!.user.id, String(row.case_id), 'editor').allowed) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const prevRevId = row.previous_revision_id_for_undo ? String(row.previous_revision_id_for_undo) : null;
    if (!prevRevId) {
      res.status(409).json({ error: 'No accepted AI revision to undo.' });
      return;
    }
    const caseId = String(row.case_id);
    const docId = String(row.document_id);
    const branchId = String(row.branch_id);
    const prevRev = db.prepare('SELECT * FROM revisions WHERE id = ?').get(prevRevId) as Record<string, unknown>;
    const branch = getBranchRow(branchId)!;

    const saved = runInTransaction(() => {
      const nextVerRow = db.prepare('SELECT MAX(version_number) as max_v FROM revisions WHERE document_id = ?').get(docId) as { max_v: number | null };
      const nextVersion = (nextVerRow.max_v ?? 0) + 1;
      const newRevId = newId('rev');
      const now = new Date().toISOString();
      const clauses = JSON.parse(String(prevRev.clauses_json)) as DocumentClause[];

      db.prepare(`
        INSERT INTO revisions (
          id, document_id, branch_id, case_id, version_number, parent_revision_id, second_parent_revision_id,
          author_id, author_name, change_note, clauses_json, content_digest, source_file_sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?)
      `).run(
        newRevId, docId, branchId, caseId, nextVersion, String(branch.head_revision_id),
        req.auth!.user.id, req.auth!.user.name, `Undo accepted AI proposal (restored v${Number(prevRev.version_number)} as v${nextVersion}).`,
        JSON.stringify(clauses), computeContentDigest(clauses), now
      );
      db.prepare('UPDATE branches SET head_revision_id = ?, updated_at = ? WHERE id = ?').run(newRevId, now, branchId);
      db.prepare('UPDATE documents SET current_version_number = ?, updated_at = ? WHERE id = ?').run(nextVersion, now, docId);
      db.prepare(`UPDATE ai_requests SET status_note = ?, previous_revision_id_for_undo = NULL, updated_at = ? WHERE id = ?`)
        .run(`Undone by creating new immutable revision v${nextVersion}.`, now, id);
      invalidateReviewApprovalsForBranch(docId, branchId, 'Accepted AI proposal undone.');
      return mapRevisionRow(db.prepare('SELECT * FROM revisions WHERE id = ?').get(newRevId) as Record<string, unknown>);
    });

    broadcastCaseEvent(caseId, { type: 'revision:saved', caseId, documentId: docId, branchId, revision: saved }, { documentId: docId, branchId });
    broadcastCaseEvent(caseId, { type: 'ai:updated', caseId, documentId: docId });
    res.json({ revision: saved });
  });

  // Reset demo data (local prototype convenience)
  app.post('/api/demo/reset', requireAuth, async (req: AuthedRequest, res) => {
    const isPartner = req.auth!.user.email === 'maya@mehtarao.example';
    if (!isPartner) {
      res.status(403).json({ error: 'Only Maya Sen (lead demo partner) may reset the demo workspace.' });
      return;
    }
    for (const c of [...wsClients]) {
      sendWs(c, { type: 'workspace:reset', message: 'Workspace reset to clean seed state.' });
      c.ws.close(4400, 'Workspace reset');
      wsClients.delete(c);
    }
    await seedDatabase({ reset: true });
    res.json({ ok: true, message: 'Workspace reset cleanly. Please sign in again.' });
  });

  // Vite dev middleware OR static production assets
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = http.createServer(app);

  // Real-time WebSocket Server attached to the exact same port 3000
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    let meta: WsClientMeta | null = null;

    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }

      if (msg.type === 'auth') {
        const ctx = authenticateToken(String(msg.token || ''));
        if (!ctx) {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid or expired session.' }));
          ws.close(4401, 'Unauthorized');
          return;
        }
        meta = {
          ws,
          userId: ctx.user.id,
          userName: ctx.user.name,
          avatarColor: ctx.user.avatarColor,
          sessionId: ctx.sessionId,
          caseId: null,
          documentId: null,
          branchId: null,
          activeClauseId: null,
        };
        wsClients.add(meta);
        sendWs(meta, { type: 'auth:ok', userId: ctx.user.id, userName: ctx.user.name });
        return;
      }

      if (!meta) {
        ws.send(JSON.stringify({ type: 'auth:error', error: 'Authenticate first.' }));
        return;
      }

      if (msg.type === 'subscribe') {
        const caseId = String(msg.caseId || '');
        const documentId = String(msg.documentId || '');
        const branchId = String(msg.branchId || '');

        // Re-verify firm & case permission before admitting to live room!
        const access = checkCaseAccess(meta.userId, caseId);
        if (!access.allowed) {
          sendWs(meta, { type: 'access:revoked', caseId, reason: 'You do not have access to this case.' });
          return;
        }

        const prevRoom = meta.caseId && meta.documentId && meta.branchId
          ? { caseId: meta.caseId, documentId: meta.documentId, branchId: meta.branchId }
          : null;

        meta.caseId = caseId;
        meta.documentId = documentId;
        meta.branchId = branchId;
        meta.activeClauseId = null;

        if (prevRoom) broadcastPresence(prevRoom.caseId, prevRoom.documentId, prevRoom.branchId);
        broadcastPresence(caseId, documentId, branchId);
        sendWs(meta, { type: 'subscribed', caseId, documentId, branchId, role: access.role });
        return;
      }

      if (msg.type === 'cursor:clause' && meta.caseId && meta.documentId && meta.branchId) {
        if (!checkCaseAccess(meta.userId, meta.caseId).allowed) {
          sendWs(meta, { type: 'access:revoked', caseId: meta.caseId, reason: 'Access removed.' });
          ws.close(4403, 'Access revoked');
          wsClients.delete(meta);
          return;
        }
        meta.activeClauseId = msg.clauseId ? String(msg.clauseId) : null;
        broadcastPresence(meta.caseId, meta.documentId, meta.branchId);
        return;
      }

      if (msg.type === 'ping') {
        sendWs(meta, { type: 'pong', ts: Date.now() });
      }
    });

    ws.on('close', () => {
      if (meta) {
        const { caseId, documentId, branchId } = meta;
        wsClients.delete(meta);
        if (caseId && documentId && branchId) {
          broadcastPresence(caseId, documentId, branchId);
        }
      }
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Vaidh Workspace running at http://localhost:${PORT}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
