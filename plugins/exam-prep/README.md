# Exam prep

A community plugin for exam preparation: an exam with a scope contract and a topic roadmap, readiness on six dimensions,
timed mock exams (rubric hidden, AI hints locked), a solved paper (a GoodNotes PDF export, or photos) graded page by page
against the rubric, and a debrief that feeds practice.

## Credit

The design, the rules and the prompts come from **lukemxlr/learnharness** (AGPL-3.0-only, by "Luke"), a fork of LearnHarness
0.7.0 with an exam-preparation platform built into the app. This plugin re-implements that feature against the public plugin
API so it can be installed on upstream LearnHarness without a fork, and could be offered upstream. Where code, prompts or rules
are adapted, the file header says which fork file they come from; they stay under AGPL-3.0-only (see `LICENSE`).

| Fork source (`lukemxlr/learnharness`) | Here |
| --- | --- |
| `src/agent/subagents/exam-generator.ts` (rules, schema, template paper) | `src/generate.cjs` |
| `src/agent/subagents/exam-grader.ts` (grading principles, normalisation, batching, regrade) | `src/grade.cjs` |
| `src/agent/subagents/scope-architect.ts` (plan step) | `src/plan.cjs` |
| `src/core/learner/status.ts`, `src/core/goals/readiness.ts`, `src/core/goals/dag.ts` | `src/readiness.cjs`, `src/dag.cjs` |
| `src/core/exams-sim/scoring.ts`, `src/core/contracts/exam-sim.ts` (sanitize gate, page rules) | `src/scoring.cjs` |
| `src/server/pdf-page-inspector.ts`, GoodNotes mapping in `src/server/exam-sim.ts` | `src/pdf.cjs` |
| `components/exams*`, `components/exams-sim/*` | `src/main.js` (new, much smaller, plain DOM + host widgets) |

## What it does

- **Exams.** Title, course, date (an exam or a self-paced goal), what it covers, material (notes, a syllabus, a past paper:
  PDF or text). Listed on the **Exams** page (sidebar).
- **Study plan.** A model builds the **scope contract** (included and excluded topics, permitted aids, format) and a **roadmap**
  (modules, topics with prerequisites, optional and capstone topics). Everything is editable.
- **Readiness on six dimensions, not one percentage**: scope coverage, independent mastery, weak spots, retention, mock exams,
  and evidence confidence (low evidence is said, not hidden). Per topic: not started, with hints, getting there, confident,
  needs practice. *Confident* needs two unassisted solved checks at least 24 h apart with no setback in between; a hinted solve
  plus one later unassisted solve is "getting there"; a refresh is due after 12 days (4 when getting there, 2 in the last 3 days
  before the exam). Same rules as the fork.
- **Timed mock exams.** The paper has tasks with points, a hidden rubric and a model solution, which stay on the server until the exam is
  graded (`get-sim` strips them). Hints are locked: the exam is a page of its own, no tutor is in it, and the tutor is told
  (`exam_status`) not to help with a mock exam in progress. Countdown you can hide, task navigation, flag for review, Markdown
  and LaTeX answers with a preview, autosave (a local copy at once, the server shortly after; an older save never overwrites a
  newer one), resume after a reload.
- **Solved paper.** Print the paper (browser Print, Save as PDF), solve it in GoodNotes or on paper, upload the PDF export or
  photos. Pages are rendered with poppler, each page is linked to a task ("Task N" in its text layer, else by order, else by you),
  blank pages are graded only if you say they hold work. The grader looks at each page with a `view_page` tool, must transcribe what
  it read, and flags a task for your check instead of guessing.
- **Grading.** Criterion by criterion with partial credit, other valid methods accepted, error split (conceptual, execution, careless,
  omitted), points rounded to halves. **Clarify and re-check** (your note is treated as untrusted input), **adjust the score**
  yourself (audited, never counted as an independent proof), confirm that a page is intentionally blank.
- **Debrief.** Where points were lost and why, advice by error kind, and a button that starts a practice session with those topics as
  its first message. **Apply the results to my readiness** is a separate, explicit step: tasks still waiting for your check stay out.
- **For the tutor** (teacher, practice, prober): `exam_status` (dates, readiness per topic, next recommended topic, where points were lost
  in the last graded mock exam, never questions, rubrics or solutions) and a short instruction not to help with a mock exam in progress.

## Using the learner's course data (optional)

The plugin works on what you paste or upload and needs nothing else. Another plugin can offer more by registering a **material
provider** in a process-wide registry (`globalThis[Symbol.for('learnharness.exam-prep.providers')]`, a `Map` of id to provider):
a course list, the course's topic list, **past tests, quizzes and exercises with their pictures and answer keys**, exam dates
(for example from the course site), practice records, open mistakes and notes. See the contract at the top of `src/providers.cjs`.
With a provider:

- the exam form suggests dates and the plan aligns topics with the course's own topic list (`libraryTopics`);
- a mock exam is **built from real past problems of the course** (the generator reads each candidate with its picture and its posted
  solution, keeps its wording, takes the rubric from the key, and the learner sees the original figure beside the task);
- practice records and open mistakes feed readiness for the matching topics.

The plugin API has no plugin-to-plugin call, so this is a convention between plugins that trust each other (all plugins are trusted
local code). If upstream adds a service registry, `src/providers.cjs` is the only place to change. The `aleph-bridge` plugin in this
repository offers such a provider.

## Differences from the fork (and why)

- **Evidence base.** The fork derives readiness from its "learner memory" (competencies, an evidence ledger, a curator subagent), which
  upstream does not have and which would be a separate feature. Here each roadmap topic carries its own evidence: rubric-graded mock-exam
  tasks that the learner applied, plus practice records and mistakes a provider reports. The status rules are the fork's.
- **Past papers.** The fork writes new tasks from reference excerpts; this plugin can also build the paper from the course's real
  problems, with their figures (tasks carry a figure).
- **Print to PDF in the browser** instead of server-side Chromium (`puppeteer-core`): the printable page is rendered by the host's Markdown
  (math included) and opened in a new window.
- **Page rendering with poppler** (`pdftoppm`, `pdftotext`, `pdfinfo`) instead of pdfjs + `@napi-rs/canvas`. Without poppler PDFs are refused with
  a clear message and photos still work. Page classes are coarser (blank, text layer, no text layer); the fork also detects ink strokes and
  annotations from the PDF operators.
- **Workers instead of in-app subagents.** Generation and grading run as plugin workers with a result schema and correction turns; the
  grader sees pages through a tool, and its result is refused until it has looked at every page mapped to a graded task.
- **Models.** One model slot choice (Settings, Community plugins, Exam prep) instead of five background roles. The vision slot is used when
  the chosen model cannot read images.
- **Timer** counts while the exam page is open (as the fork's does); it is not a wall clock.
- Browser `confirm()` is used for submit and delete confirmations.

## Not ported (deferred)

Study Plan Coach chat and the multi-round clarifying questions of the architect; the roadmap graph view (the plan is a grouped list);
the `/activity` page and activity index; the learner-memory pages and curator; the dashboard start page; server-side Chromium PDF with
grid options; the in-browser sketchpad and per-task image attachments (use the solved paper); replacing an unreadable page after
grading; usage accounting for the workers beyond what the host records.

## Data

`<plugins>/exam-prep/data/`: `exams.json` (exams, scope, roadmap, applied evidence), `sims/<id>.json` (a paper with its hidden rubric,
answers, grading), `sims/<id>/pages|figures|uploads`, `materials/<exam>/*.md`, `settings.json`. All writes are atomic; deleting an exam
or a paper removes its files. Nothing is written to learning data.

## Build, install, test

```sh
cd plugins/exam-prep
npm install          # esbuild only
npm test             # rules + the whole flow through the backend handlers with scripted workers
npm run build
node ../../scripts/install-plugin-local.mjs "<learning data>/plugins"
```

Then Settings, Community plugins: refresh and enable. Restart LearnHarness after changing already-loaded code. PDF pages need poppler
(`pdftoppm`); a model that accepts images is needed to read handwriting. Starting a practice session from a button uses
`ctx.app.startSession` (a separate, small API addition; without it the plugin falls back to what the home page does).
