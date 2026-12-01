import { useEffect, useState } from "react";
import { api, type Me } from "../api";
import { SourceDrawer } from "../components/SourceDrawer";

interface Applied { code: string; credits: number; grade: string | null; category: string; term: string; via?: string; note?: string }
interface Req { id: string; label: string; type: string; sourceId: string; minGrade: string | null; status: string; applied: Applied[]; missing: string[]; rejected: { code: string; reason: string }[]; notes: string[]; creditsNeeded: number | null; creditsApplied: number }
export interface RecordResp {
  student: { id: string; name: string; program: string; catalogYear: number; courses: { code: string; title: string; term: string; credits: number; grade: string | null; status: string; approval?: string | null; transferInstitution?: string | null; transferCode?: string | null; note?: string | null }[]; exceptions: { kind: string; course: string; requirement?: string | null; approval: string; note?: string | null }[] };
  program: { code: string; name: string; catalogYear: number; sourceId: string } | null;
  audit: { requirements: Req[]; credits: { verified: number; inProgress: number; pending: number; planned: number; required: number }; gpa: number | null; completeVerified: boolean; notes: string[]; unsupported: string[] } | null;
  versionId: string; versionLabel: string; inProgress: string[]; futureTerms: { code: string; name: string; published: boolean }[];
}

const LABEL: Record<string, string> = { complete: "Complete", in_progress: "In progress", planned: "Planned", pending: "Pending approval", incomplete: "Remaining", unsupported: "Manual check" };

export function ProgressPage({ me }: { me: Me }) {
  const [data, setData] = useState<RecordResp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => { api<RecordResp>(`/students/${me.user!.studentId}/record`).then(setData).catch((e) => setError(e.message)); }, [me]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading your record…</p>;
  const a = data.audit;
  const groups = ["incomplete", "pending", "in_progress", "unsupported", "complete"];
  const cr = a?.credits;
  const pct = (n: number) => `${Math.min(100, (n / (cr?.required || 1)) * 100)}%`;
  return (
    <div className="stack">
      <header className="page-head">
        <h1 className="h2">My progress</h1>
        <p className="muted">{data.program ? `${data.program.name} · catalog ${data.program.catalogYear}` : data.student.program} · official record, read-only · {data.versionLabel}</p>
      </header>
      {a && cr && (
        <section className="card">
          <div className="row between wrap">
            <h2 className="h3">Credits toward {cr.required}</h2>
            <span className="small muted">GPA {a.gpa ?? "n/a"}</span>
          </div>
          <div className="bar" role="img" aria-label={`${cr.verified} verified, ${cr.inProgress} in progress, ${cr.pending} pending of ${cr.required}`}>
            <span className="seg verified" style={{ width: pct(cr.verified) }} />
            <span className="seg inprog" style={{ width: pct(cr.inProgress) }} />
            <span className="seg pending" style={{ width: pct(cr.pending) }} />
          </div>
          <ul className="legend">
            <li><i className="sw verified" />Verified {cr.verified}</li>
            <li><i className="sw inprog" />In progress {cr.inProgress}</li>
            <li><i className="sw pending" />Pending {cr.pending}</li>
          </ul>
          {a.notes.map((n, i) => <p key={i} className="callout callout-cond small">{n}</p>)}
        </section>
      )}
      {a && groups.map((g) => {
        const reqs = a.requirements.filter((r) => r.status === g);
        if (!reqs.length) return null;
        return (
          <section key={g}>
            <h2 className="eyebrow">{LABEL[g]}</h2>
            <div className="req-grid">
              {reqs.map((r) => (
                <article key={r.id} className={`req-card req-${r.status}`}>
                  <header className="row between">
                    <h3 className="h4">{r.label}</h3>
                    <button className="cite" onClick={() => setSrc(r.sourceId)} aria-label={`Open source for ${r.label}`}>Source</button>
                  </header>
                  <p className="small muted">{r.type === "credits_from" ? `${r.creditsApplied} of ${r.creditsNeeded} credits` : r.type === "all_of" ? "All listed courses" : r.type}{r.minGrade ? ` · minimum ${r.minGrade}` : ""}</p>
                  {r.applied.length > 0 && <ul className="plain small">{r.applied.map((x) => <li key={x.code}><span className={`dot dot-${x.category}`} />{x.code} {x.grade ?? ""} <span className="muted">{x.category === "verified" ? "" : x.category.replace("_", " ")}{x.via ? ` · ${x.via}` : ""}</span></li>)}</ul>}
                  {r.missing.length > 0 && <p className="small"><strong>Still needed:</strong> {r.missing.join("; ")}</p>}
                  {r.rejected.map((x) => <p key={x.code} className="small warn-text">{x.reason}</p>)}
                  {r.notes.map((n, i) => <p key={i} className="small muted">{n}</p>)}
                </article>
              ))}
            </div>
          </section>
        );
      })}
      <section className="card">
        <h2 className="h3">Course record</h2>
        <div className="table-wrap" tabIndex={0}>
          <table>
            <thead><tr><th>Term</th><th>Course</th><th>Credits</th><th>Grade</th><th>Status</th></tr></thead>
            <tbody>
              {data.student.courses.map((c, i) => (
                <tr key={i}>
                  <td>{c.term}</td>
                  <td className="first">{c.code} <span className="muted">{c.title}</span></td>
                  <td>{c.credits}</td>
                  <td>{c.grade ?? <span className="muted">not posted</span>}</td>
                  <td>{c.status === "transfer" ? <>Transfer ({c.transferInstitution} {c.transferCode}) · <span className={`pill pill-${c.approval}`}>{c.approval}</span></> : c.status.replace("_", " ")}{c.note ? <span className="block small muted">{c.note}</span> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {data.student.exceptions.length > 0 && (
          <>
            <h3 className="h4">Overrides and substitutions</h3>
            <ul className="plain small">{data.student.exceptions.map((e, i) => <li key={i}>{e.kind.replace("_", " ")} · {e.course}{e.requirement ? ` → ${e.requirement}` : ""} · <span className={`pill pill-${e.approval}`}>{e.approval}</span> {e.note}</li>)}</ul>
          </>
        )}
      </section>
      {src && <SourceDrawer sourceId={src} versionId={data.versionId} onClose={() => setSrc(null)} />}
    </div>
  );
}
