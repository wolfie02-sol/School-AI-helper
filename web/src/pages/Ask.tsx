import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type Answer, type Me } from "../api";
import { AnswerView } from "../components/AnswerView";
import { ReviewDialog } from "../components/ReviewDialog";

const PERSONAL = [
  "If I withdraw from DS 340, what does it block? Can I still graduate next spring?",
  "What courses do I still need to finish my degree?",
  "Can I take DS 450 next semester with the prerequisites I already have?",
  "I switched programs. Which of my completed courses count toward my new program?",
  "Can this transfer credit satisfy my statistics requirement?",
  "Build me a two-semester plan with no more than four courses per semester.",
  "I started under an older catalog. Which requirements apply to me?",
  "Why does my degree audit show an elective missing even though I have enough total credits?",
];
const GENERAL = [
  "What happens if I withdraw from DS 340?",
  "Can I take DS 450 next semester?",
  "What are the requirements for the Data Science major?",
  "Does transfer credit count toward the statistics requirement?",
  "What is the withdrawal deadline this term?",
];

export function AskPage({ me }: { me: Me }) {
  const personal = me.user?.role === "student";
  const [q, setQ] = useState("");
  const [mode, setMode] = useState<"personal" | "general">(personal ? "personal" : "general");
  const [history, setHistory] = useState<Answer[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reviewFor, setReviewFor] = useState<Answer | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  async function ask(question: string) {
    if (question.trim().length < 3) return;
    setBusy(true); setError(null); setSent(null);
    try {
      const a = await api<Answer>("/ask", { body: { question, mode: personal ? mode : "general", institution: me.user?.institutionId ?? "northbridge" } });
      setHistory((h) => [a, ...h]);
      setQ("");
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <div className="ask-layout">
      <section className="ask-box card">
        <h1 className="h2">Ask an advising question</h1>
        {personal ? (
          <div className="segmented" role="radiogroup" aria-label="Advising mode">
            <button role="radio" aria-checked={mode === "personal"} className={mode === "personal" ? "on" : ""} onClick={() => setMode("personal")}>Use my record</button>
            <button role="radio" aria-checked={mode === "general"} className={mode === "general" ? "on" : ""} onClick={() => setMode("general")}>Policies only</button>
          </div>
        ) : (
          <p className="muted small">General advising: answers use published policies and the course catalog only. <Link to="/signin">Sign in</Link> to check your own record.</p>
        )}
        <form onSubmit={(e) => { e.preventDefault(); ask(q); }}>
          <label htmlFor="q" className="sr-only">Your question</label>
          <textarea
            id="q" ref={inputRef} rows={3} value={q} onChange={(e) => setQ(e.target.value)} maxLength={2000}
            placeholder="e.g. If I withdraw from DS 340, can I still graduate next spring?"
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(q); } }}
          />
          <div className="row between">
            <span className="muted small">{personal && mode === "personal" ? "Uses your official record (read-only)." : "No student record is used."}</span>
            <button className="btn primary" disabled={busy || q.trim().length < 3}>{busy ? "Checking…" : "Ask"}</button>
          </div>
        </form>
        <div className="suggestions" aria-label="Example questions">
          {(personal && mode === "personal" ? PERSONAL : GENERAL).map((s) => (
            <button key={s} className="chip" onClick={() => { setQ(s); ask(s); }} disabled={busy}>{s}</button>
          ))}
        </div>
      </section>

      <section className="answers">
        {error && <p className="error">{error}</p>}
        {sent && <p className="success">Review request sent. Your advisor will see it in their queue. <Link to="/my-reviews">View your requests</Link></p>}
        {busy && <div className="card skeleton">Checking your question against the school's rules…</div>}
        {history.length === 0 && !busy && (
          <div className="empty">
            <p>Answers appear here with the conclusion first, the requirements involved, and a numbered link for each school source.</p>
          </div>
        )}
        {history.map((a) => (
          <div key={a.id} className="qa">
            <p className="q-bubble">{a.question}</p>
            <AnswerView answer={a} onRequestReview={personal && a.mode === "personal" ? () => setReviewFor(a) : undefined} />
          </div>
        ))}
      </section>
      {reviewFor && <ReviewDialog answer={reviewFor} onClose={() => setReviewFor(null)} onDone={(id) => { setReviewFor(null); setSent(id); }} />}
    </div>
  );
}
