import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from './api.js';

type PlanId = 'sandbox' | 'starter' | 'growth';
type TeamRole = 'owner' | 'developer' | 'viewer';
type TabId = 'usage' | 'keys' | 'playground' | 'webhooks' | 'team' | 'audit';

interface MeResponse {
  user: { id: string; email: string; name: string; email_verified: boolean };
  account: { id: string; name: string; plan: PlanId };
  role: TeamRole;
}

interface ApiKeyRow {
  id: string;
  name: string;
  mode: 'live' | 'test';
  prefix: string;
  scopes: string[];
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  rotated_from_key_id: string | null;
  created_at: string;
}

interface UsagePayload {
  summary: {
    account_id: string;
    plan: PlanId;
    period_start: string;
    period_end: string;
    monthly_allowance: number;
    credits_used: number;
    credits_remaining: number;
    overage_credits: number;
    beyond_allowance: string;
    parallel_limit: number;
    active_generations: number;
    rate_limits: {
      requests_per_hour: number;
      requests_per_day: number;
      hour_remaining: number;
      day_remaining: number;
    };
  };
  by_key: Array<{
    api_key_id: string | null;
    key_prefix: string | null;
    key_name: string | null;
    key_mode: string;
    credits_used: number;
    overage_credits: number;
    generation_count: number;
  }>;
  by_day: Array<{
    day: string;
    credits_used: number;
    overage_credits: number;
    test_generations: number;
  }>;
  recent_entries: Array<{
    id: string;
    entry_type: string;
    credits_delta: number;
    overage_delta: number;
    license: string;
    key_mode: string;
    generation_id: string | null;
    description: string;
    created_at: string;
  }>;
  reconciliation: {
    billing_period_credits: number;
    ledger_sum_credits: number;
    balanced: boolean;
  };
}

interface GenerationJob {
  id: string;
  status: string;
  mode: string;
  prompt: string;
  duration_sec: number;
  license: string;
  credits_charged: number;
  model: string | null;
  output?: { audio_url: string; expires_at: string; duration_sec: number; format: string };
  error?: { code: string; message: string };
  created_at: string;
}

const ALL_SCOPES = [
  'generations:write',
  'generations:read',
  'usage:read',
  'webhooks:write',
  'webhooks:read',
];

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<TabId>('usage');
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [globalInfo, setGlobalInfo] = useState<string | null>(null);

  // Auth states
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [accountName, setAccountName] = useState('');
  const [verifyTokenInput, setVerifyTokenInput] = useState('');
  const [pendingVerifyUrl, setPendingVerifyUrl] = useState<string | null>(null);

  // Data states
  const [usage, setUsage] = useState<UsagePayload | null>(null);
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [jobs, setJobs] = useState<GenerationJob[]>([]);
  const [webhooks, setWebhooks] = useState<{
    endpoints: Array<{ id: string; url: string; events: string[]; active: boolean; created_at: string }>;
    deliveries: Array<{
      id: string;
      webhook_endpoint_id: string;
      generation_id: string;
      event_type: string;
      status: string;
      attempt_count: number;
      last_status_code: number | null;
      last_error: string | null;
      created_at: string;
    }>;
  }>({ endpoints: [], deliveries: [] });
  const [team, setTeam] = useState<
    Array<{ user_id: string; email: string; name: string; role: TeamRole; email_verified_at: string | null }>
  >([]);
  const [auditLogs, setAuditLogs] = useState<
    Array<{
      id: string;
      actor_email: string | null;
      action: string;
      target_type: string;
      target_id: string;
      metadata: Record<string, unknown>;
      created_at: string;
    }>
  >([]);

  // Key creation / reveal modal
  const [newKeyName, setNewKeyName] = useState('Default Key');
  const [newKeyMode, setNewKeyMode] = useState<'test' | 'live'>('test');
  const [newKeyScopes, setNewKeyScopes] = useState<string[]>([...ALL_SCOPES]);
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);

  // Playground states
  const [playgroundKey, setPlaygroundKey] = useState('');
  const [prompt, setPrompt] = useState('uplifting acoustic pop for a travel vlog, warm guitars');
  const [durationSec, setDurationSec] = useState(30);
  const [license, setLicense] = useState<'royalty_free' | 'sync' | 'full_ownership'>('royalty_free');

  // Webhook creation
  const [webhookUrl, setWebhookUrl] = useState('');
  const [revealedWhSecret, setRevealedWhSecret] = useState<string | null>(null);

  // Team invite
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteRole, setInviteRole] = useState<TeamRole>('developer');

  // Admin Plan Change
  const [adminSecret, setAdminSecret] = useState('dev-admin-secret-change-in-production');
  const [targetPlan, setTargetPlan] = useState<PlanId>('starter');

  const refreshMe = useCallback(async () => {
    try {
      const data = await apiFetch<MeResponse>('/auth/me');
      setMe(data);
      setTargetPlan(data.account.plan);
    } catch {
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshDashboardData = useCallback(async () => {
    if (!me) return;
    try {
      const [u, k, g, w, t, a] = await Promise.all([
        apiFetch<UsagePayload>('/dashboard-api/usage'),
        apiFetch<{ keys: ApiKeyRow[] }>('/dashboard-api/keys'),
        apiFetch<{ jobs: GenerationJob[] }>('/dashboard-api/generations'),
        apiFetch<{ endpoints: typeof webhooks.endpoints; deliveries: typeof webhooks.deliveries }>(
          '/dashboard-api/webhooks',
        ),
        apiFetch<{ members: typeof team }>('/dashboard-api/team'),
        apiFetch<{ logs: typeof auditLogs }>('/dashboard-api/audit-logs'),
      ]);
      setUsage(u);
      setKeys(k.keys);
      setJobs(g.jobs);
      setWebhooks(w);
      setTeam(t.members);
      setAuditLogs(a.logs);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Failed to load dashboard');
    }
  }, [me]);

  useEffect(() => {
    refreshMe();
  }, [refreshMe]);

  useEffect(() => {
    if (me) {
      refreshDashboardData();
    }
  }, [me, refreshDashboardData]);

  async function handleSignup(e: React.FormEvent) {
    e.preventDefault();
    setGlobalError(null);
    setGlobalInfo(null);
    try {
      const res = await apiFetch<{
        message: string;
        verification_url?: string;
        verification_token?: string;
      }>('/auth/signup', {
        method: 'POST',
        body: JSON.stringify({ email, password, name, account_name: accountName || undefined }),
      });
      setGlobalInfo(res.message);
      if (res.verification_token) {
        setVerifyTokenInput(res.verification_token);
        setPendingVerifyUrl(res.verification_url ?? null);
      }
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Signup failed');
    }
  }

  async function handleVerifyEmail() {
    setGlobalError(null);
    try {
      await apiFetch('/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ token: verifyTokenInput.trim() }),
      });
      setGlobalInfo('Email verified! You can now log in.');
      setPendingVerifyUrl(null);
      setAuthMode('login');
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Verification failed');
    }
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setGlobalError(null);
    setGlobalInfo(null);
    try {
      await apiFetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      await refreshMe();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Login failed');
    }
  }

  async function handleLogout() {
    await apiFetch('/auth/logout', { method: 'POST' });
    setMe(null);
    setUsage(null);
  }

  async function handleCreateKey(e: React.FormEvent) {
    e.preventDefault();
    setGlobalError(null);
    try {
      const res = await apiFetch<{ key: ApiKeyRow; secret: string }>('/dashboard-api/keys', {
        method: 'POST',
        body: JSON.stringify({ name: newKeyName, mode: newKeyMode, scopes: newKeyScopes }),
      });
      setRevealedSecret(res.secret);
      setPlaygroundKey(res.secret);
      await refreshDashboardData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Failed to create API key');
    }
  }

  async function handleRotateKey(id: string) {
    setGlobalError(null);
    try {
      const res = await apiFetch<{ key: ApiKeyRow; secret: string }>(
        `/dashboard-api/keys/${id}/rotate`,
        {
          method: 'POST',
          body: JSON.stringify({ grace_period_seconds: 86400 }),
        },
      );
      setRevealedSecret(res.secret);
      setPlaygroundKey(res.secret);
      setGlobalInfo('Key rotated with a 24h zero-downtime grace period on the previous key.');
      await refreshDashboardData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Rotate failed');
    }
  }

  async function handleRevokeKey(id: string) {
    setGlobalError(null);
    try {
      await apiFetch(`/dashboard-api/keys/${id}`, { method: 'DELETE' });
      setGlobalInfo('Key revoked immediately.');
      await refreshDashboardData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Revoke failed');
    }
  }

  async function handleGenerateFromPlayground(e: React.FormEvent) {
    e.preventDefault();
    setGlobalError(null);
    setGlobalInfo(null);
    try {
      const job = await apiFetch<GenerationJob>('/v1/generations', {
        method: 'POST',
        headers: { Authorization: `Bearer ${playgroundKey.trim()}` },
        body: JSON.stringify({
          prompt,
          duration_sec: Number(durationSec),
          license,
          instrumental: true,
        }),
      });
      setGlobalInfo(`Queued job ${job.id} (${job.mode} mode, ${job.credits_charged} credits).`);
      await refreshDashboardData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Generation request failed');
    }
  }

  async function handleCreateWebhook(e: React.FormEvent) {
    e.preventDefault();
    setGlobalError(null);
    try {
      const res = await apiFetch<{ secret: string }>('/dashboard-api/webhooks', {
        method: 'POST',
        body: JSON.stringify({ url: webhookUrl }),
      });
      setRevealedWhSecret(res.secret);
      setWebhookUrl('');
      await refreshDashboardData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Failed to create webhook');
    }
  }

  async function handleDeleteWebhook(id: string) {
    setGlobalError(null);
    try {
      await apiFetch(`/dashboard-api/webhooks/${id}`, { method: 'DELETE' });
      await refreshDashboardData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Delete failed');
    }
  }

  async function handleInviteMember(e: React.FormEvent) {
    e.preventDefault();
    setGlobalError(null);
    try {
      const res = await apiFetch<{ verification_token?: string; temporary_password?: string }>(
        '/dashboard-api/team/invite',
        {
          method: 'POST',
          body: JSON.stringify({ email: inviteEmail, name: inviteName, role: inviteRole }),
        },
      );
      setGlobalInfo(
        res.verification_token
          ? `Member invited. Dev token: ${res.verification_token} | Temp password: ${res.temporary_password}`
          : 'Existing user added to workspace.',
      );
      setInviteEmail('');
      setInviteName('');
      await refreshDashboardData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Invite failed');
    }
  }

  async function handleChangePlan() {
    if (!me) return;
    setGlobalError(null);
    try {
      await apiFetch(`/admin/accounts/${me.account.id}/plan`, {
        method: 'POST',
        headers: { 'X-Admin-Secret': adminSecret },
        body: JSON.stringify({ plan: targetPlan }),
      });
      setGlobalInfo(`Plan changed to ${targetPlan.toUpperCase()} without deploy.`);
      await refreshMe();
      await refreshDashboardData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Plan change failed');
    }
  }

  if (loading) {
    return <div className="auth-wrap">Loading Soundverse Console...</div>;
  }

  if (!me) {
    return (
      <div className="auth-wrap">
        <div className="card auth-card">
          <h2 style={{ marginTop: 0 }}>Soundverse Enterprise API</h2>
          <p className="muted">Self-serve developer console for AI music generation.</p>

          <div className="tabs" style={{ marginTop: 16 }}>
            <button
              className={`tab ${authMode === 'login' ? 'active' : ''}`}
              onClick={() => setAuthMode('login')}
            >
              Log In
            </button>
            <button
              className={`tab ${authMode === 'signup' ? 'active' : ''}`}
              onClick={() => setAuthMode('signup')}
            >
              Sign Up
            </button>
          </div>

          {globalError && <div className="alert error">{globalError}</div>}
          {globalInfo && <div className="alert info">{globalInfo}</div>}

          {authMode === 'login' ? (
            <form onSubmit={handleLogin}>
              <div className="field">
                <label>Email</label>
                <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>
              <div className="field">
                <label>Password</label>
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <button type="submit" style={{ width: '100%' }}>
                Log In
              </button>
            </form>
          ) : (
            <form onSubmit={handleSignup}>
              <div className="field">
                <label>Full Name</label>
                <input required value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="field">
                <label>Organization / Account Name</label>
                <input
                  placeholder="Acme Audio Labs"
                  value={accountName}
                  onChange={(e) => setAccountName(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Email</label>
                <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>
              <div className="field">
                <label>Password (min 8 chars)</label>
                <input
                  type="password"
                  required
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <button type="submit" style={{ width: '100%' }}>
                Create Developer Account
              </button>
            </form>
          )}

          {(pendingVerifyUrl || authMode === 'signup') && (
            <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
              <label>Email Verification Token (from server log)</label>
              <div className="row">
                <input
                  placeholder="Paste verification token"
                  value={verifyTokenInput}
                  onChange={(e) => setVerifyTokenInput(e.target.value)}
                />
                <button type="button" className="secondary" onClick={handleVerifyEmail}>
                  Verify
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const canManageKeys = me.role === 'owner' || me.role === 'developer';
  const isOwner = me.role === 'owner';
  const pctUsed =
    usage && usage.summary.monthly_allowance > 0
      ? Math.min(100, (usage.summary.credits_used / usage.summary.monthly_allowance) * 100)
      : 0;

  return (
    <div>
      <header className="topbar">
        <div className="brand">
          <span>Soundverse Enterprise API</span>
          <span className="badge test">{me.account.plan.toUpperCase()}</span>
          <span className={`badge ${me.role}`}>{me.role}</span>
        </div>
        <div className="row">
          <span className="muted">
            {me.account.name} (<code>{me.account.id}</code>)
          </span>
          <a href="/docs" target="_blank" rel="noreferrer">
            API Docs
          </a>
          <button className="secondary" onClick={refreshDashboardData}>
            Refresh
          </button>
          <button className="secondary" onClick={handleLogout}>
            Log Out
          </button>
        </div>
      </header>

      <main className="container">
        {globalError && <div className="alert error">{globalError}</div>}
        {globalInfo && <div className="alert success">{globalInfo}</div>}

        {revealedSecret && (
          <div className="alert info">
            <strong>Save this API secret now — it will never be shown again:</strong>
            <div className="row" style={{ marginTop: 8 }}>
              <code>{revealedSecret}</code>
              <button
                className="secondary"
                onClick={() => navigator.clipboard?.writeText(revealedSecret)}
              >
                Copy
              </button>
              <button className="secondary" onClick={() => setRevealedSecret(null)}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        <div className="tabs">
          {(['usage', 'keys', 'playground', 'webhooks', 'team', 'audit'] as TabId[]).map((t) => (
            <button
              key={t}
              className={`tab ${tab === t ? 'active' : ''}`}
              onClick={() => setTab(t)}
            >
              {t === 'usage' && 'Usage & Plan'}
              {t === 'keys' && 'API Keys'}
              {t === 'playground' && 'Playground & Jobs'}
              {t === 'webhooks' && 'Webhooks'}
              {t === 'team' && 'Team & Roles'}
              {t === 'audit' && 'Audit Log'}
            </button>
          ))}
        </div>

        {tab === 'usage' && usage && (
          <div className="grid" style={{ gap: 20 }}>
            <div className="grid grid-4">
              <div className="card">
                <div className="stat-label">Credits Used</div>
                <div className="stat-value">
                  {usage.summary.credits_used} / {usage.summary.monthly_allowance}
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${pctUsed}%` }} />
                </div>
              </div>
              <div className="card">
                <div className="stat-label">Credits Remaining</div>
                <div className="stat-value">{usage.summary.credits_remaining}</div>
                <div className="muted">
                  Overage: {usage.summary.overage_credits} ({usage.summary.beyond_allowance})
                </div>
              </div>
              <div className="card">
                <div className="stat-label">Parallel Generations</div>
                <div className="stat-value">
                  {usage.summary.active_generations} / {usage.summary.parallel_limit}
                </div>
                <div className="muted">Account-wide active jobs</div>
              </div>
              <div className="card">
                <div className="stat-label">Rate Limit Remaining</div>
                <div className="stat-value">
                  {usage.summary.rate_limits.hour_remaining} / hr
                </div>
                <div className="muted">
                  {usage.summary.rate_limits.day_remaining} / {usage.summary.rate_limits.requests_per_day} day
                </div>
              </div>
            </div>

            <div className="card">
              <div className="row between">
                <div>
                  <h3 style={{ margin: 0 }}>Admin Plan Switcher (No Deploy)</h3>
                  <p className="muted" style={{ margin: '4px 0 0' }}>
                    Change plan immediately using admin secret (supports mid-month upgrades/downgrades).
                  </p>
                </div>
                <span className="badge live">
                  Ledger Reconciled: {usage.reconciliation.balanced ? 'YES' : 'MISMATCH'}
                </span>
              </div>
              <div className="row" style={{ marginTop: 12 }}>
                <select
                  style={{ width: 180 }}
                  value={targetPlan}
                  onChange={(e) => setTargetPlan(e.target.value as PlanId)}
                >
                  <option value="sandbox">Sandbox (0 live)</option>
                  <option value="starter">Starter (200 / hard stop)</option>
                  <option value="growth">Growth (2000 / overage)</option>
                </select>
                <input
                  style={{ width: 290 }}
                  type="password"
                  placeholder="X-Admin-Secret"
                  value={adminSecret}
                  onChange={(e) => setAdminSecret(e.target.value)}
                />
                <button onClick={handleChangePlan}>Apply Plan</button>
              </div>
            </div>

            <div className="grid grid-2">
              <div className="card">
                <h3 style={{ marginTop: 0 }}>Usage Per Key</h3>
                <table>
                  <thead>
                    <tr>
                      <th>Key</th>
                      <th>Mode</th>
                      <th>Jobs</th>
                      <th>Net Credits</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.by_key.length === 0 && (
                      <tr>
                        <td colSpan={4} className="muted">
                          No usage recorded in this billing period yet.
                        </td>
                      </tr>
                    )}
                    {usage.by_key.map((row, idx) => (
                      <tr key={idx}>
                        <td>
                          {row.key_name || 'Deleted key'}{' '}
                          {row.key_prefix && <code>{row.key_prefix}...</code>}
                        </td>
                        <td>
                          <span className={`badge ${row.key_mode}`}>{row.key_mode}</span>
                        </td>
                        <td>{row.generation_count}</td>
                        <td>{row.credits_used}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="card">
                <h3 style={{ marginTop: 0 }}>Usage Per Day (UTC)</h3>
                <table>
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Live Credits</th>
                      <th>Overage</th>
                      <th>Test Jobs</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.by_day.length === 0 && (
                      <tr>
                        <td colSpan={4} className="muted">
                          No daily usage yet.
                        </td>
                      </tr>
                    )}
                    {usage.by_day.map((row) => (
                      <tr key={row.day}>
                        <td>{row.day}</td>
                        <td>{row.credits_used}</td>
                        <td>{row.overage_credits}</td>
                        <td>{row.test_generations}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card">
              <h3 style={{ marginTop: 0 }}>Append-Only Usage Ledger</h3>
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Type</th>
                    <th>Mode</th>
                    <th>License</th>
                    <th>Delta</th>
                    <th>Description</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.recent_entries.map((e) => (
                    <tr key={e.id}>
                      <td className="muted">{new Date(e.created_at).toLocaleString()}</td>
                      <td>
                        <span className="badge">{e.entry_type}</span>
                      </td>
                      <td>
                        <span className={`badge ${e.key_mode}`}>{e.key_mode}</span>
                      </td>
                      <td>{e.license}</td>
                      <td>{e.credits_delta > 0 ? `+${e.credits_delta}` : e.credits_delta}</td>
                      <td>{e.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'keys' && (
          <div className="grid" style={{ gap: 20 }}>
            {canManageKeys && (
              <div className="card">
                <h3 style={{ marginTop: 0 }}>Create API Key</h3>
                <form onSubmit={handleCreateKey} className="grid" style={{ gap: 12 }}>
                  <div className="row">
                    <div style={{ flex: 1, minWidth: 200 }}>
                      <label>Key Name</label>
                      <input
                        required
                        value={newKeyName}
                        onChange={(e) => setNewKeyName(e.target.value)}
                      />
                    </div>
                    <div style={{ width: 180 }}>
                      <label>Mode</label>
                      <select
                        value={newKeyMode}
                        onChange={(e) => setNewKeyMode(e.target.value as 'test' | 'live')}
                      >
                        <option value="test">test (mock, free)</option>
                        <option value="live">live (real model, metered)</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label>Scopes</label>
                    <div className="row">
                      {ALL_SCOPES.map((s) => (
                        <label key={s} className="row" style={{ margin: 0, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={newKeyScopes.includes(s)}
                            onChange={(e) => {
                              setNewKeyScopes((prev) =>
                                e.target.checked ? [...prev, s] : prev.filter((x) => x !== s),
                              );
                            }}
                          />
                          <span>{s}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                  <div>
                    <button type="submit">Generate Secret Key</button>
                  </div>
                </form>
              </div>
            )}

            <div className="card">
              <h3 style={{ marginTop: 0 }}>API Keys</h3>
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Prefix</th>
                    <th>Mode</th>
                    <th>Scopes</th>
                    <th>Last Used</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => {
                    const isRevoked = Boolean(k.revoked_at);
                    const isExpiring = Boolean(k.expires_at && !isRevoked);
                    return (
                      <tr key={k.id}>
                        <td>{k.name}</td>
                        <td>
                          <code>{k.prefix}...</code>
                        </td>
                        <td>
                          <span className={`badge ${k.mode}`}>{k.mode}</span>
                        </td>
                        <td className="muted">{k.scopes.join(', ')}</td>
                        <td className="muted">
                          {k.last_used_at ? new Date(k.last_used_at).toLocaleString() : 'Never'}
                        </td>
                        <td>
                          {isRevoked ? (
                            <span className="badge revoked">revoked</span>
                          ) : isExpiring ? (
                            <span className="badge retrying">rotating</span>
                          ) : (
                            <span className="badge live">active</span>
                          )}
                        </td>
                        <td>
                          {canManageKeys && !isRevoked && (
                            <div className="row">
                              <button
                                className="secondary"
                                onClick={() => handleRotateKey(k.id)}
                              >
                                Rotate
                              </button>
                              <button
                                className="danger"
                                onClick={() => handleRevokeKey(k.id)}
                              >
                                Revoke
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'playground' && (
          <div className="grid" style={{ gap: 20 }}>
            <div className="card">
              <h3 style={{ marginTop: 0 }}>API Generation Playground</h3>
              <form onSubmit={handleGenerateFromPlayground} className="grid" style={{ gap: 12 }}>
                <div className="field">
                  <label>Secret API Key (sv_test_... or sv_live_...)</label>
                  <input
                    required
                    placeholder="Paste your secret key"
                    value={playgroundKey}
                    onChange={(e) => setPlaygroundKey(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Prompt</label>
                  <textarea
                    rows={2}
                    required
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                </div>
                <div className="row">
                  <div style={{ width: 160 }}>
                    <label>Duration (sec)</label>
                    <input
                      type="number"
                      min={1}
                      max={300}
                      value={durationSec}
                      onChange={(e) => setDurationSec(Number(e.target.value))}
                    />
                  </div>
                  <div style={{ width: 220 }}>
                    <label>License</label>
                    <select
                      value={license}
                      onChange={(e) => setLicense(e.target.value as typeof license)}
                    >
                      <option value="royalty_free">royalty_free (1 cr / 60s)</option>
                      <option value="sync">sync (6 cr / 60s)</option>
                      <option value="full_ownership">full_ownership (14 cr / 60s)</option>
                    </select>
                  </div>
                </div>
                <div>
                  <button type="submit">Generate Music (POST /v1/generations)</button>
                </div>
              </form>
            </div>

            <div className="card">
              <div className="row between">
                <h3 style={{ margin: 0 }}>Recent Generations</h3>
                <button className="secondary" onClick={refreshDashboardData}>
                  Poll Now
                </button>
              </div>
              <table style={{ marginTop: 12 }}>
                <thead>
                  <tr>
                    <th>Job ID</th>
                    <th>Status</th>
                    <th>Mode / License</th>
                    <th>Credits</th>
                    <th>Model</th>
                    <th>Audio Output</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((j) => (
                    <tr key={j.id}>
                      <td>
                        <code>{j.id}</code>
                      </td>
                      <td>
                        <span className={`badge ${j.status}`}>{j.status}</span>
                      </td>
                      <td>
                        <span className={`badge ${j.mode}`}>{j.mode}</span> {j.license}
                      </td>
                      <td>{j.credits_charged}</td>
                      <td className="muted">{j.model || '—'}</td>
                      <td>
                        {j.output?.audio_url ? (
                          <audio controls src={j.output.audio_url} style={{ height: 32 }} />
                        ) : j.error ? (
                          <span className="muted">{j.error.message}</span>
                        ) : (
                          <span className="muted">Pending...</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'webhooks' && (
          <div className="grid" style={{ gap: 20 }}>
            {revealedWhSecret && (
              <div className="alert info">
                <strong>Webhook signing secret (shown once):</strong>{' '}
                <code>{revealedWhSecret}</code>{' '}
                <button className="secondary" onClick={() => setRevealedWhSecret(null)}>
                  Dismiss
                </button>
              </div>
            )}

            {canManageKeys && (
              <div className="card">
                <h3 style={{ marginTop: 0 }}>Register Webhook Endpoint</h3>
                <form onSubmit={handleCreateWebhook} className="row">
                  <input
                    style={{ flex: 1 }}
                    type="url"
                    required
                    placeholder="https://example.com/webhooks/soundverse"
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                  />
                  <button type="submit">Add Endpoint</button>
                </form>
              </div>
            )}

            <div className="card">
              <h3 style={{ marginTop: 0 }}>Endpoints</h3>
              <table>
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>URL</th>
                    <th>Events</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {webhooks.endpoints.map((ep) => (
                    <tr key={ep.id}>
                      <td>
                        <code>{ep.id}</code>
                      </td>
                      <td>{ep.url}</td>
                      <td className="muted">{ep.events.join(', ')}</td>
                      <td>
                        {canManageKeys && (
                          <button className="danger" onClick={() => handleDeleteWebhook(ep.id)}>
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="card">
              <h3 style={{ marginTop: 0 }}>Recent Deliveries</h3>
              <table>
                <thead>
                  <tr>
                    <th>Delivery ID</th>
                    <th>Event</th>
                    <th>Job</th>
                    <th>Status</th>
                    <th>Attempts</th>
                    <th>HTTP / Error</th>
                  </tr>
                </thead>
                <tbody>
                  {webhooks.deliveries.map((d) => (
                    <tr key={d.id}>
                      <td>
                        <code>{d.id}</code>
                      </td>
                      <td>{d.event_type}</td>
                      <td>
                        <code>{d.generation_id}</code>
                      </td>
                      <td>
                        <span className={`badge ${d.status}`}>{d.status}</span>
                      </td>
                      <td>{d.attempt_count}</td>
                      <td className="muted">
                        {d.last_status_code ?? '—'} {d.last_error || ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'team' && (
          <div className="grid" style={{ gap: 20 }}>
            {isOwner && (
              <div className="card">
                <h3 style={{ marginTop: 0 }}>Invite Team Member</h3>
                <form onSubmit={handleInviteMember} className="row">
                  <input
                    style={{ flex: 1, minWidth: 180 }}
                    placeholder="Full name"
                    required
                    value={inviteName}
                    onChange={(e) => setInviteName(e.target.value)}
                  />
                  <input
                    style={{ flex: 1, minWidth: 200 }}
                    type="email"
                    placeholder="colleague@company.com"
                    required
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                  />
                  <select
                    style={{ width: 150 }}
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as TeamRole)}
                  >
                    <option value="developer">developer</option>
                    <option value="viewer">viewer</option>
                    <option value="owner">owner</option>
                  </select>
                  <button type="submit">Invite</button>
                </form>
              </div>
            )}

            <div className="card">
              <h3 style={{ marginTop: 0 }}>Team Members</h3>
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th>Role</th>
                    <th>Verified</th>
                  </tr>
                </thead>
                <tbody>
                  {team.map((m) => (
                    <tr key={m.user_id}>
                      <td>{m.name}</td>
                      <td>{m.email}</td>
                      <td>
                        <span className={`badge ${m.role}`}>{m.role}</span>
                      </td>
                      <td className="muted">{m.email_verified_at ? 'Yes' : 'Pending'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'audit' && (
          <div className="card">
            <h3 style={{ marginTop: 0 }}>Security & Key Audit Log</h3>
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Actor</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {auditLogs.map((l) => (
                  <tr key={l.id}>
                    <td className="muted">{new Date(l.created_at).toLocaleString()}</td>
                    <td>{l.actor_email || 'system'}</td>
                    <td>
                      <code>{l.action}</code>
                    </td>
                    <td>
                      {l.target_type}: <code>{l.target_id}</code>
                    </td>
                    <td className="muted" style={{ maxWidth: 340, fontFamily: 'ui-monospace, monospace', fontSize: '0.78rem' }}>
                      {JSON.stringify(l.metadata).replace(/,/g, ', ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </main>
    </div>
  );
}
