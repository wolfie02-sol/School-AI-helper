import { useCallback, useEffect, useState } from "react";
import { Link, Route, Routes, useNavigate, useParams } from "react-router-dom";
import { api, type Answer, type Citation, type Me } from "../api";
import { AnswerView } from "../components/AnswerView";
import { RichText } from "../components/RichText";
import { SourceDrawer } from "../components/SourceDrawer";
import type { RecordResp } from "./Progress";

interface ReviewListItem { id: string; studentId: string; studentName: string; status: string; question: string | null; reasons: string[]; createdAt: string }
interface Shared {
  note: string | null; question: string | null;
  answer: { conclusion: string; status: string; intent: string; missingInfo: string[]; approvalsNeeded: string[]; conflicts: { description: string; refs: string[] }[]; provider: { name: string; simulated: boolean } } | null;
  evidence: { citations: Citation[]; facts: Record<string, unknown>; requirementsAffecting: { label: string; status: string; ref: string }[]; unsupported: string[]; context: Answer["context"] } | null;
  scenario: { comparison: { rows: { aspect: string; a: string; b: string; changed: boolean }[] } | null; plans: { label: string }[] } | null;
  sharedParts: Record<string, boolean>;
}
interface ReviewDetail { id: string; studentId: string; studentName: string; status: string; reasons: string[]; shared: Shared; resolution: string | null; createdAt: string; notes: { id: number; author: string; visibility: string; body: string; createdAt: string }[] }

export function AdvisorPage({ me }: { me: Me }) {
  return (
    <Routes>
      <Route index element={<Queue />} />
      <Route path="reviews/:id" element={<Queue />} />
      <Route path="students" element={<Students me={me} />} />
    </Routes>
  );
}

function Queue() {
  const [items, setItems] = useState<ReviewListItem[] | null>(null);
  const { id } = useParams();
  const nav = useNavigate();
  const load = useCallback(() => api<ReviewListItem[]>("/reviews").then(setItems), []);
  useEffect(() => { load(); }, [load]);
  return (
    <div className="stack">
      <header className="page-head"><h1 className="h2">Review queue</h1><p className="muted">Requests from students assigned to you.</p></header>
      {items === null ? <p className="muted">Loading…</p> : items.length === 0 ? <div className="empty"><p>No review requests. Students can request review from any personalized answer.</p></div> : (
        <div className="split">
          <ul className="list">
            {items.map((r) => (
              <li key={r.id}>
                <button className={`list-item ${id === r.id ? "on" : ""}`} onClick={() => nav(`/advisor/reviews/${r.id}`)}>
                  <span className="row between"><strong>{r.studentName}</strong><span className={`pill pill-${r.status}`}>{r.status.replace("_", " ")}</span></span>
                  <span className="list-title">{r.question ?? "(question not shared)"}</span>
                  <span className="small muted">{r.reasons[0]}</span>
                </button>
              </li>
            ))}
          </ul>
          {id ? <ReviewDetailView id={id} onChange={load} /> : <div className="empty"><p>Select a request to see the shared context, matched rules and calculations.</p></div>}
        </div>
      )}
    </div>
  );
}

function ReviewDetailView({ id, onChange }: { id: string; onChange: () => void }) {
  const [d, setD] = useState<ReviewDetail | null>(null);
  const [note, setNote] = useState("");
  const [vis, setVis] = useState<"internal" | "student">("internal");
  const [resolution, setResolution] = useState("");
  const [src, setSrc] = useState<Citation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api<ReviewDetail>(`/reviews/${id}`).then(setD).catch((e) => setError(e.message)), [id]);
  useEffect(() => { setD(null); load(); }, [load]);
  if (error) return <p className="error">{error}</p>;
  if (!d) return <p className="muted">Loading…</p>;
  const s = d.shared;
  const cites = s.evidence?.citations ?? [];
  const known = new Set(cites.map((c) => c.ref));
  const onCite = (ref: string) => setSrc(cites.find((c) => c.ref === ref) ?? null);
  async function addNote() {
    if (!note.trim()) return;
    await api(`/reviews/${id}/notes`, { body: { body: note, visibility: vis } });
    setNote(""); await load(); onChange();
  }
  async function resolve() {
    if (!resolution.trim()) return;
    await api(`/reviews/${id}/resolve`, { body: { resolution } });
    setResolution(""); await load(); onChange();
  }
  return (
    <article className="card stack-sm">
      <header>
        <div className="row between wrap"><h2 className="h3">{d.studentName}</h2><span className={`pill pill-${d.status}`}>{d.status.replace("_", " ")}</span></div>
        <p className="small muted">Requested {new Date(d.createdAt).toLocaleString()} · shared: {Object.entries(s.sharedParts ?? {}).filter(([, v]) => v).map(([k]) => k).join(", ") || "note only"}</p>
      </header>

      <section>
        <h3 className="eyebrow">Why this was escalated</h3>
        <ul className="plain">{d.reasons.map((r, i) => <li key={i} className="callout callout-review small">{r}</li>)}</ul>
        {s.note && <p><strong>Student note:</strong> {s.note}</p>}
        {s.question && <p><strong>Question:</strong> “{s.question}”</p>}
      </section>

      {s.answer && (
        <section>
          <h3 className="eyebrow">Answer the student saw {s.answer.provider.simulated && <span className="pill pill-demo">demo wording</span>}</h3>
          <p><RichText text={s.answer.conclusion} onCite={onCite} known={known} /></p>
          {s.answer.conflicts.map((c, i) => <p key={i} className="callout callout-review small"><RichText text={c.description} onCite={onCite} known={known} /></p>)}
        </section>
      )}

      {(s.answer || s.evidence) && (
        <section>
          <h3 className="eyebrow">Unresolved information</h3>
          <ul className="small">
            {s.answer?.approvalsNeeded.map((m, i) => <li key={`a${i}`}><span className="tag">Approval</span> {m}</li>)}
            {s.answer?.missingInfo.map((m, i) => <li key={`m${i}`}><span className="tag">Missing</span> {m}</li>)}
            {s.evidence?.unsupported.map((m, i) => <li key={`u${i}`}><span className="tag">Not automated</span> {m}</li>)}
            {!s.answer?.approvalsNeeded.length && !s.answer?.missingInfo.length && !s.evidence?.unsupported.length && <li className="muted">None reported.</li>}
          </ul>
        </section>
      )}

      {s.evidence && (
        <section>
          <h3 className="eyebrow">Matched rules</h3>
          <div className="table-wrap" tabIndex={0}>
            <table>
              <thead><tr><th>Ref</th><th>Rule</th><th>In effect</th><th>Data version</th></tr></thead>
              <tbody>
                {cites.map((c) => (
                  <tr key={c.ref}>
                    <td><button className="cite" onClick={() => setSrc(c)}>{c.ref}</button></td>
                    <td className="first">{c.title}<span className="block small muted">{c.section}{c.page ? `, p. ${c.page}` : ""}</span></td>
                    <td className="small">{c.effectiveFrom ?? "n/a"} → {c.effectiveTo ?? "open"}</td>
                    <td className="small">{c.versionLabel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <details>
            <summary className="small">Calculations (rules-engine results)</summary>
            <pre className="facts">{JSON.stringify(s.evidence.facts, null, 2)}</pre>
          </details>
        </section>
      )}

      {s.scenario?.comparison && (
        <section>
          <h3 className="eyebrow">Shared what-if plans</h3>
          <div className="table-wrap"><table className="compare">
            <thead><tr><th></th>{s.scenario.plans.slice(0, 2).map((p, i) => <th key={i}>{p.label}</th>)}</tr></thead>
            <tbody>{s.scenario.comparison.rows.map((r) => <tr key={r.aspect} className={r.changed ? "changed" : undefined}><th scope="row">{r.aspect}</th><td>{r.a}</td><td>{r.b}</td></tr>)}</tbody>
          </table></div>
        </section>
      )}

      <section>
        <h3 className="eyebrow">Notes</h3>
        {d.notes.length === 0 && <p className="small muted">No notes yet.</p>}
        {d.notes.map((n) => (
          <div key={n.id} className={`note-item ${n.visibility === "internal" ? "internal" : ""}`}>
            <span className={`pill ${n.visibility === "internal" ? "pill-internal" : "pill-student"}`}>{n.visibility === "internal" ? "Internal — staff only" : "Visible to student"}</span>
            <p>{n.body}</p>
            <span className="small muted">{n.author} · {new Date(n.createdAt).toLocaleString()}</span>
          </div>
        ))}
        <label className="field"><span>Add a note</span><textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row between wrap">
          <div className="segmented small" role="radiogroup" aria-label="Note visibility">
            <button role="radio" aria-checked={vis === "internal"} className={vis === "internal" ? "on" : ""} onClick={() => setVis("internal")}>Internal</button>
            <button role="radio" aria-checked={vis === "student"} className={vis === "student" ? "on" : ""} onClick={() => setVis("student")}>Visible to student</button>
          </div>
          <button className="btn" onClick={addNote} disabled={!note.trim()}>Add note</button>
        </div>
      </section>

      <section>
        <h3 className="eyebrow">Resolution</h3>
        {d.resolution ? <div className="callout callout-ok"><p>{d.resolution}</p><span className="small muted">Visible to the student.</span></div> : (
          <>
            <label className="field"><span>Resolution summary (visible to the student)</span><textarea rows={3} value={resolution} onChange={(e) => setResolution(e.target.value)} /></label>
            <p className="small muted">Recording a resolution does not change the academic record or approve an exception. Route approvals to the approving office.</p>
            <button className="btn primary" onClick={resolve} disabled={!resolution.trim()}>Mark resolved</button>
          </>
        )}
      </section>
      {src && <SourceDrawer sourceId={src.sourceId} versionId={src.versionId} onClose={() => setSrc(null)} />}
    </article>
  );
}

function Students({ me }: { me: Me }) {
  const [list, setList] = useState<{ id: string; name: string; program_code: string; catalog_year: number }[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [rec, setRec] = useState<RecordResp | null>(null);
  const [q, setQ] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<typeof list>("/students").then(setList); }, []);
  useEffect(() => { if (sel) { setRec(null); setAnswer(null); api<RecordResp>(`/students/${sel}/record`).then(setRec); } }, [sel]);
  async function ask() {
    if (!sel || q.trim().length < 3) return;
    setBusy(true);
    try { setAnswer(await api<Answer>("/ask", { body: { question: q, studentId: sel } })); } finally { setBusy(false); }
  }
  return (
    <div className="stack">
      <header className="page-head"><h1 className="h2">My students</h1><p className="muted">Only students assigned to you ({me.user?.name}) are listed.</p></header>
      <div className="split">
        <ul className="list">{list.map((s) => <li key={s.id}><button className={`list-item ${sel === s.id ? "on" : ""}`} onClick={() => setSel(s.id)}><strong>{s.name}</strong><span className="small muted">{s.program_code} · catalog {s.catalog_year}</span></button></li>)}</ul>
        {rec ? (
          <article className="card stack-sm">
            <h2 className="h3">{rec.student.name}</h2>
            <p className="small muted">{rec.program?.name} · catalog {rec.program?.catalogYear} · {rec.audit?.credits.verified} verified credits of {rec.audit?.credits.required}</p>
            <div className="table-wrap"><table>
              <thead><tr><th>Requirement</th><th>Status</th><th>Still needed</th></tr></thead>
              <tbody>{rec.audit?.requirements.map((r) => <tr key={r.id}><td className="first">{r.label}</td><td><span className={`pill pill-${r.status}`}>{r.status.replace("_", " ")}</span></td><td className="small">{r.missing.join("; ") || r.notes.join(" ") || "—"}</td></tr>)}</tbody>
            </table></div>
            <form className="stack-sm" onSubmit={(e) => { e.preventDefault(); ask(); }}>
              <label className="field"><span>Ask about this student's record</span><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. What happens if they withdraw from DS 340?" /></label>
              <button className="btn" disabled={busy}>{busy ? "Checking…" : "Ask"}</button>
            </form>
            {answer && <AnswerView answer={answer} compact />}
          </article>
        ) : <div className="empty"><p>{sel ? "Loading…" : <>Select a student. Need a request instead? <Link to="/advisor">Review queue</Link></>}</p></div>}
      </div>
    </div>
  );
}
