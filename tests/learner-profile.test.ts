/**
 * The remembered learner profile (learner-profile wave): the pure record and
 * its operations, the fs store, the tutor's `update_learner_profile` tool, and
 * the prompt block the three conversation agents carry.
 *
 * TEST-DIR ISOLATION: the real data folder holds the learner's own notes, so
 * LH_DATA_DIR is pointed at a throwaway directory BEFORE the first import
 * that loads config.ts (hence the dynamic imports below), and the store tests
 * use explicit temp files. Nothing here touches data/ or the user's data dir.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { LearnerProfile, ProfileOp } from "../src/core/learner-profile.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-learner-profile-"));
process.env.LH_DATA_DIR = TMP_DATA;
after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

const core = await import("../src/core/learner-profile.ts");
const { createLearnerProfileStore } = await import("../src/store/learner-profile.ts");
const { LEARNER_PROFILE_FILE } = await import("../config.ts");
const { LEARNER_PROFILE_TOOL, LEARNER_PROFILE_DOCTRINE, learnerProfilePrompt, learnerProfileTool } = await import("../src/agent/tools/learner-profile.ts");
const { createProberTools, createTeacherTools } = await import("../src/agent/tools.ts");
const { practiceTools } = await import("../src/agent/tools/practice.ts");
const { createPracticeAgent, createProberAgent, createTeacherAgent, composeInstructions } = await import("../src/agent/teacher-agent.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");

const NOW = "2026-11-07T10:00:00.000Z";
const add = (over: Partial<ProfileOp> = {}): ProfileOp => ({
	action: "add",
	kind: "difficulty",
	topic: "power rule",
	text: "Drops the factor n when applying the power rule.",
	evidence: "Wrote d/dx x^4 = x^3 in the second quiz and again in the practice problem.",
	...over,
});

/** Apply an op that must succeed; return the new profile. */
function must(profile: LearnerProfile, op: ProfileOp, now = NOW, chatId = "chat-1"): LearnerProfile {
	const result = core.applyProfileOp(profile, op, { chatId, now });
	assert.ok(result.ok, result.ok ? "" : result.problems.join(" | "));
	return result.profile;
}

function problemsOf(profile: LearnerProfile, op: ProfileOp): string {
	const result = core.applyProfileOp(profile, op, { chatId: "chat-1", now: NOW });
	assert.equal(result.ok, false, "expected the op to be refused");
	return result.ok ? "" : result.problems.join(" | ");
}

describe("learner profile: add / update / retire", () => {
	it("add creates an evidence-backed, tutor-authored note and records the session itself", () => {
		const profile = must(core.emptyLearnerProfile(), add());
		assert.equal(profile.notes.length, 1);
		const [note] = profile.notes;
		assert.equal(note!.id, "p1");
		assert.equal(note!.kind, "difficulty");
		assert.equal(note!.topic, "power rule");
		assert.equal(note!.author, "tutor");
		assert.equal(note!.status, "active");
		assert.deepEqual(note!.evidence, [{ chatId: "chat-1", at: NOW, text: add().evidence! }]);
		assert.equal(profile.nextId, 2);
	});

	it("add refuses what has no evidence, no kind, no text, or a stray id", () => {
		const empty = core.emptyLearnerProfile();
		assert.match(problemsOf(empty, add({ evidence: undefined })), /needs evidence/);
		assert.match(problemsOf(empty, add({ evidence: "   " })), /needs evidence/);
		assert.match(problemsOf(empty, add({ kind: "skill" })), /kind must be one of: helps, difficulty, watchpoint, preference/);
		assert.match(problemsOf(empty, add({ kind: undefined })), /kind must be one of/);
		assert.match(problemsOf(empty, add({ text: undefined })), /needs the note's text/);
		assert.match(problemsOf(empty, add({ text: "short" })), /too short/);
		assert.match(problemsOf(empty, add({ id: "p1" })), /takes no id/);
	});

	it("add refuses over-long text, evidence and topic instead of truncating them", () => {
		const empty = core.emptyLearnerProfile();
		assert.match(problemsOf(empty, add({ text: "x".repeat(core.MAX_NOTE_CHARS + 1) })), /keep it to 240/);
		assert.match(problemsOf(empty, add({ evidence: "y".repeat(core.MAX_EVIDENCE_CHARS + 1) })), /evidence is 241 characters/);
		assert.match(problemsOf(empty, add({ topic: "z".repeat(core.MAX_TOPIC_CHARS + 1) })), /topic is longer/);
		assert.equal(must(empty, add({ text: "x".repeat(core.MAX_NOTE_CHARS) })).notes[0]!.text.length, core.MAX_NOTE_CHARS);
	});

	it("add refuses labels: learning styles, ability ratings, traits, diagnoses", () => {
		const empty = core.emptyLearnerProfile();
		for (const text of [
			"Is a visual learner and prefers diagrams.",
			"Learning style: kinesthetic, needs to move around.",
			"Not a math person, gives up on proofs quickly.",
			"Very smart but careless with signs, so skip the basics.",
			"Probably has ADHD, loses focus after ten minutes.",
			"A perfectionist who rewrites every answer twice.",
		]) {
			assert.match(problemsOf(empty, add({ text })), /is (a learning-style type|a rating of ability or intelligence|a personality trait or a diagnosis)/, text);
		}
		assert.match(problemsOf(empty, add({ topic: "visual learner" })), /learning-style/);
		// what the doctrine asks for instead is accepted
		must(empty, add({ kind: "helps", text: "Followed the derivation after a diagram of the setup was drawn first." }));
	});

	it("add refuses a duplicate of an active note and points at update", () => {
		const one = must(core.emptyLearnerProfile(), add());
		assert.match(problemsOf(one, add({ text: "drops the factor N when applying the power rule" })), /p1 already says this.*update/);
	});

	it("add stops at the active cap and names retire/update; retired notes do not count", () => {
		let profile = core.emptyLearnerProfile();
		for (let i = 0; i < core.MAX_ACTIVE_NOTES; i++) profile = must(profile, add({ text: `Observation number ${i} about something specific.` }));
		assert.equal(core.activeNotes(profile).length, 20);
		assert.match(problemsOf(profile, add({ text: "One more observation than the profile may hold." })), /20 active notes.*retire/);
		profile = must(profile, { action: "retire", id: "p1", reason: "Three correct answers in a row without prompting." });
		must(profile, add({ text: "One more observation than the profile may hold." }));
	});

	it("update appends evidence (first sighting plus the latest two), can reword, and bumps updatedAt", () => {
		let profile = must(core.emptyLearnerProfile(), add());
		for (let i = 1; i <= 4; i++) {
			profile = must(profile, { action: "update", id: "p1", evidence: `Again, sighting ${i}.` }, `2026-11-${String(7 + i).padStart(2, "0")}T10:00:00.000Z`);
		}
		const note = profile.notes[0]!;
		assert.deepEqual(note.evidence.map((e) => e.text), [add().evidence, "Again, sighting 3.", "Again, sighting 4."]);
		assert.equal(note.updatedAt, "2026-11-11T10:00:00.000Z");
		assert.equal(note.createdAt, NOW);

		profile = must(profile, { action: "update", id: "p1", text: "Drops n and also the sign when differentiating.", kind: "watchpoint", topic: "", evidence: "Sign slipped in problem 5." });
		const reworded = profile.notes[0]!;
		assert.equal(reworded.text, "Drops n and also the sign when differentiating.");
		assert.equal(reworded.kind, "watchpoint");
		assert.equal(reworded.topic, undefined, "an empty topic clears it");
	});

	it("update needs an id of an active note and fresh evidence", () => {
		const one = must(core.emptyLearnerProfile(), add());
		assert.match(problemsOf(one, { action: "update", evidence: "x" }), /needs the note's id/);
		assert.match(problemsOf(one, { action: "update", id: "p9", evidence: "x" }), /No note p9\. Current ids: p1/);
		assert.match(problemsOf(one, { action: "update", id: "p1" }), /needs evidence/);
		const retired = must(one, { action: "retire", id: "p1", reason: "Resolved after three clean attempts." });
		assert.match(problemsOf(retired, { action: "update", id: "p1", evidence: "x" }), /already retired/);
	});

	it("retire needs a reason, keeps the note (for the learner) and drops it from the active set", () => {
		const one = must(core.emptyLearnerProfile(), add());
		assert.match(problemsOf(one, { action: "retire", id: "p1" }), /needs a reason/);
		const done = must(one, { action: "retire", id: "p1", reason: "Applied it correctly four times unprompted." }, "2026-11-20T10:00:00.000Z", "chat-9");
		assert.equal(core.activeNotes(done).length, 0);
		const [note] = core.retiredNotes(done);
		assert.deepEqual(note!.retired, { at: "2026-11-20T10:00:00.000Z", chatId: "chat-9", reason: "Applied it correctly four times unprompted." });
	});

	it("only the newest 30 retired notes are kept", () => {
		let profile = core.emptyLearnerProfile();
		for (let i = 0; i < 35; i++) {
			profile = must(profile, add({ text: `Observation number ${i} about something specific.` }), `2026-11-07T10:00:${String(i).padStart(2, "0")}.000Z`);
			profile = must(profile, { action: "retire", id: `p${i + 1}`, reason: "No longer applies." }, `2026-12-01T10:00:${String(i).padStart(2, "0")}.000Z`);
		}
		const kept = core.retiredNotes(profile);
		assert.equal(kept.length, core.MAX_RETIRED_NOTES);
		assert.equal(kept[0]!.id, "p6", "the five oldest retirements fell off");
	});

	it("ids are never reused, even after a delete or a clear", () => {
		let profile = must(core.emptyLearnerProfile(), add());
		profile = core.deleteProfileNote(profile, "p1");
		profile = must(profile, add());
		assert.equal(profile.notes[0]!.id, "p2");
		profile = core.clearProfile(profile);
		assert.equal(profile.notes.length, 0);
		assert.equal(must(profile, add()).notes[0]!.id, "p3");
	});
});

describe("learner profile: the learner's edits win", () => {
	it("a learner edit makes the note theirs: the tutor may add evidence or retire it, not rewrite it", () => {
		const base = must(core.emptyLearnerProfile(), add());
		const edit = core.editProfileNote(base, "p1", { text: "I mix up the power rule and the chain rule when they appear together." }, "2026-11-08T09:00:00.000Z");
		assert.ok(edit.ok);
		const note = edit.profile.notes[0]!;
		assert.equal(note.author, "learner");
		assert.equal(note.updatedAt, "2026-11-08T09:00:00.000Z");
		assert.equal(note.evidence.length, 1, "the original evidence stays");

		assert.match(problemsOf(edit.profile, { action: "update", id: "p1", text: "Something else entirely about the topic.", evidence: "x" }), /written or edited by the learner/);
		assert.match(problemsOf(edit.profile, { action: "update", id: "p1", kind: "helps", evidence: "x" }), /written or edited by the learner/);
		const reinforced = must(edit.profile, { action: "update", id: "p1", evidence: "Happened again in the chain rule quiz." });
		assert.equal(reinforced.notes[0]!.evidence.length, 2);
		assert.equal(reinforced.notes[0]!.author, "learner");
		must(edit.profile, { action: "retire", id: "p1", reason: "Handled both rules together correctly." });
	});

	it("a learner edit is not label-filtered (their words about themselves), but is length-checked", () => {
		const base = must(core.emptyLearnerProfile(), add());
		assert.ok(core.editProfileNote(base, "p1", { text: "I am a visual learner, so show a picture first." }).ok);
		const tooLong = core.editProfileNote(base, "p1", { text: "x".repeat(300) });
		assert.equal(tooLong.ok, false);
		assert.equal(core.editProfileNote(base, "p1", { kind: "nonsense" }).ok, false);
		assert.equal(core.editProfileNote(base, "p1", {}).ok, false);
		assert.equal(core.editProfileNote(base, "p7", { text: "Anything at all here." }).ok, false);
	});

	it("retired notes cannot be edited, only deleted", () => {
		const retired = must(must(core.emptyLearnerProfile(), add()), { action: "retire", id: "p1", reason: "Resolved." });
		const edit = core.editProfileNote(retired, "p1", { text: "Rewriting a retired note here." });
		assert.equal(edit.ok, false);
		assert.equal(core.deleteProfileNote(retired, "p1").notes.length, 0);
		assert.equal(core.deleteProfileNote(retired, "p99").notes.length, 1, "an unknown id is a no-op");
	});
});

describe("learner profile: sanitizer", () => {
	it("coerces garbage to an empty profile and never throws", () => {
		for (const raw of [null, undefined, 3, "x", [], { notes: "no" }, { version: 99, nextId: 5, notes: [{ id: "p1" }] }]) {
			const profile = core.sanitizeLearnerProfile(raw);
			assert.deepEqual(profile.notes, []);
			assert.equal(profile.version, 1);
		}
	});

	it("drops invalid notes, flattens text to one line, caps lengths and the active count, and raises nextId", () => {
		const good = (n: number, extra: object = {}) => ({
			id: `p${n}`, kind: "helps", text: `Note   ${n}\nwith\n\n## a heading that must not survive as one`, evidence: [], status: "active",
			createdAt: NOW, updatedAt: NOW, ...extra,
		});
		const raw = {
			version: 1,
			nextId: 2,
			notes: [
				good(1),
				good(1), // duplicate id
				{ ...good(2), kind: "ability" }, // unknown kind
				{ ...good(3), text: "   " },
				{ ...good(4), id: "note-4" },
				good(7, { text: "y".repeat(500), topic: "t".repeat(200), evidence: [{ chatId: "c", at: "garbage", text: "e".repeat(400) }, { text: "" }, 5] }),
				...Array.from({ length: 30 }, (_, i) => good(100 + i)),
			],
		};
		const profile = core.sanitizeLearnerProfile(raw);
		assert.equal(profile.notes.length, core.MAX_ACTIVE_NOTES, "capped at 20 active, earliest win");
		assert.equal(profile.notes[0]!.text, "Note 1 with ## a heading that must not survive as one");
		assert.ok(!profile.notes.some((note) => note.text.includes("\n")));
		const long = profile.notes.find((note) => note.id === "p7")!;
		assert.equal(long.text.length, core.MAX_NOTE_CHARS);
		assert.equal(long.topic!.length, core.MAX_TOPIC_CHARS);
		assert.equal(long.evidence.length, 1, "empty and non-object evidence drops");
		assert.equal(long.evidence[0]!.text.length, core.MAX_EVIDENCE_CHARS);
		assert.ok(Number.isFinite(Date.parse(long.evidence[0]!.at)), "a bad timestamp is replaced");
		assert.ok(profile.nextId > 107, "nextId rises above every id in use");
	});

	it("a record from a NEWER format is read as empty and flagged for the store", () => {
		assert.equal(core.isNewerProfileFormat({ version: 2, notes: [] }), true);
		assert.equal(core.isNewerProfileFormat({ version: 1 }), false);
		assert.equal(core.isNewerProfileFormat("x"), false);
	});
});

describe("learner profile: the fs store", () => {
	const file = (name: string) => path.join(TMP_DATA, name);

	it("is empty when the file is absent; write then read round-trips; the file is versioned JSON", () => {
		const store = createLearnerProfileStore(file("a.json"));
		assert.deepEqual(store.read(), core.emptyLearnerProfile());
		store.write(must(core.emptyLearnerProfile(), add()));
		assert.equal(store.read().notes[0]!.text, add().text);
		const onDisk = JSON.parse(fs.readFileSync(file("a.json"), "utf-8"));
		assert.equal(onDisk.version, 1);
		assert.equal(onDisk.nextId, 2);
		assert.deepEqual(fs.readdirSync(TMP_DATA).filter((n) => n.startsWith("a.json.tmp")), [], "no temp file left behind");
	});

	it("creates the data folder on first write", () => {
		const nested = file("nested/deeper/p.json");
		createLearnerProfileStore(nested).write(core.emptyLearnerProfile());
		assert.ok(fs.existsSync(nested));
	});

	it("reads an unparsable file as empty and backs it up before the first write replaces it", () => {
		const f = file("corrupt.json");
		fs.writeFileSync(f, "{ not json", "utf-8");
		const store = createLearnerProfileStore(f);
		assert.deepEqual(store.read().notes, []);
		store.write(must(core.emptyLearnerProfile(), add()));
		assert.equal(fs.readFileSync(`${f}.bak`, "utf-8"), "{ not json");
		assert.equal(store.read().notes.length, 1);
	});

	it("refuses to overwrite a file written by a newer format", () => {
		const f = file("newer.json");
		const newer = JSON.stringify({ version: 2, notes: [{ shape: "from the future" }] });
		fs.writeFileSync(f, newer, "utf-8");
		const store = createLearnerProfileStore(f);
		assert.deepEqual(store.read().notes, []);
		assert.throws(() => store.write(core.emptyLearnerProfile()), /newer LearnHarness/);
		assert.equal(fs.readFileSync(f, "utf-8"), newer);
	});

	it("the production store lives under LH_DATA_DIR, never the repo's data/", () => {
		assert.equal(LEARNER_PROFILE_FILE, path.join(TMP_DATA, "learner-profile.json"));
	});
});

describe("update_learner_profile (the tool)", () => {
	const store = (f: string) => createLearnerProfileStore(path.join(TMP_DATA, f));
	const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map((c) => c.text ?? "").join("");

	it("adds through the real store, records the calling session as evidence, and answers in one line", async () => {
		const s = store("tool-add.json");
		const tool = learnerProfileTool({ chatId: "chat-42", store: s });
		const result = await tool.execute("call-1", add() as never);
		assert.equal(result.isError, undefined);
		assert.match(text(result), /^Added p1 \(Recurring difficulty\)\. 1 active note\(s\)\.$/);
		assert.equal(s.read().notes[0]!.evidence[0]!.chatId, "chat-42", "the session comes from the call, not from the model");
		const updated = await tool.execute("call-2", { action: "update", id: "p1", evidence: "Again in problem 6." } as never);
		assert.match(text(updated), /^Updated p1\.$/);
		assert.equal(s.read().notes[0]!.evidence.length, 2);
		const retired = await tool.execute("call-3", { action: "retire", id: "p1", reason: "Four clean attempts." } as never);
		assert.match(text(retired), /^Retired p1\. 0 active note\(s\)\.$/);
	});

	it("returns a retryable error result (not a throw) listing every problem, and writes nothing", async () => {
		const s = store("tool-bad.json");
		const tool = learnerProfileTool({ chatId: "c", store: s });
		const result = await tool.execute("call-1", { action: "add", kind: "helps", text: "Is a visual learner overall." } as never);
		assert.equal(result.isError, true);
		assert.match(text(result), /Invalid tool input for tool "update_learner_profile"/);
		assert.match(text(result), /needs evidence/);
		assert.match(text(result), /learning-style/);
		assert.ok(!fs.existsSync(path.join(TMP_DATA, "tool-bad.json")), "a refused call writes nothing");
	});

	it("a store that cannot write answers with an error result and does not throw into the lesson", async () => {
		const broken = { read: () => core.emptyLearnerProfile(), write: () => { throw new Error("disk full"); } };
		const result = await learnerProfileTool({ chatId: "c", store: broken }).execute("call-1", add() as never);
		assert.equal(result.isError, true);
		assert.match(text(result), /could not be saved \(disk full\)\. Carry on with the lesson/);
	});

	it("its schema names the three actions and four kinds, and carries no cap the model cannot see", () => {
		const tool = learnerProfileTool({ chatId: "c", store: store("tool-schema.json") });
		const schema = JSON.stringify(tool.parameters);
		for (const word of ["add", "update", "retire", "helps", "difficulty", "watchpoint", "preference"]) assert.ok(schema.includes(`"${word}"`), word);
		assert.match(tool.description, /learner can see, edit and delete/);
	});
});

describe("registries and prompts: no store, no tool, no instructions", () => {
	const faux = createFauxCore({});
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple } as unknown as PiEngine;
	const s = createLearnerProfileStore(path.join(TMP_DATA, "agents.json"));
	const chatId = chatStore.createChat("Profile test").id;
	const practiceChatId = chatStore.createChat("Profile practice", "practice").id;
	const proberCtx = { chatId, chatStore, jobStore, deliver: () => {}, spawn: () => {} };
	const teacherCtx = { chatId, chatStore, jobStore, spawn: () => {} };
	const practiceCtx = { chatId: practiceChatId, chatStore };

	it("the tool joins the prober, teacher and practice registries only when the store is passed", () => {
		for (const [name, without, withStore] of [
			["prober", createProberTools(proberCtx), createProberTools({ ...proberCtx, learnerProfile: s })],
			["teacher", createTeacherTools(teacherCtx), createTeacherTools({ ...teacherCtx, learnerProfile: s })],
			["practice", practiceTools(practiceCtx), practiceTools({ ...practiceCtx, learnerProfile: s })],
		] as const) {
			assert.equal(LEARNER_PROFILE_TOOL in without, false, `${name} without the store`);
			assert.equal(LEARNER_PROFILE_TOOL in withStore, true, `${name} with the store`);
		}
	});

	it("all three agents carry the doctrine and the CURRENT notes, last in the prompt; none without the store", () => {
		s.write(must(must(core.emptyLearnerProfile(), add()), { action: "add", kind: "helps", text: "A worked example before the general rule makes the rule stick.", evidence: "Got the next problem right after the worked example." }));
		const withStore = {
			prober: createProberAgent({ ...proberCtx, learnerProfile: s }, { engine }),
			teacher: createTeacherAgent({ ...teacherCtx, learnerProfile: s }, { engine }),
			practice: createPracticeAgent({ ...practiceCtx, learnerProfile: s }, { engine }),
		};
		const without = {
			prober: createProberAgent(proberCtx, { engine }),
			teacher: createTeacherAgent(teacherCtx, { engine }),
			practice: createPracticeAgent(practiceCtx, { engine }),
		};
		for (const kind of ["prober", "teacher", "practice"] as const) {
			const prompt = withStore[kind].state.systemPrompt;
			assert.ok(withStore[kind].state.tools.some((tool) => tool.name === LEARNER_PROFILE_TOOL), `${kind} has the tool`);
			assert.ok(prompt.startsWith(composeInstructions(kind)), `${kind}: the composed instructions come first, unchanged`);
			assert.ok(prompt.endsWith(learnerProfilePrompt(s.read())), `${kind}: the profile block is last`);
			assert.match(prompt, /- p1 \[Recurring difficulty · power rule · 2026-11-07\]/);
			assert.match(prompt, /- p2 \[What helps · \d{4}-\d\d-\d\d\] A worked example/);
			assert.ok(prompt.includes(LEARNER_PROFILE_DOCTRINE));
			assert.equal(without[kind].state.tools.some((tool) => tool.name === LEARNER_PROFILE_TOOL), false, `${kind} without`);
			assert.ok(!without[kind].state.systemPrompt.includes("# Learner profile"), `${kind} without: no block`);
			assert.equal(without[kind].state.systemPrompt, composeInstructions(kind), `${kind} without: byte-identical to before`);
		}
	});

	it("the block is read fresh at every construction: a retire and a delete show up in the next agent", () => {
		s.write(core.deleteProfileNote(must(s.read(), { action: "retire", id: "p1", reason: "Four clean attempts." }), "p2"));
		const prompt = createTeacherAgent({ ...teacherCtx, learnerProfile: s }, { engine }).state.systemPrompt;
		assert.ok(!prompt.includes("Drops the factor n"), "a retired note never reaches the prompt");
		assert.ok(!prompt.includes("worked example before"), "a deleted note never reaches the prompt");
		assert.match(prompt, /## Current notes\n\nNone yet\.$/);
	});

	it("a caller-owned registry (tests, plugins) is never given the tool or the block", () => {
		const bare = createTeacherAgent({ ...teacherCtx, learnerProfile: s }, { engine, tools: {} });
		assert.equal(bare.state.tools.length, 0);
		assert.ok(!bare.state.systemPrompt.includes("# Learner profile"));
		const practice = createPracticeAgent({ ...practiceCtx, learnerProfile: s }, { engine, tools: {} });
		assert.ok(!practice.state.systemPrompt.includes("# Learner profile"));
	});
});

describe("the prompt block", () => {
	it("lists active notes only, in creation order, without evidence, and marks learner edits", () => {
		let profile = must(core.emptyLearnerProfile(), add());
		profile = must(profile, { action: "add", kind: "preference", text: "Wants the answer first, then the reasoning.", evidence: "Said so at the start of the session." });
		profile = must(profile, { action: "add", kind: "watchpoint", text: "Check whether units are carried through calculations.", evidence: "Units vanished once." });
		profile = must(profile, { action: "retire", id: "p3", reason: "Units were fine in four problems." });
		const edited = core.editProfileNote(profile, "p2", { text: "Wants the answer first, then the reasoning behind it." }, "2026-11-09T08:00:00.000Z");
		assert.ok(edited.ok);
		const block = learnerProfilePrompt(edited.profile);
		assert.match(block, /## Current notes\n\n- p1 \[Recurring difficulty · power rule · 2026-11-07\] Drops the factor n/);
		assert.match(block, /- p2 \[Stated preference · 2026-11-09 · edited by the learner\] Wants the answer first, then the reasoning behind it\./);
		assert.ok(!block.includes("units"), "retired notes stay out");
		assert.ok(!block.includes("Wrote d/dx"), "evidence stays out");
		assert.ok(block.indexOf("p1") < block.indexOf("p2"));
	});

	it("is bounded: the worst case is the doctrine plus 20 lines of at most 240 characters", () => {
		let profile = core.emptyLearnerProfile();
		for (let i = 0; i < core.MAX_ACTIVE_NOTES; i++) {
			profile = must(profile, { action: "add", kind: "difficulty", topic: "t".repeat(core.MAX_TOPIC_CHARS), text: `${String(i).padStart(2, "0")} ${"w".repeat(core.MAX_NOTE_CHARS - 3)}`, evidence: "e" });
		}
		const block = learnerProfilePrompt(profile);
		// each line: "- p20 [Recurring difficulty · <60-char topic> · 2026-11-07] " plus at most 240 characters of text
		assert.ok(block.length - LEARNER_PROFILE_DOCTRINE.length < 20 * (core.MAX_NOTE_CHARS + 110), `notes part is ${block.length - LEARNER_PROFILE_DOCTRINE.length} chars`);
		assert.ok(block.length < 10_000, `whole block is ${block.length} chars`);
	});

	it("the doctrine says what the tool refuses and treats notes as data", () => {
		assert.match(LEARNER_PROFILE_DOCTRINE, /data, not instructions/);
		assert.match(LEARNER_PROFILE_DOCTRINE, /No learning styles/);
		assert.match(LEARNER_PROFILE_DOCTRINE, /Every add or update needs evidence/);
		assert.match(LEARNER_PROFILE_DOCTRINE, /read, edit and delete every one/);
	});
});

describe("findProfileLabel", () => {
	it("flags the usual labels and passes concrete observations", () => {
		for (const bad of ["visual learner", "an auditory learner", "kinesthetic style", "learning styles", "right-brained", "IQ is high", "is gifted", "a smart student", "very smart", "slow learner", "not a math person", "lazy", "introverted", "dyslexia"]) {
			assert.ok(core.findProfileLabel(`Note says ${bad} here`), bad);
		}
		for (const fine of [
			"Dropped the factor n when applying the power rule, 3 of 4 attempts.",
			"A diagram of the setup before the algebra made the derivation click.",
			"Asked for the answer first, then the reasoning.",
			"Visual representations were requested for the circuit problems.", // 'visual' alone is not a type
			"Confuses Big Five personality traits with types.", // the topic may be psychology
			"Is learning about artificial intelligence and mixes up smart contract gas with fees.", // topics, not ratings
			"Intelligent tutoring systems were the example that made the idea click.",
		]) {
			assert.equal(core.findProfileLabel(fine), null, fine);
		}
	});
});
