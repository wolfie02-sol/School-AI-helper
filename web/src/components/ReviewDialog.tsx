import { useState } from "react";
import { api, type Answer } from "../api";

export function ReviewDialog({ answer, onClose, onDone }: { answer: Answer; onClose: () => void; onDone: (id: string) => void }) {
  const [share, setShare] = useState({ question: true, answer: true, evidence: true, scenario: !!answer.scenario });
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const items: { key: keyof typeof share; label: string; detail: string; disabled?: boolean }[] = [
    { key: "question", label: "My question", detail: `“${answer.question}”` },
    { key: "answer", label: "The answer and what could change it", detail: "Conclusion, missing information, approvals and conflicts." },
    { key: "evidence", label: "Evidence and calculations", detail: "Cited rules with effective dates and the rules-engine results." },
    { key: "scenario", label: "What-if plans", detail: answer.scenario ? "The hypothetical plans and comparison." : "No what-if plan in this answer.", disabled: !answer.scenario },
  ];
  async function submit() {
    setBusy(true); setError(null);
    try {
      const r = await api<{ id: string }>("/reviews", { body: { answerId: answer.id, note: note || undefined, share } });
      onDone(r.id);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <div className="drawer-backdrop center" onClick={onClose}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="rv-title" onClick={(e) => e.stopPropagation()}>
        <h2 id="rv-title" className="h2">Request advisor review</h2>
        <p className="muted small">Your assigned advisor already has access to your academic record. Choose what else to share from this conversation.</p>
        {answer.reviewReasons.length > 0 && <p className="callout callout-review small">{answer.reviewReasons.join(" ")}</p>}
        <fieldset className="checks">
          <legend className="sr-only">What to share</legend>
          {items.map((it) => (
            <label key={it.key} className={`check ${it.disabled ? "disabled" : ""}`}>
              <input type="checkbox" checked={share[it.key]} disabled={it.disabled} onChange={(e) => setShare({ ...share, [it.key]: e.target.checked })} />
              <span><strong>{it.label}</strong><span className="block small muted">{it.detail}</span></span>
            </label>
          ))}
        </fieldset>
        <label className="field">
          <span>Note to your advisor (optional)</span>
          <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} placeholder="Anything else they should know?" />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="row gap end">
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={submit} disabled={busy}>{busy ? "Sending…" : "Send request"}</button>
        </div>
      </div>
    </div>
  );
}
