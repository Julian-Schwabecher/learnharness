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

Graded work (Quercus assignments not past due, library problems marked assigned without a posted solution) is never
solved: `library_problem` refuses it and the instructions say so.

**On the page**: a **Courses** item in the sidebar opens one tab per course with what's due on Quercus, the study map's
"Coming up" and "Where the course is", mistakes due, recent practice, the problem library (search, topic and kind
filters, picture, solution, **Practise this**) and lesson notes. **Practise this course**, **Prepare for what's due**,
**Re-test me** and the "Learn something…" box start a session with a suitable first message.

## Where things live

- Read only: the Obsidian vault (`~/Obsidian/Learn`: study maps `Courses/<CODE> <Name>.md`, notes
  `Courses/<CODE>/Lessons|Discussions/*.md`) and the library (`~/claude/learn/textbooks/library/index.sqlite` with the
  PDFs its crops point into; Aleph's rendered pictures in `cache/` are reused).
- The plugin's own data (`<LH_DATA_DIR>/plugins/aleph-bridge/data/`): `config.json` (vault, library, hub address),
  `mistakes.json`, `practice.jsonl`, `learner.json`, `id-map.json` (Aleph ids → LearnHarness ids), `imported.json`,
  `cache/` (pictures it rendered).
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
