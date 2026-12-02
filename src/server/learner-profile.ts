/**
 * The learner profile's SERVER SERVICE: what the Settings routes (app/api/
 * learner-profile) do with the store — the learner's own view, edit and
 * delete. The tutor's writes go through the agent tool instead
 * (agent/tools/learner-profile.ts); both are the same read → pure operation
 * → write step over the one LearnerProfileStore, so they never interleave.
 */

import {
	clearProfile,
	deleteProfileNote,
	editProfileNote,
	type LearnerProfile,
	type LearnerProfileView,
	type ProfileEdit,
} from "../core/learner-profile.ts";
import { stores } from "./stores.ts";

export function learnerProfileView(profile: LearnerProfile = stores.learnerProfileStore.read()): LearnerProfileView {
	const cited = new Set(profile.notes.flatMap((note) => note.evidence.flatMap((evidence) => (evidence.chatId ? [evidence.chatId] : []))));
	const sessions: Record<string, string | null> = {};
	if (cited.size > 0) {
		const titles = new Map(stores.chatStore.listChats().map((chat) => [chat.id, chat.title]));
		for (const id of cited) sessions[id] = titles.get(id) ?? null;
	}
	return { profile, sessions };
}

export type LearnerProfileChange =
	| { ok: true; view: LearnerProfileView }
	| { ok: false; status: 400 | 404 | 500; error: string };

function failure(error: unknown): LearnerProfileChange {
	return { ok: false, status: 500, error: error instanceof Error ? error.message : String(error) };
}

/** The learner rewrites one note (text, kind and/or topic). */
export function editLearnerProfileNote(id: string, edit: ProfileEdit): LearnerProfileChange {
	try {
		const profile = stores.learnerProfileStore.read();
		if (!profile.notes.some((note) => note.id === id)) return { ok: false, status: 404, error: `no note ${id}` };
		const result = editProfileNote(profile, id, edit);
		if (!result.ok) return { ok: false, status: 400, error: result.problems.join(" ") };
		stores.learnerProfileStore.write(result.profile);
		return { ok: true, view: learnerProfileView(result.profile) };
	} catch (error) {
		return failure(error);
	}
}

/** Delete one note outright. An unknown id is already gone: success. */
export function deleteLearnerProfileNote(id: string): LearnerProfileChange {
	try {
		const next = deleteProfileNote(stores.learnerProfileStore.read(), id);
		stores.learnerProfileStore.write(next);
		return { ok: true, view: learnerProfileView(next) };
	} catch (error) {
		return failure(error);
	}
}

/** Delete every note. */
export function clearLearnerProfile(): LearnerProfileChange {
	try {
		const next = clearProfile(stores.learnerProfileStore.read());
		stores.learnerProfileStore.write(next);
		return { ok: true, view: learnerProfileView(next) };
	} catch (error) {
		return failure(error);
	}
}
