import { Fragment } from "react";

/** Renders text, turning [S1]-style references into buttons that open the cited source. */
export function RichText({ text, onCite, known }: { text: string; onCite?: (ref: string) => void; known?: Set<string> }) {
  const parts = text.split(/(\[S\d+\])/g);
  return (
    <>
      {parts.map((p, i) => {
        const m = p.match(/^\[(S\d+)\]$/);
        if (!m) return <Fragment key={i}>{p}</Fragment>;
        if (known && !known.has(m[1])) return null;
        return (
          <button key={i} type="button" className="cite" onClick={() => onCite?.(m[1])} aria-label={`Open source ${m[1]}`}>
            {m[1]}
          </button>
        );
      })}
    </>
  );
}
