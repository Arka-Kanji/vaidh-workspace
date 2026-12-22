import { useEffect, useState, type FormEvent } from 'react';
import { ArrowRight, KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../api.ts';
import type { CaseRecord, DemoAccount, UserRecord } from '../types.ts';

interface LoginViewProps {
  onLoginSuccess: (payload: { token: string; user: UserRecord; cases: CaseRecord[]; joinCaseId?: string }) => void;
  initialBanner?: string | null;
}

export function LoginView({ onLoginSuccess, initialBanner }: LoginViewProps) {
  const [mode, setMode] = useState<'login' | 'invite'>('login');
  const [accounts, setAccounts] = useState<DemoAccount[]>([]);
  const [demoHint, setDemoHint] = useState('Demo@2026!');
  const [email, setEmail] = useState('maya@mehtarao.example');
  const [password, setPassword] = useState('Demo@2026!');
  const [inviteToken, setInviteToken] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [invitePassword, setInvitePassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    apiFetch<{ accounts: DemoAccount[] }>('/api/auth/demo-directory')
      .then((res) => setAccounts(res.accounts))
      .catch(() => {});
    apiFetch<{ demoPasswordHint?: string }>('/api/demo/status')
      .then((res) => {
        if (res.demoPasswordHint) setDemoHint(res.demoPasswordHint);
      })
      .catch(() => {});
  }, []);

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch<{ token: string; user: UserRecord; cases: CaseRecord[] }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      onLoginSuccess(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setLoading(false);
    }
  }

  async function handleAcceptInvite(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch<{ token: string; user: UserRecord; cases: CaseRecord[]; joinedCaseId: string }>(
        '/api/invitations/accept',
        {
          method: 'POST',
          body: JSON.stringify({ token: inviteToken, name: inviteName, password: invitePassword }),
        }
      );
      onLoginSuccess({ token: res.token, user: res.user, cases: res.cases, joinCaseId: res.joinedCaseId });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not accept invitation.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#F6F7F8] flex items-center justify-center p-6">
      <div className="w-full max-w-5xl bg-white border border-[#E2E6EA] rounded-xl overflow-hidden grid grid-cols-1 lg:grid-cols-12 items-stretch">
        {/* Left editorial brief panel */}
        <div className="lg:col-span-5 bg-[#12161C] text-white p-8 lg:p-10 flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2.5 text-sm font-medium text-white/90">
              <ShieldCheck className="w-4 h-4 text-[#E07A7F]" />
              <span>Vaidh Workspace</span>
            </div>
            <h1 className="mt-8 text-3xl font-semibold tracking-tight leading-tight text-balance">
              Collaborative legal drafting with strict case isolation.
            </h1>
            <p className="mt-4 text-sm leading-relaxed text-white/70">
              Manage firm matters, edit bilingual DOCX agreements, keep comments anchored to exact source versions, review conflicts with three-way merges, and inspect AI proposals before approval.
            </p>
          </div>

          <div className="mt-10 pt-6 border-t border-white/10 space-y-2.5 text-xs text-white/65">
            <div className="flex items-center gap-2">
              <Lock className="w-3.5 h-3.5 text-white/50 shrink-0" />
              <span>Private files encrypted at rest with AES-256-GCM</span>
            </div>
            <div className="flex items-center gap-2">
              <KeyRound className="w-3.5 h-3.5 text-white/50 shrink-0" />
              <span>Demo mode AI ready with zero external API keys</span>
            </div>
          </div>
        </div>

        {/* Right sign-in / invite acceptance form */}
        <div className="lg:col-span-7 p-8 lg:p-10">
          {initialBanner && (
            <div className="mb-5 p-3 bg-[#F9EFF0] border border-[#E8C5C7] rounded-lg text-xs text-[#6E151A]">
              {initialBanner}
            </div>
          )}

          <div className="flex items-center gap-1 p-1 bg-[#F1F3F5] rounded-lg w-fit mb-6">
            <button
              type="button"
              onClick={() => { setMode('login'); setError(null); }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                mode === 'login' ? 'bg-white text-[#111827] shadow-sm' : 'text-[#4B5563] hover:text-[#111827]'
              }`}
            >
              Sign in
            </button>
            <button
              type="button"
              onClick={() => { setMode('invite'); setError(null); }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                mode === 'invite' ? 'bg-white text-[#111827] shadow-sm' : 'text-[#4B5563] hover:text-[#111827]'
              }`}
            >
              Accept invitation
            </button>
          </div>

          {error && (
            <div className="mb-4 p-3 bg-[#FEF2F2] border border-[#FECACA] rounded-lg text-xs text-[#991B1B]">
              {error}
            </div>
          )}

          {mode === 'login' ? (
            <>
              <form onSubmit={handleLogin} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-[#374151] mb-1.5" htmlFor="login-email">
                    Work email
                  </label>
                  <input
                    id="login-email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm border border-[#D1D5DB] rounded-lg bg-white text-[#111827] focus:border-[#8B1E24]"
                    placeholder="name@firm.legal"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#374151] mb-1.5" htmlFor="login-password">
                    Password
                  </label>
                  <input
                    id="login-password"
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm border border-[#D1D5DB] rounded-lg bg-white text-[#111827] focus:border-[#8B1E24]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full py-2.5 px-4 bg-[#8B1E24] hover:bg-[#6E151A] text-white text-sm font-medium rounded-lg transition-colors flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  <span>{loading ? 'Signing in...' : 'Open workspace'}</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </form>

              <div className="mt-8 pt-6 border-t border-[#E2E6EA]">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-xs font-semibold text-[#111827]">Local test accounts</h2>
                  <span className="text-xs text-[#6B7280] font-mono">password: {demoHint}</span>
                </div>
                <div className="divide-y divide-[#EEF0F2] border border-[#E2E6EA] rounded-lg overflow-hidden">
                  {accounts.map((acc) => {
                    const selected = email.toLowerCase() === acc.email.toLowerCase();
                    return (
                      <button
                        key={acc.email}
                        type="button"
                        onClick={() => { setEmail(acc.email); setPassword(demoHint); setError(null); }}
                        className={`w-full px-3.5 py-2.5 text-left flex items-center justify-between gap-3 transition-colors ${
                          selected ? 'bg-[#F9EFF0]' : 'bg-white hover:bg-[#F9FAFB]'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className="w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-semibold text-white shrink-0"
                            style={{ backgroundColor: acc.avatarColor }}
                          >
                            {acc.name.split(' ').map((p) => p[0]).join('').slice(0, 2)}
                          </span>
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-[#111827] truncate">{acc.name}</div>
                            <div className="text-[11px] text-[#6B7280] truncate">
                              {acc.firmName} · {acc.title}
                            </div>
                          </div>
                        </div>
                        <span className="text-[11px] font-mono text-[#6B7280] shrink-0 hidden sm:inline">{acc.email}</span>
                      </button>
                    );
                  })}
                </div>
                <p className="mt-3 text-[11px] text-[#6B7280] leading-relaxed">
                  Tip: Open two separate browser windows or incognito profiles to sign in as Arjun Rao and Nisha Verma simultaneously for real-time editing and offline conflict tests.
                </p>
              </div>
            </>
          ) : (
            <form onSubmit={handleAcceptInvite} className="space-y-4">
              <p className="text-xs text-[#4B5563] leading-relaxed">
                Paste a single-use expiring invitation token created by a partner. Expired or already-used tokens are rejected by the server.
              </p>
              <div>
                <label className="block text-xs font-medium text-[#374151] mb-1.5" htmlFor="inv-token">
                  Invitation token
                </label>
                <input
                  id="inv-token"
                  type="text"
                  required
                  value={inviteToken}
                  onChange={(e) => setInviteToken(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-sm font-mono border border-[#D1D5DB] rounded-lg"
                  placeholder="Paste single-use token..."
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[#374151] mb-1.5" htmlFor="inv-name">
                    Full name (new users)
                  </label>
                  <input
                    id="inv-name"
                    type="text"
                    value={inviteName}
                    onChange={(e) => setInviteName(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm border border-[#D1D5DB] rounded-lg"
                    placeholder="Counsel name"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#374151] mb-1.5" htmlFor="inv-pass">
                    Password (min 6 chars)
                  </label>
                  <input
                    id="inv-pass"
                    type="password"
                    value={invitePassword}
                    onChange={(e) => setInvitePassword(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm border border-[#D1D5DB] rounded-lg"
                    placeholder="Choose password"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 px-4 bg-[#8B1E24] hover:bg-[#6E151A] text-white text-sm font-medium rounded-lg transition-colors"
              >
                {loading ? 'Verifying token...' : 'Accept invitation & enter case'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
