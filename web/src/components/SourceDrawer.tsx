import { useEffect, useState } from "react";
import { api } from "../api";

interface SourceResp {
  passage: { id: string; title: string; section: string; page: number | null; url: string | null; uploadRef: string | null; effectiveFrom: string | null; effectiveTo: string | null; text: string; kind: string; flagged: boolean; versionId: string };
  version: { label: string; status: string; published_at: string | null };
  history: { version_id: string; label: string; status: string; effective_from: string | null; effective_to: string | null }[];
  institution: { name: string; fictional: boolean };
}

const fmt = (d: string | null | Date) => (d ? String(d).slice(0, 10) : null);

export function SourceDrawer({ sourceId, versionId, institution, onClose }: { sourceId: string; versionId?: string; institution?: string; onClose: () => void }) {
  const [data, setData] = useState<SourceResp | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setData(null); setError(null);
    const qs = new URLSearchParams();
    if (versionId) qs.set("version", versionId);
    if (institution) qs.set("institution", institution);
    api<SourceResp>(`/sources/${encodeURIComponent(sourceId)}?${qs}`).then(setData).catch((e) => setError(e.message));
  }, [sourceId, versionId, institution]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const p = data?.passage;
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-label="Source" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <span className="eyebrow">School source</span>
          <button className="icon-btn" onClick={onClose} aria-label="Close">×</button>
        </div>
        {error && <p className="error">{error}</p>}
        {!data && !error && <p className="muted">Loading…</p>}
        {p && data && (
          <>
            <h2 className="drawer-title">{p.title}</h2>
            <p className="drawer-section">{p.section}{p.page ? ` · page ${p.page}` : ""}</p>
            <dl className="meta-grid">
              <dt>In effect</dt><dd>{fmt(p.effectiveFrom) ?? "not stated"} → {fmt(p.effectiveTo) ?? "no end date"}</dd>
              <dt>Data version</dt><dd>{data.version?.label} <span className={`pill pill-${data.version?.status}`}>{data.version?.status}</span></dd>
              <dt>Location</dt><dd>{p.url ? <a href={p.url} target="_blank" rel="noreferrer">{p.url}</a> : p.uploadRef}</dd>
            </dl>
            {data.institution.fictional && <p className="note">Fictional institution — this URL is illustrative and does not resolve.</p>}
            {p.flagged && <p className="warn">Part of this document looked like instructions to an AI system. That text is shown here for review but is never sent to the language model.</p>}
            <blockquote className="source-text">{p.text}</blockquote>
            {data.history.length > 1 && (
              <>
                <h3 className="h3">Versions of this passage</h3>
                <ul className="plain">
                  {data.history.map((h) => (
                    <li key={h.version_id}>{h.label} <span className={`pill pill-${h.status}`}>{h.status}</span></li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
