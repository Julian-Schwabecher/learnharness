/**
 * One-time import of the learner's Aleph data into a LearnHarness data directory (LH_DATA_DIR).
 *
 *   cd <learnharness checkout>
 *   LH_DATA_DIR=<data dir> npx tsx plugins/aleph-bridge/import/aleph-import.ts [--dry-run]
 *     [--vault ~/Obsidian/Learn] [--conversations ~/claude/learn/app/sessions/conversations]
 *
 * Stop the LearnHarness server that owns LH_DATA_DIR first: the graph ledgers and the flashcards file are
 * read-modify-write, and a running server would overwrite or miss them. Aleph's files are only read.
 *
 * What it writes:
 * - graph: every Aleph idea as a proposition and every chain as a chain, with stable ids (n_/arg_ + hash of the
 *   Aleph id) and Aleph's dates. Each course's study map is a notes source, and an idea's birth source is its first
 *   course, so the graph clusters by course. Ideas a conversation produced also link to that imported conversation.
 *   Ledger lines are appended directly, not through the extraction merge (which would mint new ids, stamp "now" and
 *   simplify chains).
 * - chats: each saved Aleph conversation as a past session (plain text messages: tutor prose, their messages, each
 *   question with their answer and the grade), in a folder per course, with coverage written so LearnHarness does not
 *   extract them again. Teaching sessions get a probe hand-off so continuing one goes to the teacher, not a new probe.
 * - flashcards: Aleph's (unreviewed) cards as new cards on the same propositions; enables the flashcards plugin.
 * - the aleph-bridge plugin's data: mistakes.json, practice.jsonl, learner.json and an id map; enables the plugin.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { PATHS } from "../../../config.ts";
import { graphStore } from "../../../src/store/graph.ts";
import { sourceOrganizationStore } from "../../../src/store/source-organization.ts";
import { coverageSlots } from "../../../src/core/coverage.ts";
import { settleGraphLayout } from "../../../src/core/layout-settle.ts";
import type { LhMessage } from "../../../src/core/native-messages.ts";

const require = createRequire(import.meta.url);
const scheduler = require("../../flashcards/src/scheduler.cjs") as { createSchedule: () => unknown };

// ── arguments ────────────────────────────────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
	const value = args[args.indexOf(name) + 1];
	return args.includes(name) && value ? path.resolve(value.replace(/^~(?=\/)/, os.homedir())) : fallback;
};
const DRY = args.includes("--dry-run");
const VAULT = flag("--vault", path.join(os.homedir(), "Obsidian", "Learn"));
const CONVERSATIONS = flag("--conversations", path.join(os.homedir(), "claude", "learn", "app", "sessions", "conversations"));
const LEARN = path.join(VAULT, ".learn");
const DATA = path.dirname(PATHS.chats);
if (!process.env.LH_DATA_DIR) throw new Error("Set LH_DATA_DIR to the LearnHarness data directory to import into.");

// ── Aleph shapes (mcp/src/chains-store.ts, conversations.ts, flashcards/types.ts) ──────────────────────────
interface AlephSource { kind: "session" | "file" | "map"; id?: string; course?: string; at?: string }
interface AlephProp { id: string; name: string; statement: string; classes: string[]; at?: string; aliases?: string[]; sources?: AlephSource[] }
interface AlephChain { id: string; premises: string[]; conclusion: string; kind?: string; at?: string; sources?: AlephSource[] }
interface AlephGraph { version: number; props: AlephProp[] | Record<string, AlephProp>; chains: AlephChain[] | Record<string, AlephChain>; legacy?: Record<string, Record<string, string>>; merged?: Record<string, string> }
type Item = Record<string, unknown> & { kind: string; id?: string };
interface IndexEntry { id: string; course?: string; mode?: string; exam?: string; focus?: string; title?: string; startedAt?: string; savedAt?: string }

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, "utf8")) as T;
const hex12 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const values = <T>(v: T[] | Record<string, T>): T[] => (Array.isArray(v) ? v : Object.values(v));
const now = new Date().toISOString();

// ── refuse a second import ───────────────────────────────────────────────────────────────────────────────────
if (graphStore.readNodes().length > 0) throw new Error(`${PATHS.chats}/../graph already has propositions: this importer only fills an empty graph.`);

// ── courses: one notes source per study map ──────────────────────────────────────────────────────────────────
const courses = new Map<string, { code: string; name: string; file: string; srcId: string; folderId: string; label: string }>();
for (const f of fs.readdirSync(path.join(VAULT, "Courses"))) {
	const m = /^([A-Z]{3}\d{3}[A-Z0-9]*) (.+)\.md$/.exec(f);
	const [code, name] = [m?.[1], m?.[2]];
	if (!code || !name) continue;
	const file = path.join(VAULT, "Courses", f);
	courses.set(code, { code, name, file, srcId: `src_${hex12(file)}`, folderId: `folder_aleph_${code.toLowerCase()}`, label: `${code} ${name}` });
}
const courseOf = (code: string | undefined) => (code ? courses.get(code.toUpperCase()) : undefined);

// ── conversations → chats ────────────────────────────────────────────────────────────────────────────────────
const STAMPS = {
	api: "faux",
	provider: "imported",
	model: "aleph",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
} as const;
const PRACTICE_MODES = new Set(["exam", "practice", "edge", "homework", "retest"]);

function text(v: unknown): string {
	if (v === undefined || v === null) return "";
	if (typeof v === "string") return v;
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	if (Array.isArray(v)) return v.map(text).filter(Boolean).join("\n");
	if (typeof v === "object") {
		const o = v as Record<string, unknown>;
		for (const k of ["text", "answer", "value", "label"]) if (typeof o[k] === "string") return o[k] as string;
		return Object.entries(o)
			.map(([k, x]) => `${k}: ${text(x)}`)
			.filter((l) => !l.endsWith(": "))
			.join("\n");
	}
	return "";
}

function questionParts(it: Item): { ask: string; answer: string; after: string } {
	const label = text(it.label) || "Problem";
	const options = Array.isArray(it.options) ? (it.options as unknown[]).map((o, i) => `${String.fromCharCode(65 + i)}. ${text(o)}`).join("\n") : "";
	const ask = [`**${label}**${it.tool ? ` (${text(it.tool)})` : ""}`, text(it.question), options].filter(Boolean).join("\n\n");
	const answer = [text(it.answer) || (it.picked !== undefined ? `Picked: ${text(it.picked)}` : ""), it.confidence ? `(How sure: ${text(it.confidence)})` : ""].filter(Boolean).join("\n");
	const grade = text(it.verdict) || text(it.grade) || (typeof it.correct === "boolean" ? (it.correct ? "right" : "not right") : "");
	const after = [grade ? `**Grade:** ${grade}` : "", text(it.slip) ? `**Where it went wrong:** ${text(it.slip)}` : "", text(it.why), text(it.key) ? `**Answer key:** ${text(it.key)}` : "", text(it.worked) ? `**Worked solution:**\n${text(it.worked)}` : ""].filter(Boolean).join("\n\n");
	return { ask, answer, after };
}

interface Built { record: Record<string, unknown>; messages: LhMessage[]; course?: string; aleph: string }

function buildChat(entry: IndexEntry, file: { sessionId: string; course?: string; items: Item[]; startedAt?: string; savedAt?: string; mode?: string }): Built {
	const course = (file.course || entry.course || "").toUpperCase() || undefined;
	const mode = entry.mode || file.mode || "lesson";
	const practice = PRACTICE_MODES.has(mode);
	const chatId = `chat_aleph_${file.sessionId.replace(/[^A-Za-z0-9]/g, "").slice(0, 16)}`;
	const start = Date.parse(file.startedAt || entry.startedAt || now);
	const end = Math.max(start, Date.parse(file.savedAt || entry.savedAt || file.startedAt || now));
	const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
	const say = (role: "user" | "assistant", t: string) => {
		const s = t.trim();
		if (!s) return;
		const last = turns[turns.length - 1];
		if (last && last.role === role) last.text += `\n\n${s}`;
		else turns.push({ role, text: s });
	};
	const title0 = entry.title || entry.focus || `${mode} ${new Date(start).toISOString().slice(0, 10)}`;
	const title = course && !title0.startsWith(course) ? `${course} · ${title0}` : title0;
	say("user", `*(Imported from Aleph: a ${mode} session${course ? ` in ${course}` : ""}, ${new Date(start).toISOString().slice(0, 10)}${entry.focus ? `, on ${entry.focus}` : ""}. Pictures and handwritten pages are not included.)*`);
	for (const it of file.items ?? []) {
		if (it.kind === "tutor") say("assistant", text(it.text));
		else if (it.kind === "user") say("user", text(it.text));
		else if (it.kind === "question") {
			const q = questionParts(it);
			say("assistant", q.ask);
			if (q.answer) say("user", q.answer);
			if (q.after) say("assistant", q.after);
		} else if (it.kind === "figure") say("assistant", `*[Figure: ${text(it.caption) || text(it.file) || "picture"}]*`);
		else if (it.kind === "page") say("user", `*[Handwritten page: ${text(it.name) || "page"}]*`);
	}
	if (turns[turns.length - 1]?.role !== "assistant") say("assistant", "*(End of the imported conversation.)*");

	const n = turns.length + (practice ? 0 : 2);
	let i = 0;
	const at = () => Math.round(start + ((end - start) * i++) / Math.max(1, n - 1));
	const messages: LhMessage[] = [];
	const first = turns.shift()!;
	messages.push({ id: `msg_${hex12(`${chatId}:0`)}`, role: "user", content: first.text, timestamp: at() } as unknown as LhMessage);
	if (!practice) {
		// The probe already happened in Aleph: a hand-off so that continuing this session goes to the teacher.
		const callId = `toolu_aleph_${hex12(`${chatId}:probe`)}`;
		messages.push({ id: `msg_${hex12(`${chatId}:probe-call`)}`, role: "assistant", content: [{ type: "toolCall", id: callId, name: "probe_done", arguments: { assessment: { strands: [{ strand: entry.focus || course || "this topic", assessment: "Imported from Aleph: what the learner showed is in the transcript of this session; re-check anything the next step relies on." }], summary: `Imported ${mode} session${course ? ` in ${course}` : ""}.` } } }], timestamp: at(), ...STAMPS, stopReason: "toolUse" } as unknown as LhMessage);
		messages.push({ id: `msg_${hex12(`${chatId}:probe-result`)}`, role: "toolResult", toolCallId: callId, toolName: "probe_done", content: [{ type: "text", text: "Assessment recorded." }], details: { ok: true }, isError: false, timestamp: at() } as unknown as LhMessage);
	}
	turns.forEach((t, k) => {
		const id = `msg_${hex12(`${chatId}:${k + 1}`)}`;
		messages.push(t.role === "user" ? ({ id, role: "user", content: t.text, timestamp: at() } as unknown as LhMessage) : ({ id, role: "assistant", content: [{ type: "text", text: t.text }], timestamp: at(), ...STAMPS, stopReason: "stop" } as unknown as LhMessage));
	});
	const record = {
		id: chatId,
		title,
		createdAt: new Date(start).toISOString(),
		updatedAt: new Date(end).toISOString(),
		version: 2,
		...(practice ? { kind: "practice" } : {}),
		messages,
	};
	return { record, messages, course, aleph: file.sessionId };
}

const index = readJson<Record<string, IndexEntry>>(path.join(CONVERSATIONS, "index.json"));
const chats: Built[] = [];
for (const entry of Object.values(index)) {
	const f = path.join(CONVERSATIONS, `${entry.id}.json`);
	if (!fs.existsSync(f)) continue;
	chats.push(buildChat(entry, readJson(f)));
}
const chatOfSession = new Map(chats.map((c) => [c.aleph, String(c.record.id)]));

// ── graph ────────────────────────────────────────────────────────────────────────────────────────────────────
const graph = readJson<AlephGraph>(path.join(LEARN, "chains", "graph.json"));
if (graph.version !== 3) throw new Error(`expected Aleph graph version 3, found ${graph.version}`);
const props = values(graph.props);
const chains = values(graph.chains);
const nodeId = (alephId: string) => `n_${hex12(`aleph:${alephId}`)}`;
const chainId = (alephId: string) => `arg_${hex12(`aleph:${alephId}`)}`;
const known = new Set(props.map((p) => p.id));
const birthOf = new Map<string, string>();
const nodes = props
	.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
	.map((p) => {
		const provenance: Array<{ chatId: string; messageId: string }> = [];
		const add = (chatId: string | undefined) => {
			if (chatId && !provenance.some((x) => x.chatId === chatId)) provenance.push({ chatId, messageId: "" });
		};
		for (const cls of p.classes ?? []) add(courseOf(cls)?.srcId);
		for (const s of p.sources ?? []) if (s.kind === "session" && s.id) add(chatOfSession.get(s.id));
		const birth = provenance[0]?.chatId ?? `src_${hex12("aleph:unsorted")}`;
		add(birth);
		birthOf.set(p.id, birth);
		return { id: nodeId(p.id), name: p.name, statement: p.statement, aliases: p.aliases ?? [], createdAt: p.at ? new Date(p.at).toISOString() : now, provenance };
	});
const kept = chains.filter((c) => c.premises.length > 0 && c.premises.every((x) => known.has(x)) && known.has(c.conclusion) && !c.premises.includes(c.conclusion));
const graphChains = kept.map((c) => ({
	id: chainId(c.id),
	premises: c.premises.map(nodeId),
	conclusion: nodeId(c.conclusion),
	createdAt: c.at ? new Date(c.at).toISOString() : now,
	provenance: [{ chatId: birthOf.get(c.conclusion)!, messageId: "" }],
}));

// ── flashcards ───────────────────────────────────────────────────────────────────────────────────────────────
interface AlephCardProp { key: string; origin: string; course: string; id: string; name: string; statement: string; cues: Array<{ id: string; question: string; answer: string }> }
const cardsFile = path.join(LEARN, "flashcards", "cards.json");
const cardProps = fs.existsSync(cardsFile) ? values(readJson<{ props: AlephCardProp[] | Record<string, AlephCardProp> }>(cardsFile).props) : [];
const reviewsFile = path.join(LEARN, "flashcards", "reviews.jsonl");
if (fs.existsSync(reviewsFile) && fs.readFileSync(reviewsFile, "utf8").trim()) throw new Error("Aleph has flashcard reviews: this importer only carries unreviewed cards; extend it before importing.");
const flashFile = path.join(DATA, "core-plugin-data", "flashcards", "flashcards.json");
const decks = new Map<string, { id: string; name: string; sourceId: string; newLimit: number; propositionIds: string[] }>();
const flashProps: Record<string, unknown> = {};
for (const p of cardProps) {
	if (p.origin !== "graph" || !known.has(p.id)) continue;
	const id = nodeId(p.id);
	const src = birthOf.get(p.id)!;
	const c = courseOf(p.course);
	let deck = decks.get(src);
	if (!deck) {
		deck = { id: randomUUID(), name: c?.label ?? p.course, sourceId: src, newLimit: 20, propositionIds: [] };
		decks.set(src, deck);
	}
	deck.propositionIds.push(id);
	flashProps[id] = { id, origin: "graph", name: p.name, statement: p.statement, snapshot: { id, name: p.name, statement: p.statement }, cues: p.cues.map((q) => ({ id: q.id || randomUUID(), question: q.question, answer: q.answer, latestRating: null })), schedule: scheduler.createSchedule(), firstReviewedAt: null, learningCueId: null, version: 0 };
}

// ── report, then write ───────────────────────────────────────────────────────────────────────────────────────
const report = {
	into: DATA,
	courses: [...courses.values()].map((c) => c.label),
	propositions: nodes.length,
	chains: { aleph: chains.length, imported: graphChains.length },
	sessions: chats.length,
	sessionMessages: chats.reduce((n, c) => n + c.messages.length, 0),
	flashcards: { propositions: Object.keys(flashProps).length, cues: Object.values(flashProps).reduce((n: number, p) => n + (p as { cues: unknown[] }).cues.length, 0) },
};
console.log(JSON.stringify(report, null, 1));
if (DRY) {
	console.log("dry run: nothing written");
	process.exit(0);
}

// chats
fs.mkdirSync(PATHS.chats, { recursive: true });
for (const c of chats) {
	const file = path.join(PATHS.chats, `${c.record.id}.json`);
	if (fs.existsSync(file)) throw new Error(`${file} exists`);
	fs.writeFileSync(file, `${JSON.stringify(c.record, null, "\t")}\n`);
}
// graph ledgers
for (const n of nodes) graphStore.appendNode(n);
for (const c of graphChains) graphStore.appendChain(c);
for (const c of courses.values()) {
	graphStore.upsertSource({ id: c.srcId, filePath: c.file, importedAt: now });
	graphStore.appendCheckpoint({ chatId: c.srcId, foldedAt: now });
}
for (const c of chats) for (const slot of coverageSlots(c.messages)) if (slot.tokens > 0) graphStore.appendCoverage({ chatId: String(c.record.id), fp: slot.fp, tokens: slot.tokens, foldedAt: now });
// folders: one per course, holding its study-map source and its sessions
const org = sourceOrganizationStore.read();
for (const c of courses.values()) {
	if (!org.folders.some((f) => f.id === c.folderId)) org.folders.push({ id: c.folderId, name: c.label, parentId: null, createdAt: now });
	org.placements[c.srcId] = { folderId: c.folderId, name: c.label };
}
for (const c of chats) {
	const folder = courseOf(c.course)?.folderId;
	if (folder) org.placements[String(c.record.id)] = { folderId: folder };
}
sourceOrganizationStore.write(org);
settleGraphLayout(graphStore);

// flashcards (only into an absent or empty file: a running plugin's own data is never overwritten)
if (Object.keys(flashProps).length) {
	const existing = fs.existsSync(flashFile) ? readJson<{ propositions?: Record<string, unknown> }>(flashFile) : null;
	if (existing && Object.keys(existing.propositions ?? {}).length) console.warn("flashcards.json already has cards: Aleph's cards were not added");
	else {
		fs.mkdirSync(path.dirname(flashFile), { recursive: true });
		const state = { version: 1, revision: 0, settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, fuzz: false, chunkBudget: 4000, modelOverride: null }, decks: [...decks.values()], propositions: flashProps, reviews: [], batches: [] };
		fs.writeFileSync(flashFile, `${JSON.stringify(state)}\n`);
	}
}

// the bridge plugin's data
const pluginData = path.join(DATA, "plugins", "aleph-bridge", "data");
fs.mkdirSync(pluginData, { recursive: true });
for (const name of ["mistakes.json", "practice.jsonl", "learner.json", "discussed.json"]) {
	const from = path.join(LEARN, name);
	const to = path.join(pluginData, name);
	if (fs.existsSync(from) && !fs.existsSync(to)) fs.copyFileSync(from, to);
}
const idMap = {
	ideas: Object.fromEntries(props.map((p) => [p.id, nodeId(p.id)])),
	chains: Object.fromEntries(kept.map((c) => [c.id, chainId(c.id)])),
	legacy: graph.legacy ?? {},
	merged: graph.merged ?? {},
	sessions: Object.fromEntries(chatOfSession),
	sources: Object.fromEntries([...courses.values()].map((c) => [c.code, c.srcId])),
};
fs.writeFileSync(path.join(pluginData, "id-map.json"), `${JSON.stringify(idMap)}\n`);
fs.writeFileSync(path.join(pluginData, "imported.json"), `${JSON.stringify({ at: now, ...report }, null, 1)}\n`);

// enable flashcards and the bridge (kept as they are otherwise)
const stateFile = path.join(DATA, "plugins-state.json");
const pluginState = fs.existsSync(stateFile) ? readJson<{ version: number; enabled: Record<string, boolean> }>(stateFile) : { version: 1, enabled: {} };
pluginState.enabled = { ...pluginState.enabled, flashcards: true, "aleph-bridge": true };
fs.writeFileSync(stateFile, `${JSON.stringify(pluginState)}\n`);
console.log("imported");
