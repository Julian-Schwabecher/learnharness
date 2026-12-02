# Aleph bridge

A community plugin that brings a learner's Aleph study data into LearnHarness: their courses, problem library,
mistake log and Quercus, for the tutor and on a **Courses** page. Plus a one-time importer for Aleph's graph,
conversations and flashcards.

## What it adds

**For the tutor** (instructions plus tools; prober, teacher and practitioner unless noted):

| Tool | What it does |
| --- | --- |
| `course_context` | One course at a glance: where the course is and what's coming up (study map), what is due on Quercus in the next 3 weeks, mistakes due for re-test, recent practice |
| `study_map` | A course's study map, by section (built by Aleph from lecture transcripts, syllabus and Quercus) |
| `course_notes` | Past lesson and discussion notes of a course (list, search, read) |
| `practice_history` | Per-topic tallies and recent attempts |
| `quercus_*` | The Quercus hub's read-only tools (deadlines, announcements, assignments, course documents, grades, schedule…), passed through as listed by the hub |
| `library_search`, `library_get` | Teacher, practitioner: the problem library (past tests, quizzes, problem sets, tutorials, lecture examples, textbook exercises) with pictures and answer keys |
| `mistakes` | Teacher, practitioner: the mistake log; each mistake comes back after 1, 7 and 21 days and retires after right answers in 3 separate sessions |
| `practice_log` | Teacher, practitioner: add an attempt to the practice record |
| `library_problem` | Practitioner (a plugin problem type): pose a library problem with its original picture above the answer box |
| `next_problem` | Practitioner: the next library problem, prepared in the background while the learner worked (see below) |

Graded work (Quercus assignments not past due, library problems marked assigned without a posted solution) is never
solved: `library_problem` refuses it and the instructions say so.

**For the Exam prep plugin** (`plugins/exam-prep`, when it is installed and enabled): the bridge offers it a material
provider (`src/exam-provider.cjs`): the course list, the course's topic list, library problems with pictures and answer
keys (never graded work without a posted solution), upcoming test dates from Quercus, practice records, open mistakes and the
study map. Exam prep builds mock exams from the real past problems and joins practice and mistakes to roadmap topics through
it; without the bridge Exam prep works on what the learner pastes or uploads.

**On the page**: a **Courses** item in the sidebar opens one tab per course with what's due on Quercus, the study map's
"Coming up" and "Where the course is", mistakes due, recent practice, the problem library (search, topic and kind
filters, picture, solution, **Practise this**) and lesson notes. **Practise this course**, **Prepare for what's due**,
**Re-test me** and the "Learn something…" box start a session with a suitable first message, filed in that course's
sidebar folder.

## Lesson notes in the vault

After each settled turn the session is written into the vault as a note in the style of Aleph's old lesson notes, so
it sits next to them: `Courses/<CODE>/Lessons/<CODE> <date> <title>.md` (`<CODE> Practice <date> <title>.md` for a
practice session; `Lessons/<date> <title>.md` for a session with no course). Front matter has `topic`, `date`,
`tags: [lesson]`, `status`, `course`, `kind` and, as the ownership marker, `source: learnharness` and `chat: <id>`.
Body: `> [!quote] YOU` and `> [!abstract] CLAUDE` blocks, each problem or quiz as `> [!question]` with the learner's
`> [!example] Answer (typed)` or the graded `> [!success|failure] Quiz — correct ✓|incorrect ✗`, practice problems with
their outcome (`conclude`'s verdict) and, once concluded, a folded `> [!success]- Model solution`; library figures as a
`> [!info] Figure` line naming the source; side questions at the end. Only what the learner has seen is written: an open
quiz has no key, a posed problem no solution.

- **Course** of a session: its sidebar folder (`folder_aleph_<code>` or a folder named for a course, up the parents),
  else the course argument of its course tool calls (most often), else the course of a library problem, else a known
  course code in the title.
- **Files**: the name is kept once chosen (moved if the session's course turns up later); a file whose front matter
  lacks `source: learnharness` and this session's `chat:` is never overwritten (`name (2).md` instead). A note is
  rewritten from the saved session after each turn, so keep your own edits in another file (or delete its `chat:`
  line to make it yours). Imported Aleph sessions (`chat_aleph_…`) are skipped: their notes already exist.
- Setting **Write lesson notes to the vault** (default on) turns it off; the vault folder must exist.

## The next problem, prepared

When the tutor poses a library problem in a practice session, two candidates are picked by rule and a background worker
per candidate writes a cleaned-up statement and a worked solution, checked against the library's solution picture or
book answer when there is one (`checkedAgainst` says what it was checked against, "own solution only" otherwise).

- **Picking**: same course, never a problem already posed in the session or graded work without a posted solution.
  Right: the nearest harder problem on the same topic (kind exercise < example < problem set < quiz < test, a later
  test is harder), else the next topic of the course. Wrong or partly right: the nearest easier problem on the same
  topic, else a similar one. A problem with an answer on file and one topic beats one without (`prepare.cjs`).
- **Handing over**: after `conclude` the turn ends (host rule); when the learner moves on, the instructions have the
  tutor call `next_problem` with the result (right, partly or wrong) and pose what it returns with `library_problem`
  (libraryId, statement, modelSolution, source), after checking it. A candidate still being prepared is waited for up to
  20 s; otherwise the tool says nothing is ready and the tutor chooses as usual.
- **Storage**: `prepared/<chatId>.json` in the plugin's data, one preparation per posed problem (a failed candidate gets
  one retry on a later turn). A slot is ignored when a newer problem has been posed, after 12 hours, or when its
  candidate has meanwhile been posed; the work of an older pose is cancelled; slots of deleted sessions are removed.
- **Model**: the plugin worker API takes an explicit model and runs as a background call: the configured **cheap model
  slot** (default), or the practice session's own model (setting **Model that prepares it**). When that model is not
  configured nothing is prepared; there is no other fallback. Cost: two short runs per posed problem (a few thousand
  tokens each, plus the pictures); turn off with **Prepare the next practice problem**.
- The host keeps a record per worker task, with the pictures it looked at (about 150-350 KB); the plugin removes those
  older than two days.

## Where things live

- Read only: the Obsidian vault (`~/Obsidian/Learn`: study maps `Courses/<CODE> <Name>.md`, notes
  `Courses/<CODE>/Lessons|Discussions/*.md`; the one thing written there is the plugin's own lesson notes, above) and the library (`~/claude/learn/textbooks/library/index.sqlite` with the
  PDFs its crops point into; Aleph's rendered pictures in `cache/` are reused).
- The plugin's own data (`<LH_DATA_DIR>/plugins/aleph-bridge/data/`): `config.json` (vault, library, hub address, the
  three settings), `mistakes.json`, `practice.jsonl`, `learner.json`, `id-map.json` (Aleph ids → LearnHarness ids),
  `imported.json`, `cache/` (pictures it rendered), `notes-index.json` (which note file each session has),
  `prepared/` (next-problem slots), `tasks/` (the host's worker records).
- Who the learner is (`learner`, one sentence told to the tutor) and the Quercus hub address are set in
  `config.json`; the hub address also in Settings → Community plugins → Aleph bridge (or `ALEPH_BRIDGE_HUB_URL`); it is
  not in this repository.

## Build and install

```sh
cd plugins/aleph-bridge
npm install && npm test && npm run build
node ../../scripts/install-plugin-local.mjs "$LH_DATA_DIR/plugins"
```

Then enable it in Settings → Community plugins (or the importer enables it). Changed code needs a server restart
(`systemctl --user restart learnharness` on the PC). Needs `pdftoppm` and `rsvg-convert` for pictures not already in
Aleph's cache, and Node's built-in `node:sqlite`.

## One-time import from Aleph

Stop the server that owns the data directory, then from the repository root:

```sh
LH_DATA_DIR=<data dir> npx tsx plugins/aleph-bridge/import/aleph-import.ts --dry-run   # counts only
LH_DATA_DIR=<data dir> npx tsx plugins/aleph-bridge/import/aleph-import.ts
```

It fills an empty graph only (it refuses a graph that has propositions) and writes:

- every Aleph idea and chain, with stable ids (`n_`/`arg_` + a hash of the Aleph id) and Aleph's dates. Each course's
  study map is a notes source and an idea's birth source is its first course, so the graph clusters by course; ideas
  a conversation produced also link to that conversation;
- each saved Aleph conversation as a past session in a folder per course: tutor text, their messages, each question with
  their answer and the grade. Pictures and handwritten pages are named, not included. Coverage is recorded so
  LearnHarness does not extract them again, and teaching sessions carry a probe hand-off so continuing one goes to the
  teacher;
- Aleph's flashcards (unreviewed) as new cards on the same propositions, and enables the flashcards plugin;
- the mistake log, practice record and learner profile into the plugin's data, and enables the plugin.

## Limits

- Starting a session from the page uses the same steps as the home page (create the chat, hand over the first
  message in sessionStorage); plugin API v1 has no "start a session", so a LearnHarness update could break the
  buttons (they then show an error instead of starting).
- The tutor sees library pictures as images in tool results; the learner sees one only in a `library_problem` card,
  the Courses page or the `library_get` tool card.
- New practice is recorded only when the tutor calls `practice_log`.
- Two more things reach past plugin API v1, both through the host's own routes, both best effort: filing a session
  from the Courses page in its course folder (`POST /api/graph/sources` with `move`, and `create-folder` when the course
  has no folder; the session stays unfiled if that fails), and finding a session's sidebar folder for its note by
  reading `<learning directory>/graph/source-organization.json` (`readGraphFile` does not expose placements; without
  the file the course comes from the transcript or the title). A LearnHarness update that changes either route or file
  silently loses the folder rule, not the notes.
- The Claude Code route checks a tool's arguments against its schema itself and ends the run when they break a length or
  enum keyword instead of letting the model correct them, so the worker's result schema and `next_problem` use plain
  types and every limit is checked afterwards (`validateResult`, `resultOf`).
- The prepared solution is a model's: the tutor is told to check it, and `checkedAgainst` says whether there was a key.
