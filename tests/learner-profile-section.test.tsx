import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import { LearnerProfileSection, composeLearnerProfile } from "../components/settings/learner-profile-section.tsx";
import { applyProfileOp, emptyLearnerProfile, type LearnerProfileView } from "../src/core/learner-profile.ts";
import type { AgentSettings } from "../src/core/index.ts";
import { installModalDom } from "./modal-dom.ts";

/** Settings → Learner profile: what the learner sees and which requests the
 *  controls make. The routes themselves are pinned in
 *  learner-profile-routes.test.ts; here fetch is a scripted stand-in. */

function viewWithNotes(): LearnerProfileView {
	let profile = emptyLearnerProfile();
	for (const [kind, topic, text] of [
		["difficulty", "power rule", "Drops the factor n when applying the power rule."],
		["helps", "", "A worked example before the general rule makes the rule stick."],
		["watchpoint", "", "Check whether units are carried through calculations."],
	] as const) {
		const result = applyProfileOp(profile, { action: "add", kind, topic, text, evidence: `Seen in session: ${text.slice(0, 12)}` }, { chatId: "c1", now: "2026-11-07T10:00:00.000Z" });
		assert.ok(result.ok);
		profile = result.profile;
	}
	const retired = applyProfileOp(profile, { action: "retire", id: "p3", reason: "Units were fine in four problems." }, { chatId: "c1", now: "2026-11-09T10:00:00.000Z" });
	assert.ok(retired.ok);
	return { profile: retired.profile, sessions: { c1: "Differentiation basics" } };
}

it("shows every note with its evidence and session, lets the learner edit and delete, and keeps the switch separate", async () => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const restoreDom = installModalDom(dom);
	const globals = globalThis as Record<string, unknown>;
	const previous = new Map<string, PropertyDescriptor | undefined>();
	let view = viewWithNotes();
	const requests: Array<{ method: string; url: string; body?: unknown }> = [];
	for (const [key, value] of Object.entries({
		window: dom.window,
		document: dom.document,
		navigator: globals.navigator ?? { userAgent: "", platform: "" },
		HTMLElement: dom.window.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: string, init?: { method?: string; body?: string }) => {
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(init.body) : undefined;
			requests.push({ method, url, body });
			if (method === "DELETE" && url !== "/api/learner-profile") {
				view = { ...view, profile: { ...view.profile, notes: view.profile.notes.filter((n) => `/api/learner-profile/${n.id}` !== url) } };
			}
			if (method === "DELETE" && url === "/api/learner-profile") view = { ...view, profile: { ...view.profile, notes: [] } };
			return new Response(JSON.stringify(view));
		},
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(document.getElementById("root")!);
	let written: AgentSettings | undefined;
	const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
	try {
		await act(async () => {
			root.render(<LearnerProfileSection agent={{ tools: { research: true } }} onSectionChange={(next) => { written = next; return true; }} />);
		});
		assert.deepEqual(requests[0], { method: "GET", url: "/api/learner-profile", body: undefined });

		// the switch is OFF by default and writes only its own key (siblings ride along)
		const toggle = q<HTMLButtonElement>('[data-testid="learner-profile-row-enabled"] [role="switch"]')!;
		assert.equal(toggle.getAttribute("aria-checked"), "false");
		act(() => { toggle.click(); });
		assert.deepEqual(written, { tools: { research: true }, learnerProfile: { enabled: true } });
		assert.deepEqual(composeLearnerProfile({ learnerProfile: { enabled: true } }, false), { learnerProfile: { enabled: false } });

		// two active notes, each with kind, topic and evidence + session; the retired one is apart
		assert.match(q("[data-testid='learner-profile-notes']")!.textContent!, /Notes \(2\/20\)/);
		const first = q("[data-testid='learner-note-p1']")!;
		assert.match(first.textContent!, /Recurring difficulty/);
		assert.match(first.textContent!, /power rule/);
		assert.match(first.textContent!, /Drops the factor n/);
		assert.match(q("[data-testid='learner-note-evidence-p1']")!.textContent!, /Evidence: Seen in session: Drops the f.*Differentiation basics, 2026-11-07/);
		assert.match(q("[data-testid='learner-note-p2']")!.textContent!, /What helps/);
		const retired = q("[data-testid='learner-profile-retired']")!;
		assert.match(retired.textContent!, /Retired \(1\)/);
		assert.match(retired.textContent!, /Units were fine in four problems/);

		// Edit opens the editor; Save PUTs the draft (seeded from the note) and closes it
		act(() => { q<HTMLButtonElement>("[data-testid='learner-note-edit-p1']")!.click(); });
		assert.ok(q("[data-testid='learner-note-text']") && q("[data-testid='learner-note-topic']") && q("[data-testid='learner-note-kind']"), "the editor opened");
		await act(async () => { q<HTMLButtonElement>("[data-testid='learner-note-save']")!.click(); });
		const put = requests.find((r) => r.method === "PUT")!;
		assert.equal(put.url, "/api/learner-profile/p1");
		assert.deepEqual(put.body, { kind: "difficulty", topic: "power rule", text: "Drops the factor n when applying the power rule." });
		assert.equal(q("[data-testid='learner-note-text']"), null, "the editor closed");

		// Delete removes one note and re-renders from the answer
		await act(async () => { q<HTMLButtonElement>("[data-testid='learner-note-delete-p1']")!.click(); });
		assert.deepEqual(requests.at(-1), { method: "DELETE", url: "/api/learner-profile/p1", body: undefined });
		assert.equal(q("[data-testid='learner-note-p1']"), null);
		assert.match(q("[data-testid='learner-profile-notes']")!.textContent!, /Notes \(1\/20\)/);

		// Delete all asks first
		act(() => { q<HTMLButtonElement>("[data-testid='learner-profile-clear']")!.click(); });
		assert.equal(requests.filter((r) => r.method === "DELETE" && r.url === "/api/learner-profile").length, 0, "nothing deleted before confirming");
		await act(async () => { q<HTMLButtonElement>("[data-testid='learner-profile-clear-confirm']")!.click(); });
		assert.equal(requests.at(-1)!.url, "/api/learner-profile");
		assert.ok(q("[data-testid='learner-profile-empty']"));
		assert.equal(q("[data-testid='learner-profile-clear']"), null, "nothing left to clear");
	} finally {
		act(() => { root.unmount(); });
		restoreDom?.();
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	}
});
