import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Briefcase,
  FolderOpen,
  Lock,
  LogOut,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { apiFetch, getAuthToken, setAuthToken } from './api.ts';
import { CaseVaultView } from './components/CaseVaultView.tsx';
import { DocumentEditor } from './components/DocumentEditor.tsx';
import { LoginView } from './components/LoginView.tsx';
import type {
  CaseOverviewPayload,
  CaseRecord,
  DocumentWorkspacePayload,
  PresenceUser,
  UserRecord,
} from './types.ts';

interface ToastMessage {
  id: number;
  text: string;
  tone: 'info' | 'error' | 'success';
}

export default function App() {
  const [user, setUser] = useState<UserRecord | null>(null);
  const [cases, setCases] = useState<CaseRecord[]>([]);
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [caseOverview, setCaseOverview] = useState<CaseOverviewPayload | null>(null);

  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [activeBranchId, setActiveBranchId] = useState<string>('');
  const [docWorkspace, setDocWorkspace] = useState<DocumentWorkspacePayload | null>(null);

  const [liveAiConfigured, setLiveAiConfigured] = useState(false);
  const [loginBanner, setLoginBanner] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  // Real-time WebSocket state
  const wsRef = useRef<WebSocket | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [isOfflineSimulated, setIsOfflineSimulated] = useState(false);
  const [presenceUsers, setPresenceUsers] = useState<PresenceUser[]>([]);
  const [lastSyncLatencyMs, setLastSyncLatencyMs] = useState<number | null>(null);
  const [revokedBanner, setRevokedBanner] = useState<string | null>(null);

  const notify = useCallback((text: string, tone: 'info' | 'error' | 'success' = 'info') => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev.slice(-3), { id, text, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5200);
  }, []);

  useEffect(() => {
    apiFetch<{ liveAiConfigured: boolean }>('/api/demo/status')
      .then((res) => setLiveAiConfigured(res.liveAiConfigured))
      .catch(() => {});
  }, []);

  const loadCaseOverview = useCallback(async (caseId: string) => {
    try {
      const data = await apiFetch<CaseOverviewPayload>(`/api/cases/${caseId}`);
      setCaseOverview(data);
      setRevokedBanner(null);
    } catch (err: unknown) {
      const apiErr = err as { status?: number; message?: string };
      if (apiErr.status === 403) {
        setRevokedBanner('Your access to this case has been removed.');
        setCaseOverview(null);
      } else {
        notify(apiErr.message || 'Could not load case.', 'error');
      }
    }
  }, [notify]);

  const loadDocWorkspace = useCallback(async (docId: string, preferredBranchId?: string) => {
    try {
      const data = await apiFetch<DocumentWorkspacePayload>(`/api/documents/${docId}/workspace`);
      setDocWorkspace(data);
      setSelectedDocId(docId);
      setRevokedBanner(null);
      setActiveBranchId((prev) => {
        if (preferredBranchId && data.branches.some((b) => b.id === preferredBranchId)) return preferredBranchId;
        if (prev && data.branches.some((b) => b.id === prev)) return prev;
        return data.branches.find((b) => b.isMain)?.id || data.branches[0]?.id || '';
      });
    } catch (err: unknown) {
      const apiErr = err as { status?: number; message?: string };
      if (apiErr.status === 403) {
        setRevokedBanner(apiErr.message || 'Access revoked. Any unsent text was NOT saved.');
        notify('Access revoked by server.', 'error');
      } else {
        notify(apiErr.message || 'Could not open document.', 'error');
      }
    }
  }, [notify]);

  // Connect & maintain WebSocket (when authenticated and NOT simulating offline!)
  useEffect(() => {
    const token = getAuthToken();
    if (!user || !token || isOfflineSimulated) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setWsConnected(false);
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    wsRef.current = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token }));
    };

    ws.onmessage = (event) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (msg.type === 'auth:ok') {
        setWsConnected(true);
        if (selectedCaseId && selectedDocId && activeBranchId) {
          ws.send(JSON.stringify({ type: 'subscribe', caseId: selectedCaseId, documentId: selectedDocId, branchId: activeBranchId }));
        } else if (selectedCaseId) {
          ws.send(JSON.stringify({ type: 'subscribe', caseId: selectedCaseId, documentId: '', branchId: '' }));
        }
      } else if (msg.type === 'presence:update') {
        setPresenceUsers((msg.users as PresenceUser[]) || []);
      } else if (msg.type === 'revision:saved') {
        const sentAt = Number(msg.clientSentAt || 0);
        if (sentAt > 0) {
          setLastSyncLatencyMs(Math.max(1, Date.now() - sentAt));
        }
        if (selectedDocId && String(msg.documentId) === selectedDocId) {
          void loadDocWorkspace(selectedDocId, activeBranchId);
        }
      } else if (msg.type === 'comment:updated' || msg.type === 'review:updated' || msg.type === 'ai:updated') {
        if (selectedDocId && String(msg.documentId) === selectedDocId) {
          void loadDocWorkspace(selectedDocId, activeBranchId);
        }
        if (selectedCaseId && String(msg.caseId) === selectedCaseId) {
          void loadCaseOverview(selectedCaseId);
        }
      } else if (msg.type === 'case:updated' || msg.type === 'member:role_changed') {
        if (selectedCaseId && String(msg.caseId) === selectedCaseId) {
          void loadCaseOverview(selectedCaseId);
        }
        if (selectedDocId) {
          void loadDocWorkspace(selectedDocId, activeBranchId);
        }
      } else if (msg.type === 'access:revoked') {
        const reason = String(msg.reason || 'Your access to this case has been removed. Unsent edits were NOT saved.');
        setRevokedBanner(reason);
        setPresenceUsers([]);
        notify(reason, 'error');
        // Refresh accessible case list
        apiFetch<{ cases: CaseRecord[] }>('/api/cases')
          .then((res) => setCases(res.cases))
          .catch(() => {});
      } else if (msg.type === 'workspace:reset') {
        handleLogout('Workspace was reset to its clean seed state. Please sign in again.');
      }
    };

    ws.onclose = () => {
      setWsConnected(false);
    };

    return () => {
      ws.close();
      wsRef.current = null;
      setWsConnected(false);
    };
  }, [user, isOfflineSimulated]); // eslint-disable-line react-hooks/exhaustive-deps

  // Re-subscribe when room changes
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !selectedCaseId) return;
    ws.send(
      JSON.stringify({
        type: 'subscribe',
        caseId: selectedCaseId,
        documentId: selectedDocId || '',
        branchId: activeBranchId || '',
      })
    );
  }, [selectedCaseId, selectedDocId, activeBranchId, wsConnected]);

  function handleClauseFocus(clauseId: string | null) {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'cursor:clause', clauseId }));
    }
  }

  function handleLoginSuccess(payload: { token: string; user: UserRecord; cases: CaseRecord[]; joinCaseId?: string }) {
    setAuthToken(payload.token);
    setUser(payload.user);
    setCases(payload.cases);
    setLoginBanner(null);
    setRevokedBanner(null);
    setIsOfflineSimulated(false);
    const firstCase = payload.joinCaseId || payload.cases[0]?.id || null;
    setSelectedCaseId(firstCase);
    setSelectedDocId(null);
    setDocWorkspace(null);
    if (firstCase) void loadCaseOverview(firstCase);
  }

  async function handleLogout(banner?: string) {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore logout error if token already revoked
    }
    setAuthToken(null);
    setUser(null);
    setCases([]);
    setSelectedCaseId(null);
    setCaseOverview(null);
    setSelectedDocId(null);
    setDocWorkspace(null);
    setPresenceUsers([]);
    setRevokedBanner(null);
    if (banner) setLoginBanner(banner);
  }

  async function handleResetDemo() {
    try {
      await apiFetch('/api/demo/reset', { method: 'POST' });
      await handleLogout('Workspace reset cleanly to initial seeded firms, cases, documents, and permissions.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Reset failed.', 'error');
    }
  }

  if (!user) {
    return <LoginView onLoginSuccess={handleLoginSuccess} initialBanner={loginBanner} />;
  }

  return (
    <div className="min-h-screen flex bg-[#F6F7F8] text-[#111827]">
      {/* Left Sidebar (Firm & Case Switcher) */}
      <aside className="w-64 shrink-0 bg-white border-r border-[#E2E6EA] flex flex-col">
        <div className="h-[57px] px-5 border-b border-[#E2E6EA] flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-[#8B1E24] shrink-0" />
          <span className="text-sm font-semibold tracking-tight text-[#111827] whitespace-nowrap">Vaidh Workspace</span>
        </div>

        <div className="flex-1 overflow-auto p-3 space-y-5">
          <div>
            <div className="px-2 mb-1.5 text-[11px] font-medium text-[#6B7280] flex items-center gap-1.5">
              <Briefcase className="w-3 h-3" /> Your firm &amp; cases
            </div>
            <div className="space-y-1">
              {cases.map((c) => {
                const active = c.id === selectedCaseId;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      setSelectedCaseId(c.id);
                      setSelectedDocId(null);
                      setDocWorkspace(null);
                      void loadCaseOverview(c.id);
                    }}
                    className={`w-full text-left px-2.5 py-2 rounded-lg transition-colors ${
                      active ? 'bg-[#F9EFF0] text-[#6E151A]' : 'hover:bg-[#F3F4F6] text-[#374151]'
                    }`}
                  >
                    <div className="text-xs font-semibold flex items-center justify-between gap-1">
                      <span className="truncate">{c.clientName}</span>
                      {c.restricted && <Lock className="w-3 h-3 shrink-0 opacity-75" />}
                    </div>
                    <div className="text-[11px] opacity-80 truncate">{c.title}</div>
                    <div className="text-[10px] font-mono opacity-65 mt-0.5">
                      {c.firmName} · {c.role}
                    </div>
                  </button>
                );
              })}
              {cases.length === 0 && (
                <div className="px-2 py-3 text-xs text-[#6B7280]">No active cases assigned.</div>
              )}
            </div>
          </div>

          {caseOverview && caseOverview.documents.length > 0 && (
            <div>
              <div className="px-2 mb-1.5 text-[11px] font-medium text-[#6B7280] flex items-center gap-1.5">
                <FolderOpen className="w-3 h-3" /> Quick open
              </div>
              <div className="space-y-0.5">
                {caseOverview.documents
                  .filter((d) => d.isEditable)
                  .slice(0, 5)
                  .map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => void loadDocWorkspace(d.id)}
                      className={`w-full text-left px-2.5 py-1.5 rounded-md text-xs truncate transition-colors ${
                        selectedDocId === d.id ? 'bg-[#EAECEF] font-medium text-[#111827]' : 'text-[#4B5563] hover:bg-[#F3F4F6]'
                      }`}
                    >
                      {d.originalFilename}
                    </button>
                  ))}
              </div>
            </div>
          )}
        </div>

        {/* User footer */}
        <div className="p-3 border-t border-[#E2E6EA] space-y-2">
          <div className="flex items-center gap-2.5 px-1">
            <span
              className="w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-semibold text-white shrink-0"
              style={{ backgroundColor: user.avatarColor }}
            >
              {user.name.split(' ').map((p) => p[0]).join('').slice(0, 2)}
            </span>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[#111827] truncate">{user.name}</div>
              <div className="text-[10px] text-[#6B7280] truncate">{user.firmName}</div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {user.email === 'maya@mehtarao.example' && (
              <button
                type="button"
                onClick={() => void handleResetDemo()}
                title="Reset database & encrypted files to initial seed state"
                className="flex-1 py-1.5 px-2 text-[11px] font-medium text-[#4B5563] border border-[#E2E6EA] rounded-md hover:bg-[#F3F4F6] inline-flex items-center justify-center gap-1"
              >
                <RotateCcw className="w-3 h-3" /> Reset seed
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="flex-1 py-1.5 px-2 text-[11px] font-medium text-[#4B5563] border border-[#E2E6EA] rounded-md hover:bg-[#F3F4F6] inline-flex items-center justify-center gap-1"
            >
              <LogOut className="w-3 h-3" /> Sign out
            </button>
          </div>
        </div>
      </aside>

      {/* Main Viewport */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract: Breadcrumb on left, clean single-line status/action on right */}
        <header className="h-[57px] px-6 bg-white border-b border-[#E2E6EA] flex items-center justify-between gap-6 shrink-0">
          <div className="flex items-center gap-2 text-xs text-[#6B7280] min-w-0 truncate">
            <span>{caseOverview?.case.firmName || user.firmName}</span>
            {caseOverview && (
              <>
                <span>/</span>
                <span className="truncate">{caseOverview.case.clientName}</span>
                <span>/</span>
                <button
                  type="button"
                  onClick={() => { setSelectedDocId(null); setDocWorkspace(null); }}
                  className="text-[#111827] font-medium hover:text-[#8B1E24] truncate"
                >
                  {caseOverview.case.title}
                </button>
              </>
            )}
            {docWorkspace && (
              <>
                <span>/</span>
                <span className="font-mono text-[#111827] truncate">{docWorkspace.document.originalFilename}</span>
              </>
            )}
          </div>

          <div className="flex items-center gap-3 shrink-0 text-xs">
            <span className="text-[11px] font-mono text-[#6B7280] whitespace-nowrap">
              {isOfflineSimulated ? 'Offline mode' : wsConnected ? 'Live sync active' : 'Reconnecting'}
            </span>
          </div>
        </header>

        <main className="flex-1 min-h-0 overflow-auto">
          {docWorkspace ? (
            <DocumentEditor
              workspace={docWorkspace}
              currentUser={user}
              activeBranchId={activeBranchId}
              onSelectBranch={(brId) => setActiveBranchId(brId)}
              onBackToCase={() => {
                setSelectedDocId(null);
                setDocWorkspace(null);
                if (selectedCaseId) void loadCaseOverview(selectedCaseId);
              }}
              onOpenOtherDoc={(otherId) => void loadDocWorkspace(otherId)}
              onRefreshWorkspace={async () => {
                if (selectedDocId) await loadDocWorkspace(selectedDocId, activeBranchId);
                if (selectedCaseId) await loadCaseOverview(selectedCaseId);
              }}
              presenceUsers={presenceUsers}
              lastSyncLatencyMs={lastSyncLatencyMs}
              wsConnected={wsConnected}
              onClauseFocus={handleClauseFocus}
              onNotify={notify}
              liveAiConfigured={liveAiConfigured}
              revokedBanner={revokedBanner}
              isOfflineSimulated={isOfflineSimulated}
              onToggleOffline={() => {
                setIsOfflineSimulated((prev) => {
                  const next = !prev;
                  notify(
                    next
                      ? 'Disconnected from server. Edits stay safely in this tab until you reconnect.'
                      : 'Reconnecting to server. Checking access and pending edits...',
                    'info'
                  );
                  return next;
                });
              }}
            />
          ) : caseOverview ? (
            <CaseVaultView
              overview={caseOverview}
              currentUser={user}
              onRefresh={() => {
                if (selectedCaseId) void loadCaseOverview(selectedCaseId);
              }}
              onOpenDocument={(docId, brId) => void loadDocWorkspace(docId, brId)}
              onNotify={notify}
            />
          ) : (
            <div className="h-full flex items-center justify-center p-10 text-sm text-[#6B7280]">
              {revokedBanner || 'Select an accessible case from the sidebar to begin.'}
            </div>
          )}
        </main>
      </div>

      {/* Subtle Toast Notifications */}
      <div className="fixed bottom-4 right-4 z-50 space-y-2 max-w-sm">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`px-4 py-2.5 rounded-lg border text-xs shadow-sm flex items-start justify-between gap-3 ${
              t.tone === 'error'
                ? 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
                : t.tone === 'success'
                ? 'bg-[#ECFDF5] border-[#A7F3D0] text-[#065F46]'
                : 'bg-white border-[#E2E6EA] text-[#111827]'
            }`}
          >
            <span className="leading-snug">{t.text}</span>
            <button
              type="button"
              onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
              className="opacity-60 hover:opacity-100 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
