/**
 * GET/DELETE /api/learner-profile — the learner's view of the remembered
 * learner profile (core/learner-profile.ts; Settings → Learner profile).
 *
 *   GET    → 200 {profile, sessions}: every note, active and retired, with its
 *            evidence; `sessions` maps each evidence session id to its current
 *            title (null = that session no longer exists).
 *   DELETE → 200 {profile, sessions} with every note removed.
 *
 * Works whether or not the feature is switched on: notes already written
 * stay visible and deletable. Edits of one note: PUT/DELETE /api/learner-profile/[id].
 */

import { clearLearnerProfile, learnerProfileView } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(learnerProfileView());
}

export async function DELETE() {
	const change = clearLearnerProfile();
	return change.ok
		? Response.json(change.view)
		: Response.json({ error: change.error }, { status: change.status });
}
