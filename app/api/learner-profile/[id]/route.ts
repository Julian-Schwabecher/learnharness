/**
 * PUT/DELETE /api/learner-profile/[id] — the learner edits or deletes one
 * note of the remembered learner profile.
 *
 *   PUT body {text?, kind?, topic?} → 200 {profile, sessions}. The note becomes
 *     learner-authored: the tutor may add evidence to it or retire it, but no
 *     longer rewrite it. 400 on an invalid field, 404 on an unknown id.
 *   DELETE → 200 {profile, sessions}; an id that is already gone is not an error.
 */

import { deleteLearnerProfileNote, editLearnerProfileNote } from "@/src/server";

export const dynamic = "force-dynamic";

export async function PUT(request: Request, ctx: { params: Promise<{ id: string }> }) {
	const { id } = await ctx.params;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return Response.json({ error: "body must be an object with text, kind and/or topic" }, { status: 400 });
	}
	for (const field of ["text", "kind", "topic"] as const) {
		if (body[field] !== undefined && typeof body[field] !== "string") {
			return Response.json({ error: `${field} must be a string` }, { status: 400 });
		}
	}
	const change = editLearnerProfileNote(id, {
		text: body.text as string | undefined,
		kind: body.kind as string | undefined,
		topic: body.topic as string | undefined,
	});
	return change.ok
		? Response.json(change.view)
		: Response.json({ error: change.error }, { status: change.status });
}

export async function DELETE(_request: Request, ctx: { params: Promise<{ id: string }> }) {
	const { id } = await ctx.params;
	const change = deleteLearnerProfileNote(id);
	return change.ok
		? Response.json(change.view)
		: Response.json({ error: change.error }, { status: change.status });
}
