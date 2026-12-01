import { useMemo, useState } from "react";
import type { Answer, AnswerTable } from "../api";
import { RichText } from "./RichText";
import { SourceDrawer } from "./SourceDrawer";

const STATUS: Record<Answer["status"], { label: string; cls: string; hint: string }> = {
  answered: { label: "Answered", cls: "ok", hint: "Checked against the configured rules." },
  conditional: { label: "Conditional", cls: "cond", hint: "Depends on something not yet final — see below." },
  needs_info: { label: "Need more information", cls: "info", hint: "Answer the follow-up to continue." },
  needs_review: { label: "Advisor review recommended", cls: "review", hint: "A person should look at this before you act." },
};

export function Table({ table, onCite, known }: { table: AnswerTable; onCite: (r: string) => void; known: Set<string> }) {
  return (
    <div className="table-wrap" tabIndex={0}>
      <table>
        <thead><tr>{table.columns.map((c, i) => <th key={i} scope="col">{c}</th>)}</tr></thead>
        <tbody>
          {table.rows.map((r, i) => (
            <tr key={i}>
              {r.map((cell, j) => (
                <td key={j} className={j === 0 ? "first" : undefined} style={j === 0 ? { whiteSpace: "pre" } : undefined}>
                  <RichText text={cell} onCite={onCite} known={known} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AnswerView({ answer, onRequestReview, compact }: { answer: Answer; onRequestReview?: () => void; compact?: boolean }) {
  const [open, setOpen] = useState<{ sourceId: string; versionId: string } | null>(null);
  const [showFacts, setShowFacts] = useState(false);
  const known = useMemo(() => new Set(answer.citations.map((c) => c.ref)), [answer]);
  const onCite = (ref: string) => {
    const c = answer.citations.find((x) => x.ref === ref);
    if (c) setOpen({ sourceId: c.sourceId, versionId: c.versionId });
  };
  const st = STATUS[answer.status];
  return (
    <article className="answer" aria-live="polite">
      <header className="answer-head">
        <span className={`status status-${st.cls}`}>{st.label}</span>
        <span className="muted small">
          {answer.mode === "personal" ? `Based on ${answer.context.studentName ?? "your"} record` : "General advising — no student record used"}
          {answer.context.catalogYear ? ` · catalog ${answer.context.catalogYear}` : ""} · {answer.context.versionLabel}
        </span>
      </header>
      <p className="conclusion"><RichText text={answer.conclusion} onCite={onCite} known={known} /></p>
      {answer.provider.simulated && <p className="sim-note">{answer.provider.note ?? "Demo mode: simulated wording."}</p>}

      {answer.followUp && answer.followUp !== answer.conclusion && (
        <div className="callout callout-info"><strong>Follow-up:</strong> {answer.followUp}</div>
      )}
      {answer.conflicts.length > 0 && (
        <div className="callout callout-review">
          <strong>Sources disagree</strong>
          <ul>{answer.conflicts.map((c, i) => <li key={i}><RichText text={c.description} onCite={onCite} known={known} /></li>)}</ul>
        </div>
      )}
      {(answer.missingInfo.length > 0 || answer.approvalsNeeded.length > 0) && (
        <div className="callout callout-cond">
          <strong>What could change this answer</strong>
          <ul>
            {answer.approvalsNeeded.map((m, i) => <li key={`a${i}`}><span className="tag">Approval</span> {m}</li>)}
            {answer.missingInfo.map((m, i) => <li key={`m${i}`}><span className="tag">Missing</span> <RichText text={m} onCite={onCite} known={known} /></li>)}
          </ul>
        </div>
      )}

      {answer.sections.map((s, i) => (
        <section key={i} className="answer-section">
          <h3 className="h3">{s.heading}</h3>
          {s.paragraphs.map((p, j) => <p key={j}><RichText text={p} onCite={onCite} known={known} /></p>)}
          {s.table && <Table table={s.table} onCite={onCite} known={known} />}
        </section>
      ))}

      {answer.citations.length > 0 && (
        <section className="answer-section">
          <h3 className="h3">Sources</h3>
          <ol className="sources">
            {answer.citations.map((c) => (
              <li key={c.ref}>
                <button className="source-link" onClick={() => setOpen({ sourceId: c.sourceId, versionId: c.versionId })}>
                  <span className="cite static">{c.ref}</span>
                  <span>
                    <strong>{c.title}</strong> — {c.section}{c.page ? `, p. ${c.page}` : ""}
                    <span className="muted small block">In effect from {c.effectiveFrom ?? "n/a"}{c.effectiveTo ? ` to ${c.effectiveTo}` : ""}</span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}

      {!compact && (
        <footer className="answer-foot">
          {answer.reviewRecommended && <p className="small"><strong>Why review is recommended:</strong> {answer.reviewReasons.join(" ")}</p>}
          <div className="row gap">
            {onRequestReview && (
              <button className={answer.reviewRecommended ? "btn primary" : "btn"} onClick={onRequestReview}>Request advisor review</button>
            )}
            <button className="btn ghost" onClick={() => setShowFacts((v) => !v)} aria-expanded={showFacts}>
              {showFacts ? "Hide" : "Show"} how this was calculated
            </button>
          </div>
          {showFacts && (
            <div className="facts">
              <p className="small muted">These are the verified results from the rules engine. The written explanation is generated from them; it does not add facts.</p>
              <pre>{JSON.stringify(answer.facts, null, 2)}</pre>
            </div>
          )}
        </footer>
      )}
      {open && <SourceDrawer sourceId={open.sourceId} versionId={open.versionId} institution={answer.context.institution.id} onClose={() => setOpen(null)} />}
    </article>
  );
}
