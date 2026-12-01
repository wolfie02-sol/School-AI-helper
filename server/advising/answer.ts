// Answer shape returned by /api/ask. Shared (type-only) with the web client.

export interface Citation {
  ref: string; // "S1"
  sourceId: string;
  versionId: string;
  versionLabel: string;
  title: string;
  section: string;
  page: number | null;
  url: string | null;
  uploadRef: string | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  excerpt: string;
}

export interface AnswerTable {
  title?: string;
  columns: string[];
  rows: string[][];
}

export interface AnswerSection {
  heading: string;
  paragraphs: string[];
  table?: AnswerTable;
}

export type AnswerStatus = "answered" | "conditional" | "needs_info" | "needs_review";

export interface Answer {
  id: string;
  question: string;
  mode: "general" | "personal";
  intent: string;
  status: AnswerStatus;
  conclusion: string;
  sections: AnswerSection[];
  requirementsAffecting: { label: string; status: string; ref: string }[];
  missingInfo: string[];
  approvalsNeeded: string[];
  conflicts: { description: string; refs: string[] }[];
  followUp: string | null;
  reviewRecommended: boolean;
  reviewReasons: string[];
  unsupported: string[];
  citations: Citation[];
  context: {
    institution: { id: string; name: string; fictional: boolean };
    versionId: string;
    versionLabel: string;
    studentId: string | null;
    studentName: string | null;
    program: string | null;
    catalogYear: number | null;
    term: { code: string; name: string } | null;
  };
  provider: { name: string; simulated: boolean; model?: string; note?: string };
  /** Verified deterministic results behind the answer (shown in the evidence panel and to advisors). */
  facts: Record<string, unknown>;
  scenario?: { plans: unknown[]; comparison: unknown } | null;
  createdAt: string;
}
