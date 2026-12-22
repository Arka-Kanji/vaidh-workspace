import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = path.resolve(process.cwd(), 'data');
export const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(DATA_DIR, 'vaidh.sqlite');

let dbInstance: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  initSchema(db);
  dbInstance = db;
  return db;
}

export function closeDb(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore close errors during reset
    }
    dbInstance = null;
  }
}

export function runInTransaction<T>(fn: (db: DatabaseSync) => T): T {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn(db);
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback failure if already rolled back
    }
    throw err;
  }
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS firms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS clients (
      id TEXT PRIMARY KEY,
      firm_id TEXT NOT NULL REFERENCES firms(id) ON DELETE CASCADE,
      name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY,
      firm_id TEXT NOT NULL REFERENCES firms(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      restricted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      title TEXT NOT NULL,
      firm_id TEXT NOT NULL REFERENCES firms(id) ON DELETE CASCADE,
      invited INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT NOT NULL,
      avatar_color TEXT NOT NULL DEFAULT '#8B1E24',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS case_memberships (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('partner', 'editor', 'reviewer')),
      granted_by TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      revoked_at TEXT,
      UNIQUE(case_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS invitations (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('partner', 'editor', 'reviewer')),
      token_hash TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL REFERENCES users(id),
      created_by_name TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      used_by TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      parent_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL DEFAULT '',
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      doc_type TEXT NOT NULL CHECK(doc_type IN ('agreement', 'supporting', 'note', 'checklist', 'amendment')),
      source_version_label TEXT NOT NULL DEFAULT 'v1',
      current_version_number INTEGER NOT NULL DEFAULT 1,
      encrypted_blob_key TEXT NOT NULL,
      file_sha256 TEXT NOT NULL,
      file_size_bytes INTEGER NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      replaced_by_doc_id TEXT,
      is_editable INTEGER NOT NULL DEFAULT 0,
      extracted_text TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS branches (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      is_main INTEGER NOT NULL DEFAULT 0,
      head_revision_id TEXT NOT NULL,
      base_revision_id TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(document_id, name)
    );

    CREATE TABLE IF NOT EXISTS revisions (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      branch_id TEXT NOT NULL,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      parent_revision_id TEXT,
      second_parent_revision_id TEXT,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      change_note TEXT NOT NULL,
      clauses_json TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      source_file_sha256 TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      branch_id TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      clause_id TEXT NOT NULL,
      quoted_text TEXT NOT NULL,
      source_version_label TEXT NOT NULL,
      anchor_status TEXT NOT NULL DEFAULT 'anchored' CHECK(anchor_status IN ('anchored', 'moved', 'unresolved', 'older_version')),
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved')),
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      author_role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_by TEXT,
      resolved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS findings (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      field_key TEXT NOT NULL CHECK(field_key IN ('effective_date', 'liability_cap', 'notice_period')),
      field_label TEXT NOT NULL,
      document_id TEXT NOT NULL,
      document_title TEXT NOT NULL,
      source_filename TEXT NOT NULL,
      source_version_label TEXT NOT NULL,
      revision_id TEXT,
      clause_id TEXT,
      clause_label TEXT,
      extracted_value TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('ok', 'conflict', 'unknown', 'older_version', 'source_unavailable')),
      lawyer_correction TEXT,
      lawyer_correction_by TEXT,
      lawyer_correction_note TEXT,
      lawyer_correction_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS review_requests (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      source_branch_id TEXT NOT NULL,
      source_branch_name TEXT NOT NULL,
      target_branch_id TEXT NOT NULL,
      target_branch_name TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL CHECK(state IN ('draft', 'in_review', 'changes_requested', 'approved', 'merged')),
      source_revision_id_snapshot TEXT,
      target_revision_id_snapshot TEXT,
      common_ancestor_revision_id TEXT,
      combined_digest TEXT,
      conflicts_json TEXT NOT NULL DEFAULT '[]',
      merged_clauses_json TEXT,
      created_by TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      merged_revision_id TEXT
    );

    CREATE TABLE IF NOT EXISTS merge_approvals (
      id TEXT PRIMARY KEY,
      review_request_id TEXT NOT NULL REFERENCES review_requests(id) ON DELETE CASCADE,
      approver_id TEXT NOT NULL,
      approver_name TEXT NOT NULL,
      source_revision_id TEXT NOT NULL,
      target_revision_id TEXT NOT NULL,
      combined_digest TEXT NOT NULL,
      decision TEXT NOT NULL CHECK(decision IN ('approved', 'changes_requested')),
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'valid' CHECK(status IN ('valid', 'superseded', 'invalidated')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS case_contexts (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      instruction TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      allowed_for_ai INTEGER NOT NULL DEFAULT 1,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS ai_requests (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      branch_id TEXT NOT NULL,
      input_revision_id TEXT NOT NULL,
      input_version_number INTEGER NOT NULL,
      clause_id TEXT NOT NULL,
      clause_label TEXT NOT NULL,
      original_text TEXT NOT NULL,
      proposed_text TEXT,
      rationale TEXT,
      source_refs_json TEXT NOT NULL DEFAULT '[]',
      context_snapshot_ids_json TEXT NOT NULL DEFAULT '[]',
      context_snapshot_digest TEXT NOT NULL,
      instruction_prompt TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL CHECK(mode IN ('demo', 'live')),
      scenario TEXT NOT NULL CHECK(scenario IN ('standard', 'delayed', 'failure', 'duplicate', 'cancel_race')),
      state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'waiting_review', 'completed', 'cancelled', 'failed')),
      progress INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      status_note TEXT,
      user_feedback TEXT,
      applied_revision_id TEXT,
      previous_revision_id_for_undo TEXT,
      requested_by TEXT NOT NULL,
      requested_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      delivery_count INTEGER NOT NULL DEFAULT 0,
      attempt_number INTEGER NOT NULL DEFAULT 1,
      parent_ai_request_id TEXT
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      idempotency_key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      route TEXT NOT NULL,
      response_status INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      actor_id TEXT,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memberships_user ON case_memberships(user_id);
    CREATE INDEX IF NOT EXISTS idx_memberships_case ON case_memberships(case_id);
    CREATE INDEX IF NOT EXISTS idx_documents_case ON documents(case_id);
    CREATE INDEX IF NOT EXISTS idx_revisions_branch ON revisions(branch_id);
    CREATE INDEX IF NOT EXISTS idx_comments_doc ON comments(document_id);
    CREATE INDEX IF NOT EXISTS idx_findings_case ON findings(case_id);
    CREATE INDEX IF NOT EXISTS idx_audit_case ON audit_logs(case_id);
    CREATE INDEX IF NOT EXISTS idx_ai_case ON ai_requests(case_id);
  `);
}
