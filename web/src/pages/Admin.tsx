import { useCallback, useEffect, useState } from "react";
import { Route, Routes } from "react-router-dom";
import { api, fileToBase64, type Me } from "../api";
import { SourceDrawer } from "../components/SourceDrawer";

interface RowError { row: number; column: string | null; value: string | null; message: string }
interface ImportResult {
  id: string; status: string; kind: string; rowCount?: number; errors: RowError[]; warnings: RowError[];
  diff: { key: string; change: string; fields?: { field: string; before: unknown; after: unknown }[] }[];
  draftVersionId: string | null; noChanges: boolean;
  preview?: { id: string; section: string; page: number | null; text: string; flags: string[] }[];
}
interface Overview {
  published: { id: string; label: string; publishedAt: string | null };
  versions: { id: string; label: string; status: string; created_at: string; published_at: string | null; change_summary: unknown }[];
  imports: { id: string; kind: string; filename: string; status: string; errors: RowError[]; warnings: RowError[]; created_at: string; draft_version_id: string | null }[];
  documents: { doc_id: string; title: string; kind: string; url: string | null; upload_ref: string | null; effective_from: string | null; effective_to: string | null; visibility: string; sections: number; flagged: number }[];
  freshness: { kind: string; lastUpdated: string | null; ageDays: number | null; stale: boolean }[];
  staleAfterDays: number; unpublishedTerms: string[];
  conflicts: { topic: string; subject: string; values: { value: string; ruleId: string; sourceId: string }[] }[];
  counts: Record<string, number>;
  csvColumns: Record<string, string[]>;
}

export function AdminPage({ me }: { me: Me }) {
  return (
    <Routes>
      <Route index element={<DataPage me={me} />} />
      <Route path="rules" element={<RulesPage />} />
      <Route path="users" element={<UsersPage me={me} />} />
    </Routes>
  );
}

function DataPage({ me }: { me: Me }) {
  const [ov, setOv] = useState<Overview | null>(null);
  const load = useCallback(() => api<Overview>("/admin/overview").then(setOv), []);
  useEffect(() => { load(); }, [load]);
  if (!ov) return <p className="muted">Loading…</p>;
  return (
    <div className="stack">
      <header className="page-head">
        <h1 className="h2">Data & imports</h1>
        <p className="muted">{me.institution?.name} · published: <strong>{ov.published.label}</strong></p>
      </header>
      <ImportPanel ov={ov} onChanged={load} />
      <section className="card">
        <h2 className="h3">Data freshness</h2>
        <p className="small muted">Marked stale after {ov.staleAfterDays} days without an update.{ov.unpublishedTerms.length ? ` Course schedules not yet published: ${ov.unpublishedTerms.join(", ")} (offerings are treated as unknown).` : ""}</p>
        <div className="table-wrap"><table>
          <thead><tr><th>Data</th><th>Last updated</th><th>Age</th><th>Status</th></tr></thead>
          <tbody>{ov.freshness.map((f) => <tr key={f.kind}><td className="first">{f.kind}</td><td>{f.lastUpdated ? new Date(f.lastUpdated).toLocaleString() : "never"}</td><td>{f.ageDays ?? "—"} days</td><td><span className={`pill ${f.stale ? "pill-pending" : "pill-approved"}`}>{f.stale ? "stale" : "fresh"}</span></td></tr>)}</tbody>
        </table></div>
        {ov.conflicts.length > 0 && (
          <div className="callout callout-review small">
            <strong>Conflicting published rules ({ov.conflicts.length})</strong>
            <ul>{ov.conflicts.map((c) => <li key={c.topic + c.subject}>{c.topic.replace(/_/g, " ")} · {c.subject}: {c.values.map((v) => `${v.value} (${v.ruleId}, ${v.sourceId})`).join(" vs ")}</li>)}</ul>
            Answers that depend on these send students to advisor review.
          </div>
        )}
      </section>
      <section className="card">
        <h2 className="h3">Versions</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>Version</th><th>Status</th><th>Created</th><th></th></tr></thead>
          <tbody>{ov.versions.map((v) => (
            <tr key={v.id}>
              <td className="first">{v.label}<span className="block small muted">{v.id}</span></td>
              <td><span className={`pill pill-${v.status}`}>{v.status}</span></td>
              <td className="small">{new Date(v.created_at).toLocaleString()}</td>
              <td>{v.status === "draft" && <VersionActions id={v.id} onDone={load} />}</td>
            </tr>
          ))}</tbody>
        </table></div>
      </section>
      <section className="card">
        <h2 className="h3">Published documents</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>Document</th><th>In effect</th><th>Visibility</th><th>Sections</th></tr></thead>
          <tbody>{ov.documents.map((d) => (
            <tr key={d.doc_id}>
              <td className="first">{d.title}<span className="block small muted">{d.url ?? d.upload_ref}</span></td>
              <td className="small">{d.effective_from ?? "—"} → {d.effective_to ?? "open"}</td>
              <td><span className="pill">{d.visibility}</span></td>
              <td>{d.sections}{d.flagged ? <span className="pill pill-pending" title="Contains text that looked like AI instructions">{d.flagged} flagged</span> : null}</td>
            </tr>
          ))}</tbody>
        </table></div>
      </section>
      <section className="card">
        <h2 className="h3">Import history</h2>
        <ul className="plain small">{ov.imports.length === 0 ? <li className="muted">No imports yet.</li> : ov.imports.map((i) => (
          <li key={i.id}><span className={`pill pill-${i.status}`}>{i.status}</span> {i.kind} · {i.filename} · {i.errors.length} errors, {i.warnings.length} warnings · {new Date(i.created_at).toLocaleString()}</li>
        ))}</ul>
      </section>
    </div>
  );
}

function VersionActions({ id, onDone }: { id: string; onDone: () => void }) {
  const [err, setErr] = useState<string | null>(null);
  return (
    <span className="row gap">
      <button className="btn primary small" onClick={async () => { try { await api(`/admin/versions/${id}/publish`, { body: {} }); onDone(); } catch (e) { setErr((e as Error).message); } }}>Publish</button>
      <button className="btn ghost small" onClick={async () => { await api(`/admin/versions/${id}/discard`, { body: {} }); onDone(); }}>Discard</button>
      {err && <span className="error small">{err}</span>}
    </span>
  );
}

const KINDS = ["courses", "offerings", "equivalencies", "programs", "requirements", "terms", "policy_rules", "policy_document"];

function ImportPanel({ ov, onChanged }: { ov: Overview; onChanged: () => void }) {
  const [kind, setKind] = useState("offerings");
  const [file, setFile] = useState<{ name: string; base64: string } | null>(null);
  const [samples, setSamples] = useState<string[]>([]);
  const [meta, setMeta] = useState({ title: "", docId: "", url: "", effectiveFrom: "", effectiveTo: "", visibility: "public" });
  const [res, setRes] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<string[]>("/admin/samples").then(setSamples); }, []);
  const isPolicy = kind === "policy_document";

  async function useSample(name: string) {
    const s = await api<{ name: string; contentBase64: string }>(`/admin/samples/${encodeURIComponent(name)}`);
    setFile({ name: s.name, base64: s.contentBase64 });
    const k = name.startsWith("policy") ? "policy_document" : KINDS.find((x) => name.startsWith(x)) ?? kind;
    setKind(k);
    if (k === "policy_document") {
      const presets: Record<string, Partial<typeof meta>> = {
        "policy-late-withdrawal.html": { title: "Late Withdrawal Procedure", docId: "pol-late-withdrawal", url: "https://registrar.northbridge.example.edu/policies/late-withdrawal", effectiveFrom: "2026-08-01" },
        "policy-course-overload.pdf": { title: "Course Overload Policy", docId: "pol-overload", url: "", effectiveFrom: "2026-08-01" },
        "policy-grade-appeals.txt": { title: "", docId: "", url: "", effectiveFrom: "" },
      };
      setMeta((m) => ({ ...m, title: "", docId: "", url: "", effectiveFrom: "", effectiveTo: "", ...presets[name] }));
    }
    setRes(null);
  }

  async function validate() {
    if (!file) return;
    setBusy(true); setErr(null); setRes(null);
    try {
      if (isPolicy) {
        const m = Object.fromEntries(Object.entries(meta).filter(([, v]) => v));
        setRes(await api<ImportResult>("/admin/imports/policy", { body: { filename: file.name, contentBase64: file.base64, meta: m } }));
      } else {
        setRes(await api<ImportResult>("/admin/imports/csv", { body: { kind, filename: file.name, content: atob(file.base64) } }));
      }
      onChanged();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  async function publish() {
    if (!res?.draftVersionId) return;
    try { await api(`/admin/versions/${res.draftVersionId}/publish`, { body: {} }); setRes({ ...res, status: "published" }); onChanged(); } catch (e) { setErr((e as Error).message); }
  }

  return (
    <section className="card stack-sm">
      <h2 className="h3">Import data</h2>
      <p className="small muted">Uploads are validated and staged as a draft version. Nothing changes for students until you publish.</p>
      <div className="row gap wrap">
        <label className="field narrow"><span>Data type</span>
          <select value={kind} onChange={(e) => { setKind(e.target.value); setRes(null); }}>{KINDS.map((k) => <option key={k} value={k}>{k === "policy_document" ? "policy document (PDF, HTML, text)" : `${k} (CSV)`}</option>)}</select>
        </label>
        <label className="field grow"><span>File</span>
          <input type="file" accept={isPolicy ? ".pdf,.html,.htm,.txt,.md" : ".csv"} onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setFile({ name: f.name, base64: await fileToBase64(f) }); setRes(null); } }} />
        </label>
      </div>
      {!isPolicy && ov.csvColumns[kind] && <p className="small muted">Expected columns: <code>{ov.csvColumns[kind].join(",")}</code> (optional <code>action</code> = upsert | delete). Prerequisites look like <code>CS 110 [C] AND (STAT 201 [C] OR MATH 151)</code>.</p>}
      <div className="small">Sample files: {samples.map((s) => <button key={s} className="chip" onClick={() => useSample(s)}>{s}</button>)}</div>
      {isPolicy && (
        <div className="grid-form">
          <label className="field"><span>Title</span><input value={meta.title} onChange={(e) => setMeta({ ...meta, title: e.target.value })} placeholder="From the file if blank" /></label>
          <label className="field"><span>Document ID</span><input value={meta.docId} onChange={(e) => setMeta({ ...meta, docId: e.target.value })} placeholder="e.g. pol-overload" /></label>
          <label className="field"><span>Source URL</span><input value={meta.url} onChange={(e) => setMeta({ ...meta, url: e.target.value })} placeholder="https://…" /></label>
          <label className="field"><span>Effective from</span><input type="date" value={meta.effectiveFrom} onChange={(e) => setMeta({ ...meta, effectiveFrom: e.target.value })} /></label>
          <label className="field"><span>Effective to</span><input type="date" value={meta.effectiveTo} onChange={(e) => setMeta({ ...meta, effectiveTo: e.target.value })} /></label>
          <label className="field"><span>Visibility</span><select value={meta.visibility} onChange={(e) => setMeta({ ...meta, visibility: e.target.value })}><option value="public">public</option><option value="staff">staff only</option></select></label>
        </div>
      )}
      <div className="row gap">
        <span className="small muted">{file ? `Selected: ${file.name}` : "No file selected"}</span>
        <button className="btn primary" disabled={!file || busy} onClick={validate}>{busy ? "Validating…" : "Validate & preview"}</button>
      </div>
      {err && <p className="error">{err}</p>}
      {res && (
        <div className="stack-sm">
          <p><span className={`pill pill-${res.status}`}>{res.status}</span> {res.errors.length ? `${res.errors.length} error(s) — fix the file and upload again. Nothing was staged.` : res.noChanges ? "Valid, but nothing would change." : `Valid. ${res.diff.length} change(s) staged as a draft.`}</p>
          {res.errors.length > 0 && (
            <div className="table-wrap"><table className="errors">
              <thead><tr><th>Row</th><th>Column</th><th>Value</th><th>Problem</th></tr></thead>
              <tbody>{res.errors.map((e, i) => <tr key={i}><td>{e.row || "file"}</td><td>{e.column ?? "—"}</td><td><code>{e.value ?? ""}</code></td><td>{e.message}</td></tr>)}</tbody>
            </table></div>
          )}
          {res.warnings.map((w, i) => <p key={i} className="callout callout-cond small">{w.row ? `Row ${w.row}: ` : ""}{w.message}</p>)}
          {res.diff.length > 0 && (
            <>
              <h3 className="h4">Preview of changes</h3>
              <ul className="plain small diff">{res.diff.map((d, i) => (
                <li key={i}><span className={`pill pill-${d.change}`}>{d.change}</span> {d.key}
                  {d.fields && <span className="block muted">{d.fields.map((f) => `${f.field}: ${JSON.stringify(f.before)} → ${JSON.stringify(f.after)}`).join("; ")}</span>}
                </li>
              ))}</ul>
            </>
          )}
          {res.preview && (
            <details open><summary className="small">Extracted sections ({res.preview.length})</summary>
              {res.preview.map((p) => <div key={p.id} className={`note-item ${p.flags.length ? "internal" : ""}`}><strong className="small">{p.section}</strong> <span className="small muted">{p.id}{p.page ? ` · page ${p.page}` : ""}</span><p className="small">{p.text}</p>{p.flags.map((f, i) => <p key={i} className="warn small">Flagged: {f.replace("embedded_instruction: ", "")}</p>)}</div>)}
            </details>
          )}
          {res.status === "staged" && <button className="btn primary" onClick={publish}>Publish this version</button>}
          {res.status === "published" && <p className="success">Published. New answers now use this version; earlier answers keep citing the version they used.</p>}
        </div>
      )}
    </section>
  );
}

interface RulesResp {
  versionId: string;
  courses: { code: string; title: string; credits: number; prerequisites: string; corequisites: string[]; source: Src }[];
  requirements: { program: string; id: string; label: string; type: string; supported: boolean; source: Src }[];
  equivalencies: { external: string; local: string; status: string; source: Src }[];
  policyRules: { id: string; topic: string; subject: string; value: string; source: Src }[];
  terms: { code: string; name: string; withdrawDeadline: string | null; offeringsPublished: boolean; source: Src }[];
}
type Src = { id: string; title?: string; section?: string; effectiveFrom?: string | null; missing?: boolean };

function RulesPage() {
  const [d, setD] = useState<RulesResp | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => { api<RulesResp>("/admin/rules").then(setD); }, []);
  if (!d) return <p className="muted">Loading…</p>;
  const S = ({ s }: { s: Src }) => s.missing ? <span className="pill pill-pending">missing source {s.id}</span> : <button className="link" onClick={() => setSrc(s.id)}>{s.title} — {s.section}</button>;
  return (
    <div className="stack">
      <header className="page-head"><h1 className="h2">Published rules</h1><p className="muted">Each structured rule and the source passage behind it.</p></header>
      <section className="card"><h2 className="h3">Program requirements</h2><div className="table-wrap"><table>
        <thead><tr><th>Program</th><th>Requirement</th><th>Type</th><th>Source</th></tr></thead>
        <tbody>{d.requirements.map((r) => <tr key={r.program + r.id}><td>{r.program}</td><td className="first">{r.label}</td><td>{r.type}{!r.supported && <span className="pill pill-pending">manual check</span>}</td><td><S s={r.source} /></td></tr>)}</tbody>
      </table></div></section>
      <section className="card"><h2 className="h3">Courses and prerequisites</h2><div className="table-wrap"><table>
        <thead><tr><th>Course</th><th>Prerequisites</th><th>Coreq.</th><th>Source</th></tr></thead>
        <tbody>{d.courses.map((c) => <tr key={c.code}><td className="first">{c.code} <span className="muted">{c.title}</span></td><td className="small">{c.prerequisites}</td><td className="small">{c.corequisites.join(", ")}</td><td><S s={c.source} /></td></tr>)}</tbody>
      </table></div></section>
      <section className="card"><h2 className="h3">Policy rules, equivalencies and terms</h2><div className="table-wrap"><table>
        <thead><tr><th>Rule</th><th>Value</th><th>Source</th></tr></thead>
        <tbody>
          {d.policyRules.map((p) => <tr key={p.id}><td className="first">{p.topic.replace(/_/g, " ")} · {p.subject}</td><td>{p.value.replace(/_/g, " ")}</td><td><S s={p.source} /></td></tr>)}
          {d.equivalencies.map((e) => <tr key={e.external}><td className="first">{e.external} → {e.local}</td><td><span className={`pill pill-${e.status}`}>{e.status}</span></td><td><S s={e.source} /></td></tr>)}
          {d.terms.map((t) => <tr key={t.code}><td className="first">{t.name}</td><td className="small">withdraw by {t.withdrawDeadline ?? "—"} · schedule {t.offeringsPublished ? "published" : "not published"}</td><td><S s={t.source} /></td></tr>)}
        </tbody>
      </table></div></section>
      {src && <SourceDrawer sourceId={src} versionId={d.versionId} onClose={() => setSrc(null)} />}
    </div>
  );
}

interface UsersResp { users: { id: string; name: string; email: string; role: string; student_id: string | null; active: boolean }[]; assignments: { advisor_id: string; student_id: string }[]; students: { id: string; name: string }[] }

function UsersPage({ me }: { me: Me }) {
  const [d, setD] = useState<UsersResp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<UsersResp>("/admin/users").then(setD), []);
  useEffect(() => { load(); }, [load]);
  if (!d) return <p className="muted">Loading…</p>;
  const act = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); await load(); } catch (e) { setErr((e as Error).message); } };
  return (
    <div className="stack">
      <header className="page-head"><h1 className="h2">Roles & access</h1><p className="muted">Students see only their own record. Advisors see only assigned students. Administrators manage data and do not see student records. Every check runs on the server.</p></header>
      {err && <p className="error">{err}</p>}
      <section className="card"><div className="table-wrap"><table>
        <thead><tr><th>User</th><th>Role</th><th>Assigned students</th><th>Active</th></tr></thead>
        <tbody>{d.users.map((u) => (
          <tr key={u.id}>
            <td className="first">{u.name}<span className="block small muted">{u.email}</span></td>
            <td>
              <select value={u.role} onChange={(e) => act(() => api(`/admin/users/${u.id}`, { method: "PATCH", body: { role: e.target.value } }))} disabled={u.id === me.user?.id} aria-label={`Role for ${u.name}`}>
                <option value="student" disabled={!u.student_id}>student</option><option value="advisor">advisor</option><option value="admin">admin</option>
              </select>
            </td>
            <td>{u.role === "advisor" ? (
              <div className="chips">{d.students.map((s) => {
                const on = d.assignments.some((a) => a.advisor_id === u.id && a.student_id === s.id);
                const next = on ? d.assignments.filter((a) => a.advisor_id === u.id && a.student_id !== s.id).map((a) => a.student_id) : [...d.assignments.filter((a) => a.advisor_id === u.id).map((a) => a.student_id), s.id];
                return <label key={s.id} className="chip-check"><input type="checkbox" checked={on} onChange={() => act(() => api(`/admin/assignments/${u.id}`, { method: "PUT", body: { studentIds: next } }))} />{s.name}</label>;
              })}</div>
            ) : <span className="muted small">—</span>}</td>
            <td><input type="checkbox" checked={u.active} disabled={u.id === me.user?.id} onChange={(e) => act(() => api(`/admin/users/${u.id}`, { method: "PATCH", body: { active: e.target.checked } }))} aria-label={`Active: ${u.name}`} /></td>
          </tr>
        ))}</tbody>
      </table></div></section>
    </div>
  );
}
