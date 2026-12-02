/**
 * The learner's side of the remembered profile: GET/DELETE /api/learner-profile
 * and PUT/DELETE /api/learner-profile/[id] (Settings → Learner profile), plus
 * the opt-in switch riding PUT /api/settings/agent.
 *
 * TEST-DIR ISOLATION: LH_DATA_DIR points at a throwaway folder before the
 * first import that loads config.ts, so the learner's real notes and
 * settings are never read or written (tests/graph.test.ts shows the hazard).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-learner-profile-routes-"));
process.env.LH_DATA_DIR = TMP_DATA;
after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

const { LEARNER_PROFILE_FILE } = await import("../config.ts");
const { applyProfileOp, emptyLearnerProfile } = await import("../src/core/learner-profile.ts");
const { stores, readSettingsRecord, effectiveSettings } = await import("../src/server/index.ts");
const { learnerProfileEnabled } = await import("../src/core/settings-resolution.ts");
const profileRoute = await import("../app/api/learner-profile/route.ts");
const noteRoute = await import("../app/api/learner-profile/[id]/route.ts");
const { PUT: putSettingsSection } = await import("../app/api/settings/[section]/route.ts");

const json = (method: string, body?: unknown) =>
	new Request("http://localhost/api", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const agentSection = { params: Promise.resolve({ section: "agent" }) };

/** Seed the real (temp-dir) store through the same pure operations the tool uses. */
function seed(chatId: string): void {
	let profile = emptyLearnerProfile();
	for (const [kind, text] of [
		["difficulty", "Drops the factor n when applying the power rule."],
		["helps", "A worked example before the general rule makes the rule stick."],
		["watchpoint", "Check whether units are carried through calculations."],
	] as const) {
		const result = applyProfileOp(profile, { action: "add", kind, text, evidence: `Seen in this session: ${text.slice(0, 20)}` }, { chatId, now: "2026-11-07T10:00:00.000Z" });
		assert.ok(result.ok);
		profile = result.profile;
	}
	const retired = applyProfileOp(profile, { action: "retire", id: "p3", reason: "Units were fine in four problems." }, { chatId, now: "2026-11-09T10:00:00.000Z" });
	assert.ok(retired.ok);
	stores.learnerProfileStore.write(retired.profile);
}

describe("GET /api/learner-profile", () => {
	it("is an empty profile before anything is written, and reads from the throwaway data dir", async () => {
		assert.equal(LEARNER_PROFILE_FILE, path.join(TMP_DATA, "learner-profile.json"));
		const body = await (await profileRoute.GET()).json();
		assert.deepEqual(body.profile.notes, []);
		assert.deepEqual(body.sessions, {});
	});

	it("returns every note with its evidence and resolves evidence sessions to titles (null when deleted)", async () => {
		const chat = stores.chatStore.createChat("Differentiation basics");
		seed(chat.id);
		const body = await (await profileRoute.GET()).json();
		assert.equal(body.profile.notes.length, 3);
		assert.equal(body.profile.notes[2].status, "retired");
		assert.equal(body.sessions[chat.id], "Differentiation basics");
		stores.chatStore.deleteChat(chat.id);
		assert.equal((await (await profileRoute.GET()).json()).sessions[chat.id], null);
	});
});

describe("PUT/DELETE /api/learner-profile/[id]", () => {
	it("edits text, kind and topic; the note becomes learner-authored", async () => {
		seed("chat-x");
		const res = await noteRoute.PUT(json("PUT", { text: "I mix up the power rule and the chain rule.", kind: "watchpoint", topic: "calculus" }), params("p1"));
		assert.equal(res.status, 200);
		const note = (await res.json()).profile.notes[0];
		assert.equal(note.text, "I mix up the power rule and the chain rule.");
		assert.equal(note.kind, "watchpoint");
		assert.equal(note.topic, "calculus");
		assert.equal(note.author, "learner");
		assert.equal(stores.learnerProfileStore.read().notes[0]!.author, "learner", "and it is on disk");
	});

	it("answers 400 for bad fields, 404 for an unknown id, and refuses to edit a retired note", async () => {
		seed("chat-x");
		assert.equal((await noteRoute.PUT(json("PUT", { text: "x".repeat(500) }), params("p1"))).status, 400);
		assert.equal((await noteRoute.PUT(json("PUT", { kind: "genius" }), params("p1"))).status, 400);
		assert.equal((await noteRoute.PUT(json("PUT", { text: 5 }), params("p1"))).status, 400);
		assert.equal((await noteRoute.PUT(json("PUT", {}), params("p1"))).status, 400);
		assert.equal((await noteRoute.PUT(new Request("http://localhost/api", { method: "PUT", body: "not json" }), params("p1"))).status, 400);
		assert.equal((await noteRoute.PUT(json("PUT", { text: "Some new text here." }), params("p99"))).status, 404);
		assert.equal((await noteRoute.PUT(json("PUT", { text: "Some new text here." }), params("p3"))).status, 400);
		assert.equal(stores.learnerProfileStore.read().notes[0]!.text, "Drops the factor n when applying the power rule.", "a refused edit changes nothing");
	});

	it("deletes one note (active or retired); a second delete of the same id is not an error", async () => {
		seed("chat-x");
		const first = await noteRoute.DELETE(json("DELETE"), params("p2"));
		assert.equal(first.status, 200);
		assert.deepEqual((await first.json()).profile.notes.map((n: { id: string }) => n.id), ["p1", "p3"]);
		assert.equal((await noteRoute.DELETE(json("DELETE"), params("p2"))).status, 200);
		await noteRoute.DELETE(json("DELETE"), params("p3"));
		assert.deepEqual(stores.learnerProfileStore.read().notes.map((n) => n.id), ["p1"]);
	});
});

describe("DELETE /api/learner-profile", () => {
	it("clears every note and keeps ids from being reused", async () => {
		seed("chat-x");
		const res = await profileRoute.DELETE();
		assert.equal(res.status, 200);
		assert.deepEqual((await res.json()).profile.notes, []);
		assert.equal(stores.learnerProfileStore.read().nextId, 4);
	});

	it("reports a store that cannot be written as a 500 with the reason, not a crash", async () => {
		fs.writeFileSync(LEARNER_PROFILE_FILE, JSON.stringify({ version: 2, notes: [] }), "utf-8");
		const res = await profileRoute.DELETE();
		assert.equal(res.status, 500);
		assert.match((await res.json()).error, /newer LearnHarness/);
		fs.rmSync(LEARNER_PROFILE_FILE);
	});
});

describe("the opt-in switch (PUT /api/settings/agent)", () => {
	it("is OFF until switched on, round-trips through the settings record, and gates the effective settings", async () => {
		assert.equal(learnerProfileEnabled(effectiveSettings()), false, "default off");
		const on = await putSettingsSection(json("PUT", { learnerProfile: { enabled: true } }), agentSection);
		assert.equal(on.status, 200);
		assert.deepEqual(readSettingsRecord()?.agent?.learnerProfile, { enabled: true });
		assert.equal(learnerProfileEnabled(effectiveSettings()), true);
		const bad = await putSettingsSection(json("PUT", { learnerProfile: { enabled: "yes" } }), agentSection);
		assert.equal(bad.status, 400);
		assert.equal(learnerProfileEnabled(effectiveSettings()), true, "a refused write changes nothing");
		await putSettingsSection(json("PUT", { learnerProfile: { enabled: false } }), agentSection);
		assert.equal(learnerProfileEnabled(effectiveSettings()), false);
	});

	it("turning it off leaves the notes on disk and visible", async () => {
		seed("chat-x");
		await putSettingsSection(json("PUT", { learnerProfile: { enabled: false } }), agentSection);
		assert.equal((await (await profileRoute.GET()).json()).profile.notes.length, 3);
	});
});
