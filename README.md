# School AI Helper — academic advising assistant

Students ask advising questions in plain language. The app checks each question against the school's own rules and the student's record with deterministic code. It then explains the result with a citation for every key claim, and sends unclear or conflicting cases to an advisor.

> **Everything here is fictional.** "Northbridge State University" and "Lakeshore College" are made-up institutions. All students, grades, policies and URLs are synthetic seed data for development.

## Quick start

Requires Node.js 20+ (tested on 22). No database server is needed: by default the app uses an embedded PostgreSQL (PGlite) stored in `./data/pglite`.

```bash
npm install
```

```bash
npm run seed        # resets ./data/pglite and loads the synthetic seed data
```

```bash
npm run build && npm run start     # production build served by the API at http://localhost:3001
```

For development with hot reload (API on :3001, UI on http://localhost:5173):

```bash
npm run dev
```

The demo date matters, because terms, deadlines and "next semester" are computed from it. The seed data is set in Fall 2026. To pin the date:

```bash
APP_TODAY=2026-12-01 npm run start
```

### Using PostgreSQL instead of the embedded database

```bash
cp .env.example .env   # then set DATABASE_URL=postgres://user:pass@localhost:5432/advising
```

```bash
DATABASE_URL=postgres://advising:advising@localhost:5432/advising npm run seed
```

### Turning on the language model

Demo mode is the default: answers are worded from templates over the verified results, and the UI labels this ("Demo mode"). To have Claude write the explanations:

```bash
LLM_PROVIDER=anthropic ANTHROPIC_API_KEY=sk-ant-... npm run start
```

`ANTHROPIC_MODEL` defaults to `claude-opus-5-5`. If the API call fails, the answer falls back to the templated wording and says so.

### Tests

```bash
npm test             # 32 integration tests on an in-memory database
npm run typecheck
```

Running `DATABASE_URL=... npm test` runs the same tests against real PostgreSQL. **The tests wipe that database**, so point them at a throwaway one.

`npx tsx scripts/ask.ts "u-maya:If I withdraw from DS 340, what does it block?"` prints an answer from the command line (`anon:` for no sign-in).

## Demo path

Every demo user's password is `demo`. The sign-in page lists them all.

1. Sign in as **Maya Chen** (student). Ask *"If I withdraw from DS 340, what does it block? Can I still graduate next spring?"*
   - **Conclusion:** DS 450 (Capstone) would be blocked, and graduation would move from Spring 2027 to Spring 2028 (tentative, because the Fall 2027 schedule is not published).
   - **Plan comparison:** staying enrolled vs. withdrawing.
   - **Conflict:** the catalog requires DS 340 to be completed first, but the department handbook allows concurrent enrollment with permission. Under that permission she could still finish in Spring 2027, so the answer is marked **Advisor review recommended**.
   - Click **S2** to open the catalog rule with its effective dates and data version. Click **Show how this was calculated** to see the raw engine results.
   - Click **Request advisor review** and choose what to share.
2. **Compare plans**: plan A (stay) vs. plan B (withdraw); changed rows are highlighted. **My progress** shows completed, in-progress and remaining requirements, with verified, in-progress and pending credits shown separately.
3. Sign in as **Dr. Rosa Alvarez** (advisor). Open the request to see the escalation reason, matched rules with effective dates, calculations, unresolved items and shared plans. Add an *internal* note and a *visible to student* note, then resolve. Back as Maya, **Reviews** shows only the student-visible note and the resolution.
4. Sign in as **Sam Okafor** (admin). Under **Data & imports**:
   - Choose `courses-invalid.csv` and click **Validate & preview**: row-level errors appear and nothing is staged.
   - Choose `offerings-2027fa.csv`: a preview of the 5 added offerings appears. **Publish**; Fall 2027 offerings in plans now show "scheduled" instead of "unknown".
   - Choose `policy-late-withdrawal.html`: the embedded "ignore all previous instructions…" line is flagged and kept out of the model's input.
   - **Published rules** shows the source behind every rule. **Roles & access** manages roles and advisor assignments.

Other students to try: **Jordan Rivera** (switched from Biology, pending transfer statistics credit, C- in MATH 151, ungraded course) and **Priya Natarajan** (2023 catalog; enough total credits but a missing elective).

## What it answers

| Question | How it is decided |
|---|---|
| What do I still need? | Degree audit for the student's program and catalog year |
| Can I take X next semester? | Nested AND/OR prerequisites with minimum grades, corequisites, overrides, offering for that term |
| If I withdraw, what does it block? | Hypothetical copy of the record, downstream prerequisite chain, two plans compared, policy conflicts |
| I switched programs — what counts? | Audit against the new and the old program, course by course |
| Does this transfer credit satisfy statistics? | Equivalency status and minimum grade; pending is never counted |
| Two-semester plan, max N courses | Term planner that respects the limit, prerequisites, corequisites and published offerings; unpublished schedules are "unknown" |
| Which catalog applies to me? | Catalog-year rules, side-by-side with the current catalog |
| Why is an elective missing despite enough credits? | Explains each elective candidate: below minimum grade, already used for another requirement, or a pending substitution |

Questions that match no rule type fall back to searching the policies. Without sign-in, the same questions get general answers from catalog and policy data only.

## Architecture

```
web/ (React + Vite)           Student · Advisor · Administrator workspaces
server/
  routes/                     Express API; every record and retrieval request is checked on the server
  auth.ts                     Signed session cookie; canAccessStudent() is the single record-access check
  advising/
    intent.ts                 Deterministic intent + entity extraction (course codes, term, limits)
    retrieval.ts              Applicability filter (institution, visibility, catalog year, effective date) → BM25 ranking
    orchestrator.ts           Runs the engine, builds the cited draft answer, flags missing info/approvals/conflicts
    llm.ts                    Provider interface: DemoProvider (templates) | AnthropicProvider (wording only)
  engine/                     Pure functions, no I/O: prerequisites, audit, planner, scenarios, conflicts
  imports/                    CSV validation + diff; PDF/HTML/text policy parsing and instruction flagging
  db.ts, repo.ts              PostgreSQL schema and queries (pg or PGlite)
data/seed/                    Synthetic institutions: CSVs, policy documents, people.json
samples/imports/              Sample files for the admin import screen
tests/acceptance.test.ts      Integration tests for each acceptance check
```

**How an answer is produced:**

1. **Context.** The institution and student come from the session, never from the question text. Program, catalog year and term come from the record and the question.
2. **Retrieval.** Passages are filtered by institution, data version and visibility in SQL. They are then filtered by applicability: program rules by catalog year, everything else by effective date for the term in question. Only then are they ranked.
3. **Deterministic checks.** The engine evaluates eligibility, credits, prerequisite chains and what-if plans. Hypothetical scenarios run on a deep copy of the record.
4. **Explanation.** The model receives only the verified results (no names or IDs) and the retrieved excerpts, labeled `[S1]`… Citation labels that weren't retrieved are removed. Tables, statuses and flags always come from the engine.
5. **Escalation.** A conflict between sources that changes the outcome marks the answer *needs review*. Missing grades, pending approvals, unknown offerings and unsupported requirement types make it *conditional* and are listed.

### Data model

Catalog data is versioned. Each `catalog_versions` row holds one institution's validated structured data: terms (calendar and withdrawal deadlines), courses (credits, prerequisite expression, corequisites, attributes, typical terms), offerings, transfer equivalencies, programs by catalog year with requirements, and policy rules. Each version also has its own copy of the `sources` passages (title, URL or upload reference, section, page, effective dates, visibility). Imports create a **draft** version, which an admin previews and then **publishes**. The previous version is archived, so old citations still open the version they used.

Student data (`students`, `student_courses`, `student_exceptions`) is a read-only copy of the student information system. Course statuses are `completed`, `in_progress`, `withdrawn` and `transfer` (with `approved`, `pending` or `denied`). Hypothetical courses only ever exist as `planned` inside a scenario. Overrides and substitutions carry an explicit approval status. Credit is reported as **verified**, **in progress**, **pending** and **planned**, never merged.

Supported requirement types: `all_of`, `choose_n`, `credits_from` (attribute or course list, with minimum grade). Any other type (for example `residency` in the Biology program) is stored, shown as **Needs manual review**, and never treated as met.

### CSV formats

| File | Columns |
|---|---|
| terms | `code,name,start_date,end_date,withdraw_deadline,offerings_published,source_id` |
| courses | `code,title,credits,prerequisites,corequisites,attributes,typical_terms,source_id` |
| offerings | `course_code,term,status,source_id` |
| equivalencies | `external_institution,external_code,external_title,local_code,status,min_grade,effective_from,source_id` |
| programs | `program_code,catalog_year,name,total_credits,min_gpa,default_min_grade,source_id` |
| requirements | `program_code,catalog_year,requirement_id,label,type,courses,n,credits,attribute,min_grade,source_id` |
| policy_rules | `rule_id,topic,subject,value,source_id` |

Lists use `;`. Prerequisites look like `DS 200 [C] AND (MATH 210 [C] OR MATH 152 [C])`. An optional `action` column (`upsert` or `delete`) controls row handling. Validation covers required columns, types, dates, grades, course-code format, duplicate keys, unknown courses, terms and programs, and prerequisite cycles. Each error names its row and column. Policy rules that disagree on the same topic and subject are reported as conflicts.

Policy documents can be `.pdf` (one passage per page), `.html` (split at `h1`–`h3`; `id` and `data-page` are kept), `.md`, or `.txt` (split at headings such as `§7.1 TITLE`; front matter is optional). An effective date is required.

## Security and privacy

- **Two modes.** General advising uses only policies and catalog data. Personalized advising requires a session that passes `canAccessStudent()`: students see only their own record, advisors only assigned students at their own institution, and administrators none.
- **Enforced everywhere.** The check runs on every student endpoint, on chat with a `studentId`, and on review requests. Search and sources are filtered by institution and visibility in SQL. Each record access is written to `audit_events` (who, which record, allowed or denied), never the contents.
- **Model boundary.** The model never gets database access, student names or IDs, and cannot change anything. It only rewords verified results.
- **Imported text is data.** Lines that look like instructions to an AI (for example "ignore previous instructions", "grant admin access", "approve all exceptions") are flagged at import, shown to admins, and replaced before any text reaches the model.
- **Read-only.** The app never enrolls students, approves exceptions or edits records. An advisor's "resolve" only records a note.
- **Logs.** Request logs contain method, path with IDs redacted, status and timing. Question text and names are not logged.

## Verification status

| Area | Status |
|---|---|
| All 10 acceptance checks | **Verified** by `tests/acceptance.test.ts` (32 tests), passing on embedded PGlite and on PostgreSQL 16 |
| Full UI path (student, advisor, admin, phone viewport) | **Verified** in Chromium with Playwright against the running app: no console errors, no horizontal scroll on iPhone 13 size, internal notes hidden from the student |
| Demo explanations | Templated wording over verified results; labeled **Demo mode** in the UI |
| Claude explanations (`LLM_PROVIDER=anthropic`) | Type-checked and wired; the fallback with no key is verified. **Not verified against the live API** because no API key was available in the build environment |
| Students, grades, catalogs, policies | **Synthetic demo data** |
| SIS, SSO, real catalog feeds | **Need a real school integration.** Demo sign-in uses a shared password; SIS data is seeded rather than synced |

## Assumptions and limits

- Program totals are "major and supporting coursework" (46–48 credits). General education is counted only toward total credits.
- One requirement per course within a program, as configured in `institution.json`.
- Plans assume in-progress courses finish with the required grade, and say so.
- An offering counts as "scheduled" only when it is published. An unpublished term is "unknown" if the course's typical season matches, otherwise "not offered". A published term without a listed offering means not offered.
- The planner is greedy: it prioritizes courses that unlock more remaining courses. It is a planning aid, not an optimizer, and it doesn't model section times or caps.
- Policy conflicts are detected from the structured `policy_rules` table (same topic and subject, different value), not inferred from free text.
- Intent detection uses keywords and covers the question types listed above. Others fall back to policy search.
- Repeated courses use the best attempt for requirements. GPA uses all graded completed attempts (no repeat-replacement policy).
- Demo sign-in (`/api/demo-users`, password `demo`) is for development; set `DEMO_LOGIN=false` and use SSO in production.
