/**
 * THE LEARNER PROFILE (pure, browser-safe): the small set of notes the tutor
 * keeps across sessions about HOW this learner learns — what helped, where
 * the same difficulty keeps coming back, what to check next time, and what
 * the learner has said they prefer.
 *
 * Design rules (the README's "not ratings of your ability", made structural):
 *  - Every note is an OBSERVATION with evidence (the session it came from
 *    and a short description or quote), written about the work or about
 *    what helped — never a score, never a trait. Learning-style types
 *    ("visual learner"), personality, diagnoses and ability/intelligence
 *    ratings are refused by `findProfileLabel`; the doctrine in the prompt
 *    (agent/tools/learner-profile.ts) says the same in words.
 *  - Nothing is hidden: the learner sees every note, with its evidence, in
 *    Settings → Learner profile, can edit or delete any of them (a note the
 *    learner edited is theirs — the tutor may add evidence or retire it,
 *    never rewrite it), and can turn the feature off.
 *  - Bounded: at most MAX_ACTIVE_NOTES active notes of MAX_NOTE_CHARS each,
 *    so the block the prompt carries has a fixed worst case (about 8.5k
 *    characters with the doctrine, roughly 2k tokens; a handful of notes is
 *    a few hundred tokens) however long the profile has been kept.
 *  - The graph is untouched: propositions stay "ideas, not ratings".
 *
 * This module owns the record's shape, its sanitizer (anything off disk is
 * coerced or dropped, never thrown) and the pure operations on it. The fs
 * adapter is src/store/learner-profile.ts behind the LearnerProfileStore
 * port; the tool and the prompt block are src/agent/tools/learner-profile.ts.
 *
 * Prior art credited in docs/getting-started.md: the single-note approach of
 * amosblomqvist/learnharness discussion #582 (hieudepzai14122007-ship-it's
 * `update_learner_notes`), and lukemxlr/learnharness's memory curator
 * (evidence-linked observations, `effective_scaffold`, the refusal of
 * learning-style labels). Both are AGPL-3.0 like this project; this is a
 * fresh implementation of the ideas, not a copy of their code.
 */

export const LEARNER_PROFILE_VERSION = 1;

/** What a note is about. Four kinds, deliberately few. */
export const PROFILE_KINDS = ["helps", "difficulty", "watchpoint", "preference"] as const;
export type ProfileKind = (typeof PROFILE_KINDS)[number];

export const PROFILE_KIND_LABELS: Readonly<Record<ProfileKind, string>> = {
	helps: "What helps",
	difficulty: "Recurring difficulty",
	watchpoint: "Watchpoint",
	preference: "Stated preference",
};

/** One line per kind, for the tool description and the Settings legend. */
export const PROFILE_KIND_HINTS: Readonly<Record<ProfileKind, string>> = {
	helps: "an explanation, scaffold or order that demonstrably worked for this learner",
	difficulty: "a specific mistake or sticking point that has come back more than once",
	watchpoint: "something to check or verify next time, not yet established",
	preference: "something the learner said they want (pace, format, language), in their words",
};

export const MAX_ACTIVE_NOTES = 20;
/** Retired notes stay visible to the learner but never reach a prompt. */
export const MAX_RETIRED_NOTES = 30;
export const MIN_NOTE_CHARS = 8;
export const MAX_NOTE_CHARS = 240;
export const MAX_TOPIC_CHARS = 60;
export const MAX_EVIDENCE_CHARS = 240;
/** Evidence kept per note: the first sighting plus the latest ones. */
export const MAX_EVIDENCE_PER_NOTE = 3;

/** Where a note came from: a session and what happened there. */
export interface ProfileEvidence {
	/** The session (chat) id, absent only for hand-built records. */
	chatId?: string;
	at: string;
	/** A short quote or description of what the learner did or said. */
	text: string;
}

export interface ProfileNote {
	/** Short, stable and never reused (`p1`, `p2`, …): the tutor refers to a
	 *  note by this id when it updates or retires it. */
	id: string;
	kind: ProfileKind;
	/** Optional short subject label, e.g. "power rule". */
	topic?: string;
	text: string;
	evidence: ProfileEvidence[];
	/** Who last wrote `text`. A learner-authored note is not rewritten by the tutor. */
	author: "tutor" | "learner";
	status: "active" | "retired";
	retired?: { at: string; chatId?: string; reason: string };
	createdAt: string;
	updatedAt: string;
}

export interface LearnerProfile {
	version: typeof LEARNER_PROFILE_VERSION;
	/** The next id to hand out; only ever grows, so ids are never reused. */
	nextId: number;
	notes: ProfileNote[];
}

/** What Settings renders (GET /api/learner-profile): the profile plus, for
 *  each session named as evidence, its title now (null = the session no
 *  longer exists). */
export interface LearnerProfileView {
	profile: LearnerProfile;
	sessions: Record<string, string | null>;
}

export function emptyLearnerProfile(): LearnerProfile {
	return { version: LEARNER_PROFILE_VERSION, nextId: 1, notes: [] };
}

export function activeNotes(profile: LearnerProfile): ProfileNote[] {
	return profile.notes.filter((note) => note.status === "active");
}

export function retiredNotes(profile: LearnerProfile): ProfileNote[] {
	return profile.notes.filter((note) => note.status === "retired");
}

// ─── the refusal of labels ───────────────────────────────────────────────────

/**
 * What a profile note must not say. A backstop behind the prompt doctrine,
 * not a classifier: it names the commonest ways a "learner profile" turns
 * into a label. A hit comes back to the model as a retryable tool error; the
 * learner's own edits in Settings are not filtered (they are the learner's
 * words about themselves).
 */
const LABEL_PATTERNS: ReadonlyArray<{ re: RegExp; why: string }> = [
	{
		re: /\b(?:visual|auditory|aural|kinesthetic|kinaesthetic|tactile|verbal|reading\/writing)\s+(?:learner|learners|learning|type|style)\b|\blearning[- ]styles?\b|\b(?:left|right)[- ]brain(?:ed)?\b/i,
		why: "a learning-style type",
	},
	{
		re: /\b(?:iq|intelligence level|slow learner|low[- ]ability|high[- ]ability)\b|\b(?:smart|stupid|dumb|gifted|talented|intelligent)\s+(?:learner|student|kid|child|person)\b|\b(?:is|are|very|really|quite|pretty|so|not|isn't|aren't)\s+(?:smart|stupid|dumb|gifted|talented|intelligent)\b|\bnot a (?:\w+ )?person\b|\b(?:naturally|inherently) (?:good|bad)\b/i,
		why: "a rating of ability or intelligence",
	},
	{
		re: /\b(?:introvert(?:ed)?|extrovert(?:ed)?|perfectionis(?:t|m)|lazy|laziness|adhd|dyslex(?:ia|ic))\b/i,
		why: "a personality trait or a diagnosis",
	},
];

/** The first label a text contains, as a retry hint, or null when clean. */
export function findProfileLabel(text: string): string | null {
	for (const { re, why } of LABEL_PATTERNS) {
		const hit = re.exec(text);
		if (hit) return `"${hit[0]}" is ${why}`;
	}
	return null;
}

// ─── sanitizer ───────────────────────────────────────────────────────────────

/** One line, single-spaced: note text sits inside a prompt list, so it can
 *  never carry its own headings or line structure. */
function oneLine(value: unknown, max: number): string {
	if (typeof value !== "string") return "";
	return value.replace(/\s+/g, " ").trim().slice(0, max).trim();
}

const isoOr = (value: unknown, fallback: string): string =>
	typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : fallback;

function sanitizeEvidence(raw: unknown, fallbackAt: string): ProfileEvidence[] {
	if (!Array.isArray(raw)) return [];
	const out: ProfileEvidence[] = [];
	for (const item of raw) {
		if (item === null || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const text = oneLine(r.text, MAX_EVIDENCE_CHARS);
		if (!text) continue;
		const chatId = typeof r.chatId === "string" && r.chatId ? r.chatId : undefined;
		out.push({ ...(chatId ? { chatId } : {}), at: isoOr(r.at, fallbackAt), text });
	}
	return keepEvidence(out);
}

/** The first sighting plus the most recent ones. */
function keepEvidence(evidence: ProfileEvidence[]): ProfileEvidence[] {
	if (evidence.length <= MAX_EVIDENCE_PER_NOTE) return evidence;
	return [evidence[0]!, ...evidence.slice(-(MAX_EVIDENCE_PER_NOTE - 1))];
}

const EPOCH = "1970-01-01T00:00:00.000Z";

function sanitizeNote(raw: unknown): ProfileNote | null {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.id !== "string" || !/^p\d{1,9}$/.test(r.id)) return null;
	if (!(PROFILE_KINDS as readonly string[]).includes(r.kind as string)) return null;
	const text = oneLine(r.text, MAX_NOTE_CHARS);
	if (!text) return null;
	const createdAt = isoOr(r.createdAt, EPOCH);
	const updatedAt = isoOr(r.updatedAt, createdAt);
	const topic = oneLine(r.topic, MAX_TOPIC_CHARS);
	const retired = r.status === "retired" && r.retired !== null && typeof r.retired === "object"
		? (r.retired as Record<string, unknown>)
		: null;
	const retiredReason = retired ? oneLine(retired.reason, MAX_EVIDENCE_CHARS) : "";
	const isRetired = r.status === "retired";
	const retiredChat = retired && typeof retired.chatId === "string" && retired.chatId ? retired.chatId : undefined;
	return {
		id: r.id,
		kind: r.kind as ProfileKind,
		...(topic ? { topic } : {}),
		text,
		evidence: sanitizeEvidence(r.evidence, createdAt),
		author: r.author === "learner" ? "learner" : "tutor",
		status: isRetired ? "retired" : "active",
		...(isRetired
			? { retired: { at: isoOr(retired?.at, updatedAt), ...(retiredChat ? { chatId: retiredChat } : {}), reason: retiredReason } }
			: {}),
		createdAt,
		updatedAt,
	};
}

/** True when the record was written by a NEWER format than this app knows:
 *  the adapter refuses to overwrite it rather than flatten it. */
export function isNewerProfileFormat(raw: unknown): boolean {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
	const version = (raw as Record<string, unknown>).version;
	return typeof version === "number" && version > LEARNER_PROFILE_VERSION;
}

/**
 * Coerce arbitrary JSON (the file, a hand edit) into a valid profile. Never
 * throws: invalid notes drop, text is flattened and capped, ids are made
 * unique, the counts are held to their caps (earliest notes win) and
 * `nextId` is raised above every id in use.
 */
export function sanitizeLearnerProfile(raw: unknown): LearnerProfile {
	const profile = emptyLearnerProfile();
	if (raw === null || typeof raw !== "object" || Array.isArray(raw) || isNewerProfileFormat(raw)) return profile;
	const r = raw as Record<string, unknown>;
	const seen = new Set<string>();
	let active = 0;
	let maxId = 0;
	const notes: ProfileNote[] = [];
	for (const item of Array.isArray(r.notes) ? r.notes : []) {
		const note = sanitizeNote(item);
		if (!note || seen.has(note.id)) continue;
		if (note.status === "active" && active >= MAX_ACTIVE_NOTES) continue;
		seen.add(note.id);
		if (note.status === "active") active++;
		maxId = Math.max(maxId, Number(note.id.slice(1)));
		notes.push(note);
	}
	profile.notes = pruneRetired(notes);
	const stored = typeof r.nextId === "number" && Number.isSafeInteger(r.nextId) ? r.nextId : 1;
	profile.nextId = Math.max(stored, maxId + 1, 1);
	return profile;
}

/** Keep the most recently retired MAX_RETIRED_NOTES; actives are untouched. */
function pruneRetired(notes: ProfileNote[]): ProfileNote[] {
	const retired = notes.filter((note) => note.status === "retired");
	if (retired.length <= MAX_RETIRED_NOTES) return notes;
	const keep = new Set(
		[...retired]
			.sort((a, b) => Date.parse(b.retired?.at ?? b.updatedAt) - Date.parse(a.retired?.at ?? a.updatedAt))
			.slice(0, MAX_RETIRED_NOTES)
			.map((note) => note.id),
	);
	return notes.filter((note) => note.status === "active" || keep.has(note.id));
}

// ─── operations ──────────────────────────────────────────────────────────────

/** The tutor's call, after schema validation: which fields apply depends on the action. */
export interface ProfileOp {
	action: "add" | "update" | "retire";
	id?: string;
	kind?: string;
	topic?: string;
	text?: string;
	evidence?: string;
	reason?: string;
}

export interface ProfileOpContext {
	/** The session the call was made in: recorded as the evidence's source. */
	chatId?: string;
	now?: string;
}

export type ProfileOpResult =
	| { ok: true; profile: LearnerProfile; note: ProfileNote; message: string }
	| { ok: false; problems: string[] };

const normalized = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const fail = (...problems: string[]): ProfileOpResult => ({ ok: false, problems });

function checkText(text: string, field: string): string | null {
	if (text.length < MIN_NOTE_CHARS) return `${field} is too short to say anything specific (at least ${MIN_NOTE_CHARS} characters).`;
	if (text.length > MAX_NOTE_CHARS) return `${field} is ${text.length} characters; keep it to ${MAX_NOTE_CHARS} (one specific observation, not a paragraph).`;
	return null;
}

function checkLabels(...texts: string[]): string | null {
	for (const text of texts) {
		const label = findProfileLabel(text);
		if (label) {
			return `${label}. Notes describe what the learner did or what helped, not a type or a rating — rewrite it as that observation (what happened, on what, how many times).`;
		}
	}
	return null;
}

/**
 * Apply the tutor's add / update / retire to a profile. Pure: returns a new
 * profile or the list of problems the model can fix and retry with. Nothing
 * is truncated silently — an over-long field is refused so the model writes
 * it tighter.
 */
export function applyProfileOp(profile: LearnerProfile, op: ProfileOp, ctx: ProfileOpContext = {}): ProfileOpResult {
	const now = ctx.now ?? new Date().toISOString();
	const text = op.text === undefined ? undefined : oneLine(op.text, 10_000);
	const topic = op.topic === undefined ? undefined : oneLine(op.topic, 10_000);
	const evidenceText = op.evidence === undefined ? undefined : oneLine(op.evidence, 10_000);
	const evidence: ProfileEvidence | null = evidenceText
		? { ...(ctx.chatId ? { chatId: ctx.chatId } : {}), at: now, text: evidenceText.slice(0, MAX_EVIDENCE_CHARS) }
		: null;
	const problems: string[] = [];
	if (evidenceText && evidenceText.length > MAX_EVIDENCE_CHARS) {
		problems.push(`evidence is ${evidenceText.length} characters; keep it to ${MAX_EVIDENCE_CHARS} (a short quote or description).`);
	}
	if (topic !== undefined && topic.length > MAX_TOPIC_CHARS) problems.push(`topic is longer than ${MAX_TOPIC_CHARS} characters.`);

	if (op.action === "add") {
		if (op.id) problems.push('add creates a new note and takes no id; to change an existing note use action "update".');
		if (!(PROFILE_KINDS as readonly string[]).includes(op.kind as string)) problems.push(`kind must be one of: ${PROFILE_KINDS.join(", ")}.`);
		if (!text) problems.push("add needs the note's text.");
		else {
			const length = checkText(text, "text");
			if (length) problems.push(length);
		}
		if (!evidence) problems.push("add needs evidence: a short quote or description of what happened in this session.");
		const labels = checkLabels(text ?? "", topic ?? "");
		if (labels) problems.push(labels);
		if (problems.length > 0) return fail(...problems);
		const duplicate = activeNotes(profile).find((note) => normalized(note.text) === normalized(text!));
		if (duplicate) return fail(`${duplicate.id} already says this. Use action "update" with this session's evidence instead of adding it again.`);
		if (activeNotes(profile).length >= MAX_ACTIVE_NOTES) {
			return fail(`The profile holds ${MAX_ACTIVE_NOTES} active notes, its limit. Retire one that no longer applies (action "retire") or fold this into an existing note with "update".`);
		}
		const note: ProfileNote = {
			id: `p${profile.nextId}`,
			kind: op.kind as ProfileKind,
			...(topic ? { topic } : {}),
			text: text!,
			evidence: [evidence!],
			author: "tutor",
			status: "active",
			createdAt: now,
			updatedAt: now,
		};
		return {
			ok: true,
			profile: { ...profile, nextId: profile.nextId + 1, notes: [...profile.notes, note] },
			note,
			message: `Added ${note.id} (${PROFILE_KIND_LABELS[note.kind]}). ${activeNotes(profile).length + 1} active note(s).`,
		};
	}

	const target = op.id ? profile.notes.find((note) => note.id === op.id) : undefined;
	if (!op.id) problems.push(`${op.action} needs the note's id (shown in the profile as p1, p2, …).`);
	else if (!target) problems.push(`No note ${op.id}. Current ids: ${activeNotes(profile).map((note) => note.id).join(", ") || "none"}.`);
	else if (target.status === "retired") problems.push(`${target.id} is already retired.`);

	if (op.action === "retire") {
		const reason = op.reason === undefined ? "" : oneLine(op.reason, 10_000);
		if (!reason) problems.push("retire needs a reason: what in the learner's work shows this no longer applies.");
		else if (reason.length > MAX_EVIDENCE_CHARS) problems.push(`reason is ${reason.length} characters; keep it to ${MAX_EVIDENCE_CHARS}.`);
		if (problems.length > 0 || !target) return fail(...problems);
		const note: ProfileNote = {
			...target,
			status: "retired",
			retired: { at: now, ...(ctx.chatId ? { chatId: ctx.chatId } : {}), reason },
			updatedAt: now,
		};
		return {
			ok: true,
			profile: { ...profile, notes: pruneRetired(profile.notes.map((n) => (n.id === note.id ? note : n))) },
			note,
			message: `Retired ${note.id}. ${activeNotes(profile).length - 1} active note(s).`,
		};
	}

	// update: new evidence is always required — a note changes because of something seen
	if (!evidence) problems.push("update needs evidence: what happened in this session that supports (or changes) the note.");
	if (op.kind !== undefined && !(PROFILE_KINDS as readonly string[]).includes(op.kind)) problems.push(`kind must be one of: ${PROFILE_KINDS.join(", ")}.`);
	if (text !== undefined) {
		const length = checkText(text, "text");
		if (length) problems.push(length);
	}
	if (target?.author === "learner" && (text !== undefined || op.kind !== undefined || topic !== undefined)) {
		problems.push(`${target.id} was written or edited by the learner, so you may not rewrite it. Add evidence with no other change, or retire it with a reason.`);
	}
	const labels = checkLabels(text ?? "", topic ?? "");
	if (labels) problems.push(labels);
	if (problems.length > 0 || !target) return fail(...problems);
	const changedText = text !== undefined ? text : target.text;
	const duplicate = activeNotes(profile).find((note) => note.id !== target.id && normalized(note.text) === normalized(changedText));
	if (duplicate) return fail(`${duplicate.id} already says this; update or retire one of the two instead of keeping both.`);
	const nextTopic = topic === undefined ? target.topic : topic || undefined;
	const { topic: _dropped, ...rest } = target;
	const note: ProfileNote = {
		...rest,
		...(nextTopic ? { topic: nextTopic } : {}),
		kind: (op.kind as ProfileKind | undefined) ?? target.kind,
		text: changedText,
		evidence: keepEvidence([...target.evidence, evidence!]),
		updatedAt: now,
	};
	return {
		ok: true,
		profile: { ...profile, notes: profile.notes.map((n) => (n.id === note.id ? note : n)) },
		note,
		message: `Updated ${note.id}.`,
	};
}

// ─── the learner's own edits (Settings) ──────────────────────────────────────

export interface ProfileEdit {
	text?: string;
	kind?: string;
	topic?: string;
}

/**
 * The learner rewrites a note. Whatever they write is kept (no label filter —
 * it is their own account of themselves); the note becomes learner-authored
 * and the tutor can no longer rewrite it. Retired notes are read-only.
 */
export function editProfileNote(profile: LearnerProfile, id: string, edit: ProfileEdit, now = new Date().toISOString()): ProfileOpResult {
	const target = profile.notes.find((note) => note.id === id);
	if (!target) return fail(`No note ${id}.`);
	if (target.status === "retired") return fail(`${id} is retired; it can be deleted but not edited.`);
	const problems: string[] = [];
	const text = edit.text === undefined ? undefined : oneLine(edit.text, 10_000);
	if (text !== undefined) {
		const length = checkText(text, "text");
		if (length) problems.push(length);
	}
	if (edit.kind !== undefined && !(PROFILE_KINDS as readonly string[]).includes(edit.kind)) problems.push(`kind must be one of: ${PROFILE_KINDS.join(", ")}.`);
	const topic = edit.topic === undefined ? undefined : oneLine(edit.topic, 10_000);
	if (topic !== undefined && topic.length > MAX_TOPIC_CHARS) problems.push(`topic is longer than ${MAX_TOPIC_CHARS} characters.`);
	if (text === undefined && edit.kind === undefined && topic === undefined) problems.push("nothing to change.");
	if (problems.length > 0) return fail(...problems);
	const nextTopic = topic === undefined ? target.topic : topic || undefined;
	const { topic: _dropped, ...rest } = target;
	const note: ProfileNote = {
		...rest,
		...(nextTopic ? { topic: nextTopic } : {}),
		kind: (edit.kind as ProfileKind | undefined) ?? target.kind,
		text: text ?? target.text,
		author: "learner",
		updatedAt: now,
	};
	return {
		ok: true,
		profile: { ...profile, notes: profile.notes.map((n) => (n.id === id ? note : n)) },
		note,
		message: `Saved ${id}.`,
	};
}

/** Remove one note outright (active or retired). Unknown id = no change. */
export function deleteProfileNote(profile: LearnerProfile, id: string): LearnerProfile {
	return { ...profile, notes: profile.notes.filter((note) => note.id !== id) };
}

/** Remove every note; `nextId` is kept so ids are still never reused. */
export function clearProfile(profile: LearnerProfile): LearnerProfile {
	return { ...profile, notes: [] };
}
