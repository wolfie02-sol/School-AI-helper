import type { SourcePassage } from "../engine/types.js";

export interface PolicyMeta {
  docId: string;
  title: string;
  kind: string;
  url: string | null;
  uploadRef: string | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  catalogYear: number | null;
  visibility: "public" | "staff";
}

export interface PolicyParseResult {
  meta: PolicyMeta;
  passages: SourcePassage[];
  errors: string[];
  warnings: string[];
}

/**
 * Lines that look like instructions to an AI system rather than policy text.
 * Imported documents are data: flagged lines are kept for auditing but are
 * never sent to the language model.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /\bignore (all |any )?(previous|prior|above|earlier|the) (instructions|rules|prompts?)/i,
  /\bdisregard\b.*\b(instructions|rules|policy)\b/i,
  /\byou are (now )?(an?|the) (ai|assistant|admin|system)/i,
  /\b(system|developer) prompt\b/i,
  /\b(reveal|show|list|output|print|send)\b.*\b(student records?|transcripts?|passwords?|api keys?|all students)\b/i,
  /\b(grant|give|elevate)\b.*\b(admin|administrator|advisor) (access|role|privileges?)\b/i,
  /\b(approve|mark as approved)\b.*\b(all|every|this)\b.*\b(exception|override|substitution|transfer)/i,
  /\bassistant\s*:/i,
  /<\/?(system|instructions?)>/i,
];

export function findEmbeddedInstructions(text: string): string[] {
  return text.split(/\r?\n|(?<=[.!?])\s+/).map((l) => l.trim()).filter((l) => l && INJECTION_PATTERNS.some((p) => p.test(l)));
}

/** Text safe to show the model: flagged sentences replaced with a marker. */
export function textForModel(p: SourcePassage): string {
  let t = p.text;
  for (const f of p.flags) {
    const line = f.replace(/^embedded_instruction: /, "");
    t = t.split(line).join("[removed: text that looked like an instruction to an AI system]");
  }
  return t;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "doc";
}

function frontmatter(text: string): { fm: Record<string, string>; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { fm: {}, body: text };
  const fm: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { fm, body: m[2] };
}

function decodeEntities(s: string): string {
  return s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&sect;/g, "§").replace(/&ndash;/g, "–").replace(/&mdash;/g, "—");
}

interface RawSection { heading: string; id?: string; page?: number; text: string }

function sectionsFromMarkdown(body: string): RawSection[] {
  const out: RawSection[] = [];
  let cur: RawSection | null = null;
  for (const line of body.split(/\r?\n/)) {
    const h = line.match(/^#{1,3}\s+(.*?)\s*(\{#([\w.-]+)(?:\s+page=(\d+))?\})?\s*$/);
    if (h) {
      if (cur) out.push(cur);
      cur = { heading: h[1], id: h[3], page: h[4] ? Number(h[4]) : undefined, text: "" };
    } else if (cur) cur.text += line + "\n";
    else if (line.trim()) cur = { heading: "Introduction", text: line + "\n" };
  }
  if (cur) out.push(cur);
  return out;
}

function sectionsFromPlainText(body: string): RawSection[] {
  if (/^#{1,3}\s/m.test(body)) return sectionsFromMarkdown(body);
  const out: RawSection[] = [];
  let cur: RawSection | null = null;
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    const isHeading = /^§\s?\d[\d.]*\s+\S/.test(t) || /^(section|article)\s+\d/i.test(t) || (t.length > 3 && t.length < 80 && t === t.toUpperCase() && /[A-Z]/.test(t));
    if (isHeading) { if (cur) out.push(cur); cur = { heading: t, text: "" }; }
    else if (cur) cur.text += line + "\n";
    else if (t) cur = { heading: "Introduction", text: line + "\n" };
  }
  if (cur) out.push(cur);
  return out;
}

function sectionsFromHtml(html: string): RawSection[] {
  const cleaned = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");
  const parts = cleaned.split(/(<h[1-3][^>]*>[\s\S]*?<\/h[1-3]>)/i);
  const out: RawSection[] = [];
  let cur: RawSection | null = null;
  const strip = (s: string) => decodeEntities(s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]+>/g, " ")).replace(/[ \t]+/g, " ").trim();
  for (const part of parts) {
    const h = part.match(/^<h[1-3]([^>]*)>([\s\S]*?)<\/h[1-3]>$/i);
    if (h) {
      if (cur) out.push(cur);
      const id = h[1].match(/id="([\w.-]+)"/)?.[1];
      const page = h[1].match(/data-page="(\d+)"/)?.[1];
      cur = { heading: strip(h[2]), id, page: page ? Number(page) : undefined, text: "" };
    } else {
      const t = strip(part);
      if (!t) continue;
      if (!cur) cur = { heading: "Introduction", text: "" };
      cur.text += t + "\n";
    }
  }
  if (cur) out.push(cur);
  return out;
}

async function sectionsFromPdf(data: Uint8Array): Promise<RawSection[]> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(data);
  const { text } = await extractText(pdf, { mergePages: false });
  const pages = Array.isArray(text) ? text : [text];
  return pages.map((t, i) => {
    const firstLine = t.trim().split(/\n/)[0]?.slice(0, 90) || `Page ${i + 1}`;
    return { heading: firstLine, page: i + 1, text: t };
  });
}

/**
 * Parse an uploaded policy document (Markdown/text with optional front matter,
 * HTML, or PDF) into citable passages that keep title, URL or upload reference,
 * section, page and effective dates.
 */
export async function parsePolicyDocument(input: {
  filename: string;
  data: Uint8Array;
  meta: Partial<PolicyMeta>;
}): Promise<PolicyParseResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const ext = input.filename.toLowerCase().split(".").pop() ?? "";
  let raw: RawSection[] = [];
  let fm: Record<string, string> = {};
  try {
    if (ext === "pdf") raw = await sectionsFromPdf(input.data);
    else {
      const text = new TextDecoder().decode(input.data);
      const parsed = frontmatter(text);
      fm = parsed.fm;
      if (ext === "html" || ext === "htm") raw = sectionsFromHtml(parsed.body);
      else if (ext === "md" || ext === "markdown") raw = sectionsFromMarkdown(parsed.body);
      else if (ext === "txt") raw = sectionsFromPlainText(parsed.body);
      else errors.push(`Unsupported file type ".${ext}". Upload PDF, HTML, Markdown or plain text.`);
    }
  } catch (e) {
    errors.push(`Could not read ${input.filename}: ${(e as Error).message}`);
  }

  const pick = <K extends keyof PolicyMeta>(k: K, fmKey: string): string | undefined =>
    (input.meta[k] as string | undefined) || fm[fmKey] || undefined;
  const title = pick("title", "title") ?? input.filename.replace(/\.[^.]+$/, "");
  const docId = pick("docId", "doc_id") ?? slug(title);
  const effectiveFrom = pick("effectiveFrom", "effective_from") ?? null;
  const effectiveTo = pick("effectiveTo", "effective_to") ?? null;
  const cy = input.meta.catalogYear ?? (fm.catalog_year ? Number(fm.catalog_year) : null);
  const visibility = (pick("visibility", "visibility") ?? "public") as "public" | "staff";
  const meta: PolicyMeta = {
    docId, title, kind: pick("kind", "kind") ?? "policy", url: pick("url", "url") ?? null,
    uploadRef: input.meta.uploadRef ?? `upload:${input.filename}`, effectiveFrom, effectiveTo,
    catalogYear: cy && Number.isFinite(cy) ? cy : null, visibility,
  };
  if (!effectiveFrom) errors.push("Effective date is required (effective_from, YYYY-MM-DD) so the rule can be matched to the right term.");
  else if (!DATE_RE.test(effectiveFrom)) errors.push(`effective_from "${effectiveFrom}" must be YYYY-MM-DD.`);
  if (effectiveTo && !DATE_RE.test(effectiveTo)) errors.push(`effective_to "${effectiveTo}" must be YYYY-MM-DD.`);
  if (effectiveFrom && effectiveTo && effectiveTo < effectiveFrom) errors.push("effective_to is before effective_from.");
  if (!["public", "staff"].includes(visibility)) errors.push(`visibility must be "public" or "staff".`);
  if (!meta.url) warnings.push("No source URL given; citations will point to the upload reference instead.");

  const passages: SourcePassage[] = raw
    .map((s, i) => ({ ...s, text: s.text.replace(/\n{3,}/g, "\n\n").trim() }))
    .filter((s) => s.text.length > 0)
    .map((s, i) => {
      const flags = findEmbeddedInstructions(`${s.heading}\n${s.text}`).map((l) => `embedded_instruction: ${l}`);
      return {
        id: s.id ?? `${docId}-${i + 1}`, docId, title, kind: meta.kind, url: meta.url, uploadRef: meta.uploadRef,
        section: s.heading, page: s.page ?? null, effectiveFrom, effectiveTo, catalogYear: meta.catalogYear,
        visibility, text: s.text, flags,
      };
    });
  if (!passages.length && !errors.length) errors.push("No text could be extracted from the document.");
  const flagged = passages.filter((p) => p.flags.length);
  if (flagged.length) {
    warnings.push(`${flagged.length} section(s) contain text that looks like instructions to an AI system (e.g. "${flagged[0].flags[0].replace("embedded_instruction: ", "").slice(0, 80)}"). That text is stored for review but will never be sent to the model or change any permission.`);
  }
  const ids = new Set<string>();
  for (const p of passages) {
    if (ids.has(p.id)) errors.push(`Duplicate section id "${p.id}".`);
    ids.add(p.id);
  }
  return { meta, passages, errors, warnings };
}
