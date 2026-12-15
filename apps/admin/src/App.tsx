import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import { fetchAdminAuthStatus, loginAdmin, logoutAdmin } from "./api/client.js";
import { AdminDashboardView } from "./dashboard/AdminDashboardView.js";
import { I18nProvider, LanguageSwitch, useI18n } from "./i18n.js";
import { AdminOpsView } from "./ops/AdminOpsView.js";
import { RoomStatusView } from "./rooms/RoomStatusView.js";
import { SongCatalogView } from "./songs/SongCatalogView.js";

type AdminView = "dashboard" | "songs" | "rooms" | "ops";

export function App() {
  const [queryClient] = useState(() => new QueryClient());

  return (
    <I18nProvider defaultLanguage="zh">
      <QueryClientProvider client={queryClient}>
        <AdminAppContent />
      </QueryClientProvider>
    </I18nProvider>
  );
}

function AdminAppContent() {
  const { t } = useI18n();
  const [view, setView] = useState<AdminView>("dashboard");
  const [authState, setAuthState] = useState<"checking" | "locked" | "unlocked">("checking");
  const [authRequired, setAuthRequired] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchAdminAuthStatus()
      .then((res) => {
        if (cancelled) return;
        setAuthRequired(res.authRequired);
        setAuthState(res.authenticated ? "unlocked" : "locked");
      })
      .catch(() => {
        if (cancelled) return;
        setAuthState("unlocked");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (authState === "checking") {
    return (
      <div className="admin-app-frame">
        <div className="admin-light-field" aria-hidden="true" />
        <main className="admin-auth-gate">
          <section className="admin-auth-card">
            <h1>HomeKTV 管理后台</h1>
            <p>正在检查登录状态…</p>
          </section>
        </main>
      </div>
    );
  }

  if (authState === "locked") {
    return (
      <div className="admin-app-frame">
        <div className="admin-light-field" aria-hidden="true" />
        <AdminPasswordGate
          onUnlocked={() => {
            setAuthRequired(true);
            setAuthState("unlocked");
          }}
        />
      </div>
    );
  }

  const handleLogout = async () => {
    await logoutAdmin();
    if (authRequired) {
      setAuthState("locked");
    }
  };

  return (
    <div className="admin-app-frame">
      <div className="admin-light-field" aria-hidden="true" />
      <nav className="admin-mode-tabs" aria-label={t("app.nav.aria")}>
        <div className="admin-brand">
          <span className="admin-brand-mark" aria-hidden="true" />
          <span>
            <strong>HomeKTV</strong>
            <small>Neon Operations</small>
          </span>
        </div>
        <div className="admin-tab-group">
          <button className={view === "dashboard" ? "mode-tab active" : "mode-tab"} type="button" onClick={() => setView("dashboard")}>
            {t("app.nav.dashboard")}
          </button>
          <button className={view === "songs" ? "mode-tab active" : "mode-tab"} type="button" onClick={() => setView("songs")}>
            {t("app.nav.songs")}
          </button>
          <button className={view === "ops" ? "mode-tab active" : "mode-tab"} type="button" onClick={() => setView("ops")}>
            入库与音轨
          </button>
          <button className={view === "rooms" ? "mode-tab active" : "mode-tab"} type="button" onClick={() => setView("rooms")}>
            {t("app.nav.rooms")}
          </button>
        </div>
        <div className="admin-nav-utilities">
          <span className="system-pulse">
            <span aria-hidden="true" />
            Live Sync
          </span>
          <LanguageSwitch />
          {authRequired ? (
            <button className="secondary-button" type="button" onClick={() => void handleLogout()}>
              锁定退出
            </button>
          ) : null}
        </div>
      </nav>
      <div className="admin-view-stage">
        {view === "dashboard" ? (
          <AdminDashboardView />
        ) : view === "songs" ? (
          <SongCatalogView />
        ) : view === "ops" ? (
          <AdminOpsView />
        ) : (
          <RoomStatusView />
        )}
      </div>
    </div>
  );
}

function AdminPasswordGate({ onUnlocked }: { onUnlocked(): void }) {
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!password.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await loginAdmin(password.trim());
      onUnlocked();
    } catch (err) {
      setError(err instanceof Error ? err.message : "密码验证失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="admin-auth-gate" aria-label="管理员登录">
      <section className="admin-auth-card">
        <div className="admin-brand">
          <span className="admin-brand-mark" aria-hidden="true" />
          <span>
            <strong>HomeKTV Admin</strong>
            <small>请输入管理员密码解锁后台</small>
          </span>
        </div>
        <form className="admin-auth-form" onSubmit={(event) => void handleSubmit(event)}>
          <label>
            <span>管理员密码</span>
            <input
              type="password"
              autoFocus
              autoComplete="current-password"
              placeholder="输入 .env 中配置的 ADMIN_PASSWORD"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          {error ? <p className="ops-banner ops-banner--err">{error}</p> : null}
          <button className="primary-button" type="submit" disabled={!password.trim() || submitting}>
            {submitting ? "验证中…" : "解锁管理后台"}
          </button>
        </form>
      </section>
    </main>
  );
}
