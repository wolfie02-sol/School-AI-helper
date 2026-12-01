// Domain types shared by the importers, the rules engine and the API.

export type Grade = string; // "A", "B-", "P", "W", "I" ...

/** Nested prerequisite rule: a course leaf with optional minimum grade, or AND/OR groups. */
export type PrereqRule =
  | { course: string; minGrade?: Grade }
  | { all: PrereqRule[] }
  | { any: PrereqRule[] };

export interface Course {
  code: string;
  title: string;
  credits: number;
  prereq: PrereqRule | null;
  prereqText: string;
  coreqs: string[];
  attributes: string[];
  typicalTerms: string[]; // "FA" | "SP" | "SU"
  sourceId: string;
}

export interface Term {
  code: string; // e.g. 2027SP
  name: string;
  start: string;
  end: string;
  withdrawDeadline: string | null;
  offeringsPublished: boolean;
  sourceId: string;
}

export interface Offering {
  course: string;
  term: string;
  status: "scheduled" | "cancelled";
  sourceId: string;
}

export interface Equivalency {
  externalInstitution: string;
  externalCode: string;
  externalTitle: string;
  localCode: string;
  status: "approved" | "pending" | "denied";
  minGrade: Grade | null;
  effectiveFrom: string;
  sourceId: string;
}

export type SupportedRequirementType = "all_of" | "choose_n" | "credits_from";

export interface Requirement {
  id: string;
  label: string;
  type: SupportedRequirementType | string; // unknown types are flagged as unsupported
  courses: string[];
  n: number | null;
  credits: number | null;
  attribute: string | null;
  minGrade: Grade | null;
  sourceId: string;
}

export interface Program {
  code: string;
  catalogYear: number;
  name: string;
  totalCredits: number;
  minGpa: number;
  defaultMinGrade: Grade;
  sourceId: string;
  requirements: Requirement[];
}

export interface PolicyRule {
  id: string;
  topic: string;
  subject: string;
  value: string;
  sourceId: string;
}

export interface InstitutionSettings {
  currentTerm: string;
  defaultMaxCoursesPerTerm: number;
  passingGrade: Grade;
  passCountsAs: Grade;
  minGpa: number;
  doubleCounting: "one_requirement_per_course";
  staleAfterDays: number;
}

/** A published (or draft) catalog version: all structured data for one institution. */
export interface CatalogBundle {
  institutionId: string;
  settings: InstitutionSettings;
  terms: Term[];
  courses: Course[];
  offerings: Offering[];
  equivalencies: Equivalency[];
  programs: Program[];
  policyRules: PolicyRule[];
  /** ISO timestamp per data kind, for freshness reporting. */
  freshness: Record<string, string>;
}

export interface SourcePassage {
  id: string;
  docId: string;
  title: string;
  kind: string;
  url: string | null;
  uploadRef: string | null;
  section: string;
  page: number | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  catalogYear: number | null;
  visibility: "public" | "staff";
  text: string;
  flags: string[];
}

export type RecordStatus = "completed" | "in_progress" | "withdrawn" | "transfer" | "planned";

export interface CourseRecord {
  code: string;
  term: string;
  credits: number;
  grade: Grade | null;
  status: RecordStatus;
  transferInstitution?: string | null;
  transferCode?: string | null;
  approval?: "approved" | "pending" | "denied" | null;
  note?: string | null;
}

export interface StudentException {
  kind: "substitution" | "waiver" | "prereq_override";
  requirement?: string | null;
  course: string;
  substitute?: string | null;
  approval: "approved" | "pending" | "denied";
  approvedBy?: string | null;
  note?: string | null;
  sourceRef?: string | null;
}

export interface StudentRecord {
  id: string;
  institutionId: string;
  name: string;
  program: string;
  catalogYear: number;
  entryTerm: string;
  priorProgram?: string | null;
  priorCatalogYear?: number | null;
  programChangeTerm?: string | null;
  expectedGradTerm?: string | null;
  courses: CourseRecord[];
  exceptions: StudentException[];
}
