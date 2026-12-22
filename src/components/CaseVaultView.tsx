import { useRef, useState, type FormEvent } from 'react';
import {
  Download,
  Eye,
  FileText,
  FolderPlus,
  GitBranch,
  History,
  KeyRound,
  Lock,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
  Upload,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react';
import { apiDownloadBlob, apiFetch, getAuthToken } from '../api.ts';
import type {
  CaseOverviewPayload,
  CaseRole,
  DocumentRecord,
  UserRecord,
} from '../types.ts';

interface CaseVaultViewProps {
  overview: CaseOverviewPayload;
  currentUser: UserRecord;
  onRefresh: () => void;
  onOpenDocument: (docId: string, branchId?: string) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

export function CaseVaultView({
  overview,
  currentUser,
  onRefresh,
  onOpenDocument,
  onNotify,
}: CaseVaultViewProps) {
  const { case: activeCase, folders, documents, members, reviewRequests, findings, contexts, invitations, auditLogs } = overview;
  const role = activeCase.role || 'reviewer';
  const canEdit = role === 'editor' || role === 'partner';
  const isPartner = role === 'partner';

  const [tab, setTab] = useState<'documents' | 'team' | 'context' | 'activity'>('documents');
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Array<{
    documentId: string;
    title: string;
    originalFilename: string;
    sourceVersionLabel: string;
    archived: boolean;
    snippet: string;
  }> | null>(null);

  const [newFolderName, setNewFolderName] = useState('');
  const [showNewFolder, setShowNewFolder] = useState(false);

  const [previewDoc, setPreviewDoc] = useState<{
    id: string;
    title: string;
    originalFilename: string;
    mimeType: string;
    sourceVersionLabel: string;
    fileSha256: string;
    extractedText: string;
  } | null>(null);

  const [editingDoc, setEditingDoc] = useState<DocumentRecord | null>(null);
  const [editDocTitle, setEditDocTitle] = useState('');
  const [editDocFolderId, setEditDocFolderId] = useState('');

  // Invite form
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<CaseRole>('reviewer');
  const [inviteTtl, setInviteTtl] = useState(60);
  const [createdInviteToken, setCreatedInviteToken] = useState<string | null>(null);

  // Case AI context form
  const [ctxTitle, setCtxTitle] = useState('');
  const [ctxInstruction, setCtxInstruction] = useState('');
  const [ctxSourceRef, setCtxSourceRef] = useState('');
  const [ctxAllowed, setCtxAllowed] = useState(true);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);

  const filteredDocs = documents.filter((d) => {
    if (selectedFolderId === null) return true;
    if (selectedFolderId === '__root__') return !d.folderId;
    return d.folderId === selectedFolderId;
  });

  async function runSearch(e: FormEvent) {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    try {
      const res = await apiFetch<{ results: typeof searchResults }>(
        `/api/cases/${activeCase.id}/search?q=${encodeURIComponent(q)}`
      );
      setSearchResults(res.results || []);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Search denied.', 'error');
    }
  }

  async function handleCreateFolder(e: FormEvent) {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    try {
      await apiFetch(`/api/cases/${activeCase.id}/folders`, {
        method: 'POST',
        body: JSON.stringify({
          name: newFolderName.trim(),
          parentId: selectedFolderId && selectedFolderId !== '__root__' ? selectedFolderId : null,
        }),
      });
      setNewFolderName('');
      setShowNewFolder(false);
      onNotify('Folder created.', 'success');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not create folder.', 'error');
    }
  }

  async function handleFileUpload(file: File) {
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      if (selectedFolderId && selectedFolderId !== '__root__') {
        form.append('folderId', selectedFolderId);
      }
      const res = await apiFetch<{ originalFilename: string; warnings?: string[] }>(
        `/api/cases/${activeCase.id}/documents/upload`,
        { method: 'POST', body: form }
      );
      onNotify(`Encrypted & uploaded ${res.originalFilename}.${res.warnings?.length ? ' ' + res.warnings[0] : ''}`, 'success');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Upload failed.', 'error');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handlePreview(doc: DocumentRecord) {
    try {
      const meta = await apiFetch<typeof previewDoc>(`/api/documents/${doc.id}/preview`);
      setPreviewDoc(meta);
      if (doc.mimeType === 'application/pdf') {
        const headers = new Headers();
        const tok = getAuthToken();
        if (tok) headers.set('Authorization', `Bearer ${tok}`);
        const res = await fetch(`/api/documents/${doc.id}/preview?raw=1`, { headers });
        if (res.ok) {
          const blob = await res.blob();
          setPdfPreviewUrl(URL.createObjectURL(blob));
        }
      } else {
        setPdfPreviewUrl(null);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Preview denied.', 'error');
    }
  }

  function closePreview() {
    if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
    setPdfPreviewUrl(null);
    setPreviewDoc(null);
  }

  async function handleReplaceWithV2(docId: string) {
    try {
      const res = await apiFetch<{ newDocId: string; newBranchId: string }>(
        `/api/cases/${activeCase.id}/documents/${docId}/replace-with-v2`,
        { method: 'POST' }
      );
      onNotify('Imported 07_acquisition_agreement_v2.docx. Original v1 archived unchanged and old citations marked Older version.', 'success');
      onRefresh();
      onOpenDocument(res.newDocId, res.newBranchId);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not import v2 draft.', 'error');
    }
  }

  async function handleSaveDocMeta(e: FormEvent) {
    e.preventDefault();
    if (!editingDoc) return;
    try {
      await apiFetch(`/api/documents/${editingDoc.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: editDocTitle.trim(), folderId: editDocFolderId || null }),
      });
      setEditingDoc(null);
      onNotify('Document updated.', 'success');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Update failed.', 'error');
    }
  }

  async function handleChangeRole(userId: string, newRole: CaseRole) {
    try {
      await apiFetch(`/api/cases/${activeCase.id}/members/${userId}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: newRole }),
      });
      onNotify(`Member role updated to ${newRole}.`, 'success');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Role update failed.', 'error');
    }
  }

  async function handleRemoveMember(userId: string, name: string) {
    try {
      const res = await apiFetch<{ closedSockets: number }>(`/api/cases/${activeCase.id}/members/${userId}`, {
        method: 'DELETE',
      });
      onNotify(`Removed ${name}. Closed ${res.closedSockets} active live session(s). Note: already-downloaded files cannot be erased.`, 'info');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Removal failed.', 'error');
    }
  }

  async function handleRestoreMember(userId: string, name: string) {
    try {
      await apiFetch(`/api/cases/${activeCase.id}/members/${userId}/restore`, { method: 'POST', body: JSON.stringify({}) });
      onNotify(`Restored access for ${name}.`, 'success');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Restore failed.', 'error');
    }
  }

  async function handleCreateInvite(e: FormEvent) {
    e.preventDefault();
    try {
      const res = await apiFetch<{ inviteToken: string; expiresAt: string }>(
        `/api/cases/${activeCase.id}/invitations`,
        {
          method: 'POST',
          body: JSON.stringify({ email: inviteEmail, role: inviteRole, ttlMinutes: inviteTtl }),
        }
      );
      setCreatedInviteToken(res.inviteToken);
      setInviteEmail('');
      onNotify('Single-use expiring invitation token created.', 'success');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not create invitation.', 'error');
    }
  }

  async function handleAddContext(e: FormEvent) {
    e.preventDefault();
    try {
      await apiFetch(`/api/cases/${activeCase.id}/contexts`, {
        method: 'POST',
        body: JSON.stringify({
          title: ctxTitle,
          instruction: ctxInstruction,
          sourceRef: ctxSourceRef || 'Case instruction',
          allowedForAi: ctxAllowed,
        }),
      });
      setCtxTitle('');
      setCtxInstruction('');
      setCtxSourceRef('');
      onNotify('Case-scoped AI instruction saved.', 'success');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not save context.', 'error');
    }
  }

  async function handleToggleContextAllowed(ctxId: string, nextVal: boolean) {
    try {
      await apiFetch(`/api/contexts/${ctxId}`, {
        method: 'PATCH',
        body: JSON.stringify({ allowedForAi: nextVal }),
      });
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Update failed.', 'error');
    }
  }

  async function handleDeleteContext(ctxId: string) {
    try {
      await apiFetch(`/api/contexts/${ctxId}`, { method: 'DELETE' });
      onNotify('Case AI context removed. Pending AI proposals tied to it will be blocked.', 'info');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Delete failed.', 'error');
    }
  }

  const openReviewsCount = reviewRequests.filter((r) => r.state !== 'merged').length;
  const conflictFindingsCount = findings.filter((f) => f.status === 'conflict').length;
  const unknownFindingsCount = findings.filter((f) => f.status === 'unknown').length;

  return (
    <div className="max-w-6xl mx-auto px-6 py-6 space-y-6">
      {/* Matter header */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 pb-5 border-b border-[#E2E6EA]">
        <div>
          <div className="text-xs text-[#6B7280] flex items-center gap-2">
            <span>{activeCase.firmName}</span>
            <span>·</span>
            <span>{activeCase.clientName}</span>
            {activeCase.restricted && (
              <>
                <span>·</span>
                <span className="text-[#8B1E24] font-medium inline-flex items-center gap-1">
                  <Lock className="w-3 h-3" /> Restricted case
                </span>
              </>
            )}
          </div>
          <h1 className="mt-1.5 text-2xl font-semibold tracking-tight text-[#111827]">{activeCase.title}</h1>
          <p className="mt-1 text-sm text-[#4B5563] max-w-2xl">{activeCase.summary}</p>
        </div>

        <div className="flex items-center gap-6 text-xs text-[#4B5563] tabular-nums shrink-0">
          <div>
            <div className="text-[11px] text-[#6B7280]">Documents</div>
            <div className="text-base font-semibold text-[#111827]">{documents.length}</div>
          </div>
          <div>
            <div className="text-[11px] text-[#6B7280]">Active team</div>
            <div className="text-base font-semibold text-[#111827]">{members.filter((m) => !m.revokedAt).length}</div>
          </div>
          <div>
            <div className="text-[11px] text-[#6B7280]">Open reviews</div>
            <div className="text-base font-semibold text-[#111827]">{openReviewsCount}</div>
          </div>
          <div>
            <div className="text-[11px] text-[#6B7280]">Findings to check</div>
            <div className="text-base font-semibold text-[#8B1E24]">{conflictFindingsCount + unknownFindingsCount}</div>
          </div>
        </div>
      </div>

      {/* Interactive segmented section switcher */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-1 p-1 bg-[#EAECEF] rounded-lg">
          {([
            ['documents', 'Documents & Folders'],
            ['team', 'Team & Invitations'],
            ['context', 'AI Context Rules'],
            ['activity', 'Recent Activity'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                tab === key ? 'bg-white text-[#111827] shadow-sm' : 'text-[#4B5563] hover:text-[#111827]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === 'documents' && (
          <form onSubmit={runSearch} className="flex items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  if (!e.target.value.trim()) setSearchResults(null);
                }}
                placeholder="Search inside this case only..."
                className="pl-8 pr-3 py-1.5 text-xs bg-white border border-[#D1D5DB] rounded-lg w-64 focus:border-[#8B1E24]"
              />
            </div>
            <button
              type="submit"
              className="px-3 py-1.5 text-xs font-medium bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] whitespace-nowrap"
            >
              Search
            </button>
          </form>
        )}
      </div>

      {/* TAB 1: DOCUMENTS & FOLDERS */}
      {tab === 'documents' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Folder rail */}
          <div className="lg:col-span-3 space-y-2">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-xs font-semibold text-[#374151]">Folders</h2>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => setShowNewFolder((v) => !v)}
                  className="text-xs text-[#8B1E24] hover:underline inline-flex items-center gap-1"
                >
                  <FolderPlus className="w-3.5 h-3.5" /> New
                </button>
              )}
            </div>

            {showNewFolder && (
              <form onSubmit={handleCreateFolder} className="flex gap-1.5">
                <input
                  type="text"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="Folder name"
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded-md bg-white"
                  autoFocus
                />
                <button type="submit" className="px-2.5 py-1.5 text-xs font-medium bg-[#8B1E24] text-white rounded-md">
                  Add
                </button>
              </form>
            )}

            <div className="bg-white border border-[#E2E6EA] rounded-lg divide-y divide-[#F1F3F5] overflow-hidden">
              <button
                type="button"
                onClick={() => setSelectedFolderId(null)}
                className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between ${
                  selectedFolderId === null ? 'bg-[#F9EFF0] text-[#6E151A] font-medium' : 'text-[#374151] hover:bg-[#F9FAFB]'
                }`}
              >
                <span>All files</span>
                <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">{documents.length}</span>
              </button>
              {folders
                .filter((f) => !f.parentId)
                .map((folder) => {
                  const subFolders = folders.filter((sf) => sf.parentId === folder.id);
                  const count = documents.filter((d) => d.folderId === folder.id).length;
                  return (
                    <div key={folder.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedFolderId(folder.id)}
                        className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between ${
                          selectedFolderId === folder.id ? 'bg-[#F9EFF0] text-[#6E151A] font-medium' : 'text-[#374151] hover:bg-[#F9FAFB]'
                        }`}
                      >
                        <span className="truncate">{folder.name}</span>
                        <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">{count}</span>
                      </button>
                      {subFolders.map((sub) => (
                        <button
                          key={sub.id}
                          type="button"
                          onClick={() => setSelectedFolderId(sub.id)}
                          className={`w-full pl-6 pr-3 py-1.5 text-left text-xs flex items-center justify-between ${
                            selectedFolderId === sub.id ? 'bg-[#F9EFF0] text-[#6E151A] font-medium' : 'text-[#4B5563] hover:bg-[#F9FAFB]'
                          }`}
                        >
                          <span className="truncate">↳ {sub.name}</span>
                          <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
                            {documents.filter((d) => d.folderId === sub.id).length}
                          </span>
                        </button>
                      ))}
                    </div>
                  );
                })}
            </div>

            {canEdit && (
              <div className="pt-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".docx,.pdf,.txt"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleFileUpload(f);
                  }}
                />
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full py-2 px-3 bg-[#8B1E24] hover:bg-[#6E151A] text-white text-xs font-medium rounded-lg transition-colors flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{uploading ? 'Encrypting & uploading...' : 'Upload DOCX / PDF'}</span>
                </button>
                <p className="mt-2 text-[11px] text-[#6B7280] leading-relaxed px-1">
                  Files are validated (max 15 MB) and stored encrypted at rest using AES-256-GCM envelope encryption.
                </p>
              </div>
            )}
          </div>

          {/* Documents table */}
          <div className="lg:col-span-9 space-y-4">
            {searchResults !== null && (
              <div className="bg-white border border-[#E2E6EA] rounded-lg overflow-hidden">
                <div className="px-4 py-2.5 border-b border-[#E2E6EA] flex items-center justify-between bg-[#F9FAFB]">
                  <span className="text-xs font-medium text-[#111827]">
                    Case-scoped search results for “{searchQuery}” ({searchResults.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => { setSearchResults(null); setSearchQuery(''); }}
                    className="text-xs text-[#6B7280] hover:text-[#111827]"
                  >
                    Clear
                  </button>
                </div>
                {searchResults.length === 0 ? (
                  <div className="px-4 py-6 text-xs text-[#6B7280] text-center">
                    No matching documents inside {activeCase.title}. Other firms and restricted cases are never searched.
                  </div>
                ) : (
                  <div className="divide-y divide-[#EEF0F2]">
                    {searchResults.map((r) => (
                      <div key={r.documentId} className="px-4 py-3 flex items-start justify-between gap-4">
                        <div className="min-w-0">
                          <button
                            type="button"
                            onClick={() => onOpenDocument(r.documentId)}
                            className="text-sm font-medium text-[#111827] hover:text-[#8B1E24] text-left"
                          >
                            {r.title}
                          </button>
                          <div className="text-[11px] text-[#6B7280] font-mono mt-0.5">
                            {r.originalFilename} · {r.sourceVersionLabel}{r.archived ? ' · Older version' : ''}
                          </div>
                          <p className="text-xs text-[#4B5563] mt-1 line-clamp-2">{r.snippet}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => onOpenDocument(r.documentId)}
                          className="text-xs text-[#8B1E24] hover:underline shrink-0"
                        >
                          Open
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="bg-white border border-[#E2E6EA] rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#E2E6EA] bg-[#F9FAFB] text-[11px] font-medium text-[#6B7280]">
                      <th className="py-2.5 px-4">Document</th>
                      <th className="py-2.5 px-3">Version & Branches</th>
                      <th className="py-2.5 px-3 text-right">Size</th>
                      <th className="py-2.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EEF0F2] text-xs">
                    {filteredDocs.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-10 text-center text-[#6B7280]">
                          No documents in this folder yet.
                        </td>
                      </tr>
                    ) : (
                      filteredDocs.map((doc) => {
                        const isV1Agreement = doc.originalFilename === '01_acquisition_agreement_v1.docx' && !doc.archived;
                        return (
                          <tr key={doc.id} className="hover:bg-[#F9FAFB] transition-colors">
                            <td className="py-3 px-4">
                              <div className="flex items-start gap-2.5">
                                <FileText className="w-4 h-4 text-[#6B7280] mt-0.5 shrink-0" />
                                <div className="min-w-0">
                                  <button
                                    type="button"
                                    onClick={() => (doc.isEditable ? onOpenDocument(doc.id) : void handlePreview(doc))}
                                    className="font-semibold text-[#111827] hover:text-[#8B1E24] text-left"
                                  >
                                    {doc.title}
                                  </button>
                                  <div className="text-[11px] text-[#6B7280] font-mono mt-0.5">
                                    {doc.sourceId ? `${doc.sourceId} · ` : ''}{doc.originalFilename}
                                    {doc.archived ? ' · Older version (original preserved)' : ''}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="py-3 px-3 text-[#4B5563] tabular-nums">
                              <div>{doc.sourceVersionLabel}{doc.isEditable ? ` · r${doc.currentVersionNumber}` : ''}</div>
                              {doc.branches && doc.branches.length > 0 && (
                                <div className="text-[11px] text-[#6B7280] inline-flex items-center gap-1 mt-0.5">
                                  <GitBranch className="w-3 h-3" />
                                  {doc.branches.map((b) => b.name).join(', ')}
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-3 text-right font-mono text-[11px] text-[#6B7280] tabular-nums whitespace-nowrap">
                              {Math.max(1, Math.round(doc.fileSizeBytes / 1024))} KB
                            </td>
                            <td className="py-3 px-4 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-2">
                                {doc.isEditable && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenDocument(doc.id)}
                                    className="px-2.5 py-1 text-[11px] font-medium text-[#8B1E24] border border-[#E8C5C7] bg-[#F9EFF0] rounded-md hover:bg-[#F3DDE0]"
                                  >
                                    Open editor
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void handlePreview(doc)}
                                  title="Preview"
                                  className="p-1.5 text-[#4B5563] hover:text-[#111827] hover:bg-[#EEF0F2] rounded-md"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void apiDownloadBlob(`/api/documents/${doc.id}/download`, doc.originalFilename).catch((e) => onNotify(e.message, 'error'))}
                                  title="Download original encrypted file"
                                  className="p-1.5 text-[#4B5563] hover:text-[#111827] hover:bg-[#EEF0F2] rounded-md"
                                >
                                  <Download className="w-3.5 h-3.5" />
                                </button>
                                {canEdit && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingDoc(doc);
                                      setEditDocTitle(doc.title);
                                      setEditDocFolderId(doc.folderId || '');
                                    }}
                                    className="text-[11px] text-[#4B5563] hover:text-[#111827] hover:underline"
                                  >
                                    Move/Rename
                                  </button>
                                )}
                                {canEdit && isV1Agreement && (
                                  <button
                                    type="button"
                                    onClick={() => void handleReplaceWithV2(doc.id)}
                                    className="px-2 py-1 text-[11px] font-medium text-[#374151] border border-[#D1D5DB] bg-white rounded-md hover:bg-[#F3F4F6]"
                                  >
                                    Import v2 draft
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: TEAM & INVITATIONS */}
      {tab === 'team' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-8 space-y-3">
            <div className="bg-white border border-[#E2E6EA] rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E2E6EA] flex items-center justify-between">
                <h2 className="text-xs font-semibold text-[#111827]">Case members &amp; permissions</h2>
                <span className="text-[11px] text-[#6B7280]">Enforced on server for reads, writes, search &amp; live sync</span>
              </div>
              <div className="divide-y divide-[#EEF0F2]">
                {members.map((m) => (
                  <div key={m.id} className={`px-4 py-3 flex flex-wrap items-center justify-between gap-3 ${m.revokedAt ? 'bg-[#F9FAFB] opacity-75' : ''}`}>
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-semibold text-white shrink-0"
                        style={{ backgroundColor: m.avatarColor }}
                      >
                        {m.userName.split(' ').map((p) => p[0]).join('').slice(0, 2)}
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-[#111827]">
                          {m.userName} {m.userId === currentUser.id ? '(you)' : ''}
                          {m.revokedAt ? <span className="text-[#991B1B] font-normal"> · Removed</span> : ''}
                        </div>
                        <div className="text-[11px] text-[#6B7280]">
                          {m.userEmail} · {m.userFirmName}{m.invited ? ' (invited external)' : ''}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      {isPartner && !m.revokedAt && m.userId !== currentUser.id ? (
                        <>
                          <select
                            aria-label={`Role for ${m.userName}`}
                            value={m.role}
                            onChange={(e) => void handleChangeRole(m.userId, e.target.value as CaseRole)}
                            className="px-2.5 py-1 text-xs border border-[#D1D5DB] rounded-md bg-white"
                          >
                            <option value="partner">Partner (approve &amp; merge)</option>
                            <option value="editor">Editor (branch &amp; edit)</option>
                            <option value="reviewer">Reviewer (comment only)</option>
                          </select>
                          <button
                            type="button"
                            onClick={() => void handleRemoveMember(m.userId, m.userName)}
                            className="px-2.5 py-1 text-xs font-medium text-[#991B1B] border border-[#FECACA] bg-[#FEF2F2] rounded-md hover:bg-[#FEE2E2] inline-flex items-center gap-1"
                          >
                            <UserMinus className="w-3.5 h-3.5" /> Remove
                          </button>
                        </>
                      ) : isPartner && m.revokedAt ? (
                        <button
                          type="button"
                          onClick={() => void handleRestoreMember(m.userId, m.userName)}
                          className="px-2.5 py-1 text-xs font-medium text-[#374151] border border-[#D1D5DB] bg-white rounded-md hover:bg-[#F3F4F6] inline-flex items-center gap-1"
                        >
                          <UserPlus className="w-3.5 h-3.5" /> Restore access
                        </button>
                      ) : (
                        <span className="text-xs text-[#4B5563] font-medium capitalize">{m.role}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <p className="text-[11px] text-[#6B7280] flex items-start gap-1.5 px-1">
              <ShieldAlert className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[#6B7280]" />
              <span>
                Removing a member immediately closes their open WebSockets and rejects all future reads, writes, searches, and offline reconnect saves. Limitation: removing access cannot erase files the user already downloaded before revocation.
              </span>
            </p>
          </div>

          <div className="lg:col-span-4 space-y-4">
            <div className="bg-white border border-[#E2E6EA] rounded-lg p-4">
              <h2 className="text-xs font-semibold text-[#111827] flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-[#8B1E24]" /> Single-use invitation
              </h2>
              {!isPartner ? (
                <p className="mt-2 text-xs text-[#6B7280]">Only partners in this case may issue invitations.</p>
              ) : (
                <form onSubmit={handleCreateInvite} className="mt-3 space-y-3">
                  <div>
                    <label className="block text-[11px] text-[#4B5563] mb-1">Counsel email</label>
                    <input
                      type="email"
                      required
                      value={inviteEmail}
                      onChange={(e) => setInviteEmail(e.target.value)}
                      placeholder="counsel@external.legal"
                      className="w-full px-3 py-1.5 text-xs border border-[#D1D5DB] rounded-md"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[11px] text-[#4B5563] mb-1">Role</label>
                      <select
                        value={inviteRole}
                        onChange={(e) => setInviteRole(e.target.value as CaseRole)}
                        className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded-md bg-white"
                      >
                        <option value="reviewer">Reviewer</option>
                        <option value="editor">Editor</option>
                        <option value="partner">Partner</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#4B5563] mb-1">Expires (min)</label>
                      <input
                        type="number"
                        min={5}
                        max={10080}
                        value={inviteTtl}
                        onChange={(e) => setInviteTtl(Number(e.target.value))}
                        className="w-full px-2.5 py-1.5 text-xs border border-[#D1D5DB] rounded-md tabular-nums"
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    className="w-full py-2 text-xs font-medium bg-[#8B1E24] hover:bg-[#6E151A] text-white rounded-md"
                  >
                    Create expiring link token
                  </button>
                </form>
              )}

              {createdInviteToken && (
                <div className="mt-3 p-2.5 bg-[#F9EFF0] border border-[#E8C5C7] rounded-md text-[11px]">
                  <div className="font-semibold text-[#6E151A] mb-1">Copy now (shown once, single-use):</div>
                  <code className="block break-all font-mono text-[10px] text-[#111827] bg-white p-1.5 rounded border border-[#E8C5C7]">
                    {createdInviteToken}
                  </code>
                </div>
              )}

              {invitations.length > 0 && (
                <div className="mt-4 pt-3 border-t border-[#EEF0F2] space-y-2">
                  <div className="text-[11px] font-medium text-[#6B7280]">Recent invitations</div>
                  {invitations.slice(0, 5).map((inv) => (
                    <div key={inv.id} className="text-[11px] flex items-center justify-between gap-2 text-[#4B5563]">
                      <span className="truncate">{inv.email} · {inv.role}</span>
                      <span className="font-mono text-[10px] shrink-0">
                        {inv.usedAt ? 'Used' : new Date(inv.expiresAt).getTime() < Date.now() ? 'Expired' : 'Active'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: CASE-SCOPED AI CONTEXT RULES */}
      {tab === 'context' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7 space-y-3">
            <div className="bg-white border border-[#E2E6EA] rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E2E6EA] flex items-center justify-between">
                <h2 className="text-xs font-semibold text-[#111827]">Instructions stored for this case only</h2>
                <span className="text-[11px] text-[#6B7280]">Never shared across cases or firms</span>
              </div>
              <div className="divide-y divide-[#EEF0F2]">
                {contexts.length === 0 ? (
                  <div className="p-6 text-xs text-[#6B7280] text-center">No case-specific AI instructions recorded.</div>
                ) : (
                  contexts.map((ctx) => (
                    <div key={ctx.id} className="p-4 space-y-1.5">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="text-xs font-semibold text-[#111827]">{ctx.title}</div>
                          <div className="text-[11px] text-[#6B7280] font-mono">Source: {ctx.sourceRef} · By {ctx.authorName}</div>
                        </div>
                        {canEdit && (
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleToggleContextAllowed(ctx.id, !ctx.allowedForAi)}
                              className={`px-2 py-1 text-[11px] font-medium rounded border ${
                                ctx.allowedForAi
                                  ? 'bg-[#ECFDF5] text-[#065F46] border-[#A7F3D0]'
                                  : 'bg-[#F3F4F6] text-[#4B5563] border-[#D1D5DB]'
                              }`}
                            >
                              {ctx.allowedForAi ? 'Allowed for AI' : 'Blocked from AI'}
                            </button>
                            <button
                              type="button"
                              title="Delete context"
                              onClick={() => void handleDeleteContext(ctx.id)}
                              className="p-1 text-[#6B7280] hover:text-[#991B1B]"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </div>
                      <p className="text-xs text-[#374151] leading-relaxed">{ctx.instruction}</p>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="lg:col-span-5">
            <div className="bg-white border border-[#E2E6EA] rounded-lg p-4">
              <h2 className="text-xs font-semibold text-[#111827] flex items-center gap-1.5">
                <Plus className="w-3.5 h-3.5 text-[#8B1E24]" /> Add case instruction
              </h2>
              {!canEdit ? (
                <p className="mt-2 text-xs text-[#6B7280]">Reviewers can inspect instructions; editors and partners may modify them.</p>
              ) : (
                <form onSubmit={handleAddContext} className="mt-3 space-y-3">
                  <input
                    type="text"
                    required
                    value={ctxTitle}
                    onChange={(e) => setCtxTitle(e.target.value)}
                    placeholder="Short title (e.g. Client liability note)"
                    className="w-full px-3 py-1.5 text-xs border border-[#D1D5DB] rounded-md"
                  />
                  <input
                    type="text"
                    value={ctxSourceRef}
                    onChange={(e) => setCtxSourceRef(e.target.value)}
                    placeholder="Source reference (file & section)"
                    className="w-full px-3 py-1.5 text-xs border border-[#D1D5DB] rounded-md font-mono"
                  />
                  <textarea
                    required
                    rows={3}
                    value={ctxInstruction}
                    onChange={(e) => setCtxInstruction(e.target.value)}
                    placeholder="Drafting guidance scoped strictly to this case..."
                    className="w-full px-3 py-1.5 text-xs border border-[#D1D5DB] rounded-md"
                  />
                  <label className="flex items-center gap-2 text-xs text-[#374151]">
                    <input
                      type="checkbox"
                      checked={ctxAllowed}
                      onChange={(e) => setCtxAllowed(e.target.checked)}
                    />
                    <span>Allow sending this instruction to the AI rewrite service</span>
                  </label>
                  <button
                    type="submit"
                    className="w-full py-2 text-xs font-medium bg-[#8B1E24] hover:bg-[#6E151A] text-white rounded-md"
                  >
                    Save instruction
                  </button>
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: AUDIT ACTIVITY */}
      {tab === 'activity' && (
        <div className="bg-white border border-[#E2E6EA] rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E2E6EA] flex items-center justify-between">
            <h2 className="text-xs font-semibold text-[#111827] flex items-center gap-1.5">
              <History className="w-3.5 h-3.5 text-[#6B7280]" /> Attributable case audit log
            </h2>
            <span className="text-[11px] text-[#6B7280]">Document body text &amp; secrets excluded from operational logs</span>
          </div>
          <div className="divide-y divide-[#EEF0F2]">
            {auditLogs.map((log) => (
              <div key={log.id} className="px-4 py-2.5 flex items-baseline justify-between gap-4 text-xs">
                <div className="min-w-0">
                  <span className="font-semibold text-[#111827]">{log.actorName}</span>{' '}
                  <span className="text-[#4B5563]">{log.summary}</span>
                </div>
                <span className="font-mono text-[10px] text-[#6B7280] shrink-0 tabular-nums">
                  {new Date(log.createdAt).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Document Preview Modal */}
      {previewDoc && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-6">
          <div className="bg-white border border-[#E2E6EA] rounded-xl w-full max-w-4xl max-h-[88vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#E2E6EA] flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-[#111827]">{previewDoc.title}</h3>
                <div className="text-[11px] font-mono text-[#6B7280]">
                  {previewDoc.originalFilename} · {previewDoc.sourceVersionLabel} · SHA-256 {previewDoc.fileSha256.slice(0, 12)}…
                </div>
              </div>
              <button type="button" onClick={closePreview} className="p-1.5 hover:bg-[#F3F4F6] rounded-md">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-auto p-5 bg-[#F6F7F8]">
              {pdfPreviewUrl ? (
                <iframe src={pdfPreviewUrl} title={previewDoc.title} className="w-full h-[65vh] bg-white border border-[#E2E6EA] rounded-lg" />
              ) : (
                <pre className="whitespace-pre-wrap doc-prose text-sm bg-white p-6 border border-[#E2E6EA] rounded-lg leading-relaxed">
                  {previewDoc.extractedText}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Move / Rename Modal */}
      {editingDoc && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-6">
          <form onSubmit={handleSaveDocMeta} className="bg-white border border-[#E2E6EA] rounded-xl w-full max-w-md p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[#111827]">Move or rename document</h3>
              <button type="button" onClick={() => setEditingDoc(null)} className="p-1 hover:bg-[#F3F4F6] rounded">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-xs text-[#4B5563] mb-1">Display title</label>
              <input
                type="text"
                required
                value={editDocTitle}
                onChange={(e) => setEditDocTitle(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-[#D1D5DB] rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs text-[#4B5563] mb-1">Folder inside {activeCase.title}</label>
              <select
                value={editDocFolderId}
                onChange={(e) => setEditDocFolderId(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-[#D1D5DB] rounded-md bg-white"
              >
                <option value="">No folder (case root)</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>{f.name}</option>
                ))}
              </select>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditingDoc(null)} className="px-3.5 py-2 text-xs font-medium border border-[#D1D5DB] rounded-md">
                Cancel
              </button>
              <button type="submit" className="px-3.5 py-2 text-xs font-medium bg-[#8B1E24] text-white rounded-md">
                Save changes
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
