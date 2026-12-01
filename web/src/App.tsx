import { useCallback, useEffect, useState } from "react";
import { Navigate, NavLink, Route, Routes, useNavigate } from "react-router-dom";
import { api, type Me } from "./api";
import { AdminPage } from "./pages/Admin";
import { AdvisorPage } from "./pages/Advisor";
import { AskPage } from "./pages/Ask";
import { MyReviewsPage } from "./pages/MyReviews";
import { PlansPage } from "./pages/Plans";
import { ProgressPage } from "./pages/Progress";

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const refresh = useCallback(() => api<Me>("/me").then(setMe).catch(() => setMe({ user: null, provider: { name: "demo", simulated: true }, today: "" })), []);
  useEffect(() => { refresh(); }, [refresh]);
  if (!me) return <div className="boot">Loading…</div>;
  const role = me.user?.role;
  const home = role === "advisor" ? "/advisor" : role === "admin" ? "/admin" : "/ask";
  return (
    <div className="shell">
      <Header me={me} onSignOut={async () => { await api("/auth/logout", { body: {} }); await refresh(); }} />
      <main className="main">
        <Routes>
          <Route path="/" element={me.user ? <Navigate to={home} replace /> : <SignIn onSignedIn={refresh} />} />
          <Route path="/signin" element={<SignIn onSignedIn={refresh} />} />
          <Route path="/ask" element={role === "advisor" || role === "admin" ? <Navigate to={home} /> : <AskPage me={me} />} />
          <Route path="/progress" element={role === "student" ? <ProgressPage me={me} /> : <Navigate to="/" />} />
          <Route path="/plans" element={role === "student" ? <PlansPage me={me} /> : <Navigate to="/" />} />
          <Route path="/my-reviews" element={role === "student" ? <MyReviewsPage /> : <Navigate to="/" />} />
          <Route path="/advisor/*" element={role === "advisor" ? <AdvisorPage me={me} /> : <Navigate to="/" />} />
          <Route path="/admin/*" element={role === "admin" ? <AdminPage me={me} /> : <Navigate to="/" />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </main>
      <footer className="site-foot">
        Fictional institution and synthetic student records for demonstration. This assistant explains rules; it cannot enroll you, approve exceptions or change your record.
      </footer>
    </div>
  );
}

function Header({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const role = me.user?.role;
  const links = role === "student"
    ? [["/ask", "Ask"], ["/progress", "My progress"], ["/plans", "Compare plans"], ["/my-reviews", "Reviews"]]
    : role === "advisor" ? [["/advisor", "Review queue"], ["/advisor/students", "My students"]]
    : role === "admin" ? [["/admin", "Data & imports"], ["/admin/rules", "Published rules"], ["/admin/users", "Roles & access"]]
    : [["/ask", "Ask"], ["/signin", "Sign in"]];
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <NavLink to="/" className="brand">
          <span className="brand-mark" aria-hidden>◆</span>
          <span>{me.institution?.name ?? "Northbridge State University"} <span className="brand-sub">Advising</span></span>
        </NavLink>
        <div className="badges">
          <span className="pill pill-fictional" title="Fictional institution, synthetic data">Fictional demo</span>
          {me.provider.simulated && <span className="pill pill-demo" title="Explanations are templated from verified results; no language model is called.">Demo mode</span>}
        </div>
        <nav className="nav" aria-label="Main">
          {links.map(([to, label]) => <NavLink key={to} to={to} end={to === "/advisor" || to === "/admin"}>{label}</NavLink>)}
        </nav>
        {me.user && (
          <div className="user">
            <span className="user-name">{me.user.name}<span className="user-role">{me.user.role}</span></span>
            <button className="btn ghost small" onClick={onSignOut}>Sign out</button>
          </div>
        )}
      </div>
    </header>
  );
}

interface DemoUser { id: string; name: string; role: string; institution: string; institution_id: string }

const DESCRIPTIONS: Record<string, string> = {
  "u-maya": "Data Science, catalog 2025. On track for Spring 2027; DS 320 and DS 340 in progress.",
  "u-jordan": "Switched from Biology to Data Science. Pending transfer credit, a C- in MATH 151, one ungraded course.",
  "u-priya": "Data Science, older 2023 catalog. Plenty of credits, but an elective is missing.",
  "u-alvarez": "Advises Maya and Jordan.",
  "u-kim": "Advises Priya.",
  "u-admin": "Imports and publishes catalog and policy data. No access to student records.",
  "u-lk-alex": "Second fictional school — used to show data is kept separate between schools.",
  "u-lk-advisor": "Second fictional school.",
};

function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [users, setUsers] = useState<DemoUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const nav = useNavigate();
  useEffect(() => { api<DemoUser[]>("/demo-users").then(setUsers).catch((e) => setError(e.message)); }, []);
  async function signIn(id: string) {
    try {
      await api("/auth/login", { body: { userId: id, password: "demo" } });
      await onSignedIn();
      nav("/");
    } catch (e) { setError((e as Error).message); }
  }
  const groups = ["student", "advisor", "admin"];
  return (
    <div className="signin">
      <section className="hero">
        <h1 className="h1">Advising answers you can check.</h1>
        <p className="lead">Ask about requirements, prerequisites, withdrawals, transfer credit or plans. Every answer is checked by the school's rules first, then explained, with a link to each rule it relies on.</p>
        <button className="btn primary lg" onClick={() => nav("/ask")}>Ask a general question without signing in</button>
        <p className="muted small">General questions use only published policies and the course catalog. Sign in to check your own record.</p>
      </section>
      <section>
        <h2 className="h2">Sign in as a demo user</h2>
        <p className="muted small">All people and records are synthetic. Demo password: <code>demo</code>.</p>
        {error && <p className="error">{error}</p>}
        {groups.map((g) => (
          <div key={g} className="user-group">
            <h3 className="eyebrow">{g === "student" ? "Students" : g === "advisor" ? "Advisors" : "Administrators"}</h3>
            <div className="cards">
              {users.filter((u) => u.role === g).map((u) => (
                <button key={u.id} className="user-card" onClick={() => signIn(u.id)}>
                  <strong>{u.name}</strong>
                  <span className="muted small">{u.institution}</span>
                  <span className="small">{DESCRIPTIONS[u.id] ?? ""}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
