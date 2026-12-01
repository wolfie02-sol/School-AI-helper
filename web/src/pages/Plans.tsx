import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, type Me } from "../api";
import type { RecordResp } from "./Progress";

interface Spec { label: string; withdraw: string[]; maxCoursesPerTerm: number; maxTerms: number }
interface PlanTerm { term: string; name: string; offeringsPublished: boolean; credits: number; courses: { code: string; title: string; credits: number; offering: string; satisfies: string[]; notes: string[] }[] }
interface Plan { label: string; maxCoursesPerTerm: number; terms: PlanTerm[]; unscheduled: { code: string; reason: string }[]; graduation: { termName: string | null; confidence: string; reasons: string[] }; assumptions: string[] }
interface Compare { a: Plan; b: Plan; comparison: { rows: { aspect: string; a: string; b: string; changed: boolean }[]; onlyInA: string[]; onlyInB: string[]; requirementChanges: { label: string; a: string; b: string }[] } }

function SpecEditor({ spec, onChange, inProgress, name }: { spec: Spec; onChange: (s: Spec) => void; inProgress: string[]; name: string }) {
  return (
    <fieldset className="card spec">
      <legend className="h4">{name}</legend>
      <label className="field"><span>Label</span><input value={spec.label} onChange={(e) => onChange({ ...spec, label: e.target.value })} maxLength={80} /></label>
      <div className="field">
        <span>Withdraw from (this term)</span>
        <div className="chips">
          {inProgress.length === 0 && <span className="muted small">No in-progress courses</span>}
          {inProgress.map((c) => (
            <label key={c} className="chip-check">
              <input type="checkbox" checked={spec.withdraw.includes(c)} onChange={(e) => onChange({ ...spec, withdraw: e.target.checked ? [...spec.withdraw, c] : spec.withdraw.filter((x) => x !== c) })} />
              {c}
            </label>
          ))}
        </div>
      </div>
      <div className="row gap wrap">
        <label className="field narrow"><span>Max courses / term</span>
          <select value={spec.maxCoursesPerTerm} onChange={(e) => onChange({ ...spec, maxCoursesPerTerm: Number(e.target.value) })}>{[1, 2, 3, 4, 5, 6].map((n) => <option key={n}>{n}</option>)}</select>
        </label>
        <label className="field narrow"><span>Terms to plan</span>
          <select value={spec.maxTerms} onChange={(e) => onChange({ ...spec, maxTerms: Number(e.target.value) })}>{[1, 2, 3, 4].map((n) => <option key={n}>{n}</option>)}</select>
        </label>
      </div>
    </fieldset>
  );
}

function PlanCard({ plan }: { plan: Plan }) {
  return (
    <article className="card">
      <h3 className="h4">{plan.label}</h3>
      <p className="small"><strong>Estimated graduation:</strong> {plan.graduation.termName ?? "not within plan"}{plan.graduation.confidence === "tentative" ? " (tentative)" : ""}</p>
      {plan.terms.map((t) => (
        <div key={t.term} className="term-block">
          <div className="row between"><strong className="small">{t.name}</strong>{!t.offeringsPublished && <span className="pill pill-pending">schedule not published</span>}</div>
          {t.courses.length === 0 ? <p className="small muted">No courses</p> : (
            <ul className="plain small">{t.courses.map((c) => <li key={c.code}>{c.code} <span className="muted">{c.title}</span>{c.offering === "unknown" && <span className="pill pill-pending">offering unknown</span>}</li>)}</ul>
          )}
        </div>
      ))}
      {plan.unscheduled.length > 0 && <p className="small warn-text">Not scheduled: {plan.unscheduled.map((u) => u.code).join(", ")}</p>}
      <details className="small"><summary>Assumptions</summary><ul>{plan.assumptions.map((x, i) => <li key={i}>{x}</li>)}</ul></details>
    </article>
  );
}

export function PlansPage({ me }: { me: Me }) {
  const [rec, setRec] = useState<RecordResp | null>(null);
  const [a, setA] = useState<Spec>({ label: "Current path", withdraw: [], maxCoursesPerTerm: 4, maxTerms: 3 });
  const [b, setB] = useState<Spec>({ label: "What if I withdraw", withdraw: [], maxCoursesPerTerm: 4, maxTerms: 3 });
  const [res, setRes] = useState<Compare | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const sid = me.user!.studentId!;
  useEffect(() => {
    api<RecordResp>(`/students/${sid}/record`).then((r) => {
      setRec(r);
      if (r.inProgress.length) setB((s) => ({ ...s, withdraw: [r.inProgress.includes("DS 340") ? "DS 340" : r.inProgress[0]], label: `Withdraw from ${r.inProgress.includes("DS 340") ? "DS 340" : r.inProgress[0]}` }));
    }).catch((e) => setError(e.message));
  }, [sid]);
  async function run() {
    setBusy(true); setError(null); setSent(false);
    try { setRes(await api<Compare>(`/students/${sid}/scenarios/compare`, { body: { a, b } })); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function share() {
    if (!res) return;
    await api("/reviews", { body: { question: `Compare plans: ${a.label} vs ${b.label}`, share: { question: true, answer: false, evidence: false, scenario: true }, scenario: { plans: [res.a, res.b], comparison: res.comparison } } });
    setSent(true);
  }
  return (
    <div className="stack">
      <header className="page-head">
        <h1 className="h2">Compare two term plans</h1>
        <p className="muted">What-if plans are hypothetical. They are not saved and never change your official record or registration.</p>
      </header>
      {error && <p className="error">{error}</p>}
      {rec && (
        <div className="two-col">
          <SpecEditor name="Plan A" spec={a} onChange={setA} inProgress={rec.inProgress} />
          <SpecEditor name="Plan B" spec={b} onChange={setB} inProgress={rec.inProgress} />
        </div>
      )}
      <div className="row gap"><button className="btn primary" onClick={run} disabled={busy || !rec}>{busy ? "Comparing…" : "Compare plans"}</button></div>
      {res && (
        <>
          <section className="card">
            <h2 className="h3">What changes</h2>
            <div className="table-wrap" tabIndex={0}>
              <table className="compare">
                <thead><tr><th></th><th>{res.a.label}</th><th>{res.b.label}</th></tr></thead>
                <tbody>
                  {res.comparison.rows.map((r) => (
                    <tr key={r.aspect} className={r.changed ? "changed" : undefined}>
                      <th scope="row">{r.aspect}</th><td>{r.a}</td><td>{r.b}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {res.comparison.requirementChanges.length > 0 && (
              <p className="small">Requirement status changes: {res.comparison.requirementChanges.map((r) => `${r.label} (${r.a} → ${r.b})`).join("; ")}</p>
            )}
            {(res.comparison.onlyInA.length > 0 || res.comparison.onlyInB.length > 0) && (
              <p className="small">Only in A: {res.comparison.onlyInA.join(", ") || "—"} · Only in B: {res.comparison.onlyInB.join(", ") || "—"}</p>
            )}
            <div className="row gap">
              <button className="btn" onClick={share} disabled={sent}>{sent ? "Shared with your advisor" : "Ask an advisor to review these plans"}</button>
              {sent && <Link to="/my-reviews" className="small">View requests</Link>}
            </div>
          </section>
          <div className="two-col"><PlanCard plan={res.a} /><PlanCard plan={res.b} /></div>
        </>
      )}
    </div>
  );
}
