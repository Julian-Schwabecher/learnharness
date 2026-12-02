"use client";
/**
 * Settings → Learner profile (learner-profile wave): the learner's side of
 * the remembered profile (src/core/learner-profile.ts). Everything the tutor
 * has recorded is here, with the evidence it recorded it on: edit any note,
 * delete one or all, or switch the feature off. Nothing is hidden and
 * nothing here is a score — the notes are observations about what helped or
 * got in the way.
 *
 * Two persistence paths, kept apart on purpose: the switch is a setting
 * (agent.learnerProfile, written through the agent section like every other
 * agent switch), the notes are data (their own /api/learner-profile routes,
 * like prompt overrides). Turning the switch off never touches the notes.
 */

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	MAX_ACTIVE_NOTES,
	MAX_NOTE_CHARS,
	MAX_TOPIC_CHARS,
	PROFILE_KINDS,
	PROFILE_KIND_HINTS,
	PROFILE_KIND_LABELS,
	activeNotes,
	retiredNotes,
	type AgentSettings,
	type LearnerProfileView,
	type ProfileKind,
	type ProfileNote,
} from "@/src/core";
import { SettingsGroup, SettingsRow, ThinSelect, Toggle } from "./controls.tsx";

/** Compose the opt-in switch into the agent section (the section PUT is
 *  replace-whole, so the row must carry its siblings). Pure — exported for tests. */
export function composeLearnerProfile(agent: AgentSettings | undefined, on: boolean): AgentSettings {
	return { ...agent, learnerProfile: { enabled: on } };
}

interface Draft {
	id: string;
	kind: ProfileKind;
	topic: string;
	text: string;
}

const day = (iso: string): string => iso.slice(0, 10);

async function call(method: "GET" | "PUT" | "DELETE", url: string, body?: unknown): Promise<LearnerProfileView> {
	const res = await fetch(url, {
		method,
		...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
	});
	const json = (await res.json().catch(() => null)) as (LearnerProfileView & { error?: string }) | null;
	if (!res.ok || !json?.profile) throw new Error(json?.error ?? `request failed (${res.status})`);
	return json;
}

export function LearnerProfileSection({
	agent,
	onSectionChange,
}: {
	agent: AgentSettings | undefined;
	onSectionChange: (next: AgentSettings) => boolean | Promise<boolean>;
}) {
	const [view, setView] = useState<LearnerProfileView | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [draft, setDraft] = useState<Draft | null>(null);
	const [confirmClear, setConfirmClear] = useState(false);
	const enabled = agent?.learnerProfile?.enabled === true;

	useEffect(() => {
		let alive = true;
		call("GET", "/api/learner-profile")
			.then((loaded) => { if (alive) setView(loaded); })
			.catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)); });
		return () => { alive = false; };
	}, []);

	const run = useCallback(async (action: () => Promise<LearnerProfileView>): Promise<boolean> => {
		setError(null);
		try {
			setView(await action());
			return true;
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
			return false;
		}
	}, []);

	const active = view ? activeNotes(view.profile) : [];
	const retired = view ? retiredNotes(view.profile) : [];

	return (
		<>
			<SettingsRow
				label="Remember how I learn"
				hint={enabled
					? "On: the tutor reads your notes and adds to them as it sees evidence."
					: "Off: the tutor neither reads nor writes the profile. Notes below stay until you delete them."}
				testid="learner-profile-row-enabled"
			>
				<Toggle checked={enabled} label="learner profile" onChange={(on) => onSectionChange(composeLearnerProfile(agent, on))} />
			</SettingsRow>
			<p className="text-xs text-muted-foreground/70" data-testid="learner-profile-about">
				When on, the tutor keeps short notes across sessions: what helped you, a difficulty that keeps coming back, something to check next time,
				and what you have said you prefer. Each note comes with the evidence it was written on. Notes describe what happened, not what you are:
				no scores, no learning-style labels. They are plain text in your data folder and are sent to your model provider as part of each session&apos;s
				instructions (at most {MAX_ACTIVE_NOTES} notes).
			</p>
			{error && <p role="alert" className="text-xs text-error" data-testid="learner-profile-error">{error}</p>}
			<SettingsGroup label={`Notes${view ? ` (${active.length}/${MAX_ACTIVE_NOTES})` : ""}`} testid="learner-profile-notes">
				{view === null ? (
					!error && <p className="text-xs text-muted-foreground/70">Loading notes…</p>
				) : active.length === 0 ? (
					<p className="text-xs text-muted-foreground/70" data-testid="learner-profile-empty">
						No notes yet.{enabled ? " They appear here as the tutor sees evidence in your sessions." : " Turn the profile on to let the tutor start keeping notes."}
					</p>
				) : (
					active.map((note) => (
						<NoteCard
							key={note.id}
							note={note}
							sessions={view.sessions}
							draft={draft?.id === note.id ? draft : null}
							onEdit={() => setDraft({ id: note.id, kind: note.kind, topic: note.topic ?? "", text: note.text })}
							onDraft={setDraft}
							onCancel={() => setDraft(null)}
							onSave={async (d) => {
								if (await run(() => call("PUT", `/api/learner-profile/${note.id}`, { kind: d.kind, topic: d.topic, text: d.text }))) setDraft(null);
							}}
							onDelete={() => void run(() => call("DELETE", `/api/learner-profile/${note.id}`))}
						/>
					))
				)}
			</SettingsGroup>
			{retired.length > 0 && (
				<details className="text-xs" data-testid="learner-profile-retired">
					<summary className="cursor-pointer text-muted-foreground">Retired ({retired.length}): no longer used by the tutor</summary>
					<div className="mt-2 flex flex-col">
						{retired.map((note) => (
							<div key={note.id} className="border-t border-border/50 py-2" data-testid={`learner-note-${note.id}`}>
								<p className="font-prose text-(length:--lh-prose-size) text-muted-foreground line-through">{note.text}</p>
								<p className="mt-0.5 text-muted-foreground/80">
									Retired {note.retired ? day(note.retired.at) : ""}{note.retired?.reason ? `: ${note.retired.reason}` : ""}
								</p>
								<Button type="button" size="xs" variant="ghost" className="mt-1 text-error hover:text-error"
									onClick={() => void run(() => call("DELETE", `/api/learner-profile/${note.id}`))}>Delete</Button>
							</div>
						))}
					</div>
				</details>
			)}
			{view !== null && view.profile.notes.length > 0 && (
				<div className="flex items-center gap-2 pt-1">
					{confirmClear ? (
						<>
							<span className="text-xs text-muted-foreground">Delete all {view.profile.notes.length} notes?</span>
							<Button type="button" size="xs" variant="outline" className="text-error hover:text-error" data-testid="learner-profile-clear-confirm"
								onClick={() => void run(() => call("DELETE", "/api/learner-profile")).then(() => setConfirmClear(false))}>Delete all</Button>
							<Button type="button" size="xs" variant="ghost" onClick={() => setConfirmClear(false)}>Cancel</Button>
						</>
					) : (
						<Button type="button" size="xs" variant="ghost" className="text-muted-foreground hover:text-error" data-testid="learner-profile-clear"
							onClick={() => setConfirmClear(true)}>Delete all notes…</Button>
					)}
				</div>
			)}
		</>
	);
}

function NoteCard({ note, sessions, draft, onEdit, onDraft, onCancel, onSave, onDelete }: {
	note: ProfileNote;
	sessions: Record<string, string | null>;
	draft: Draft | null;
	onEdit: () => void;
	onDraft: (draft: Draft) => void;
	onCancel: () => void;
	onSave: (draft: Draft) => void | Promise<void>;
	onDelete: () => void;
}) {
	return (
		<div role="group" aria-label={`${PROFILE_KIND_LABELS[note.kind]}: ${note.text}`} data-testid={`learner-note-${note.id}`} className="border-t border-border/50 py-3 font-ui">
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-muted-foreground">
				<span>
					<span className="uppercase tracking-widest">{PROFILE_KIND_LABELS[note.kind]}</span>
					{note.topic && <span> · {note.topic}</span>}
				</span>
				<span>{note.author === "learner" ? "edited by you · " : ""}updated {day(note.updatedAt)}</span>
			</div>
			{draft ? (
				<div className="mt-2 flex flex-col gap-2">
					<div className="flex flex-wrap gap-2">
						<ThinSelect value={draft.kind} ariaLabel="Note kind" testid="learner-note-kind" onChange={(kind) => onDraft({ ...draft, kind: kind as ProfileKind })}>
							{PROFILE_KINDS.map((kind) => <option key={kind} value={kind} title={PROFILE_KIND_HINTS[kind]}>{PROFILE_KIND_LABELS[kind]}</option>)}
						</ThinSelect>
						<input
							value={draft.topic}
							maxLength={MAX_TOPIC_CHARS}
							placeholder="Topic (optional)"
							aria-label="Note topic"
							data-testid="learner-note-topic"
							onChange={(e) => onDraft({ ...draft, topic: e.target.value })}
							className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 font-ui text-xs text-foreground outline-none"
						/>
					</div>
					<textarea
						value={draft.text}
						maxLength={MAX_NOTE_CHARS}
						rows={3}
						aria-label="Note text"
						data-testid="learner-note-text"
						onChange={(e) => onDraft({ ...draft, text: e.target.value })}
						className="w-full resize-y rounded-sm border border-border bg-background p-2 font-ui text-xs text-foreground outline-none"
					/>
					<div className="flex items-center gap-2">
						<Button type="button" size="xs" variant="outline" data-testid="learner-note-save" disabled={draft.text.trim().length === 0} onClick={() => void onSave(draft)}>Save</Button>
						<Button type="button" size="xs" variant="ghost" onClick={onCancel}>Cancel</Button>
						<span className="text-xs text-muted-foreground/70">{draft.text.length}/{MAX_NOTE_CHARS}</span>
					</div>
				</div>
			) : (
				<>
					<p className="mt-1 font-prose text-(length:--lh-prose-size) text-foreground">{note.text}</p>
					{note.evidence.length > 0 && (
						<ul className="mt-1.5 flex flex-col gap-0.5 text-xs text-muted-foreground" data-testid={`learner-note-evidence-${note.id}`}>
							{note.evidence.map((e, i) => (
								<li key={i}>
									Evidence: {e.text}
									<span className="text-muted-foreground/70">
										{e.chatId ? ` — ${sessions[e.chatId] ?? "a deleted session"}` : ""}, {day(e.at)}
									</span>
								</li>
							))}
						</ul>
					)}
					<div className="mt-1.5 flex items-center gap-1">
						<Button type="button" size="xs" variant="ghost" data-testid={`learner-note-edit-${note.id}`} onClick={onEdit}>Edit</Button>
						<Button type="button" size="xs" variant="ghost" className="text-muted-foreground hover:text-error" data-testid={`learner-note-delete-${note.id}`} onClick={onDelete}>Delete</Button>
					</div>
				</>
			)}
		</div>
	);
}
