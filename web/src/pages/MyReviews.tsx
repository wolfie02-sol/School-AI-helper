import { useEffect, useState } from "react";
import { api } from "../api";

interface ReviewListItem { id: string; status: string; question: string | null; reasons: string[]; createdAt: string; resolvedAt: string | null }
interface ReviewDetail extends ReviewListItem { resolution: string | null; notes: { id: number; author: string; visibility: string; body: string; createdAt: string }[]; shared: { sharedParts?: Record<string, boolean>; note?: string | null } }

export function MyReviewsPage() {
  const [items, setItems] = useState<ReviewListItem[] | null>(null);
  const [sel, setSel] = useState<ReviewDetail | null>(null);
  useEffect(() => { api<ReviewListItem[]>("/reviews").then(setItems); }, []);
  async function open(id: string) { setSel(await api<ReviewDetail>(`/reviews/${id}`)); }
  return (
    <div className="stack">
      <header className="page-head"><h1 className="h2">My review requests</h1><p className="muted">Notes your advisor shares with you appear here.</p></header>
      {items === null ? <p className="muted">Loading…</p> : items.length === 0 ? <div className="empty"><p>No review requests yet. Ask a question, then choose “Request advisor review”.</p></div> : (
        <div className="split">
          <ul className="list">
            {items.map((r) => (
              <li key={r.id}><button className={`list-item ${sel?.id === r.id ? "on" : ""}`} onClick={() => open(r.id)}>
                <span className={`pill pill-${r.status}`}>{r.status.replace("_", " ")}</span>
                <span className="list-title">{r.question ?? "(question not shared)"}</span>
                <span className="small muted">{new Date(r.createdAt).toLocaleString()}</span>
              </button></li>
            ))}
          </ul>
          {sel && (
            <article className="card">
              <h2 className="h3">{sel.question ?? "Review request"}</h2>
              <p className="small muted">You shared: {Object.entries(sel.shared.sharedParts ?? {}).filter(([, v]) => v).map(([k]) => k).join(", ") || "only your note"}</p>
              {sel.resolution && <div className="callout callout-ok"><strong>Resolution</strong><p>{sel.resolution}</p></div>}
              <h3 className="h4">Notes from your advisor</h3>
              {sel.notes.length === 0 ? <p className="small muted">No notes yet.</p> : sel.notes.map((n) => <div key={n.id} className="note-item"><p>{n.body}</p><span className="small muted">{n.author} · {new Date(n.createdAt).toLocaleString()}</span></div>)}
            </article>
          )}
        </div>
      )}
    </div>
  );
}
