/**
 * The learner-profile STORE: data/learner-profile.json (config.
 * LEARNER_PROFILE_FILE) behind the core LearnerProfileStore port —
 * read-modify-write of one small record, NOT a ledger.
 *
 * Reads are lenient (core/learner-profile.ts sanitizes whatever is on disk;
 * a missing or unparsable file is an empty profile). Writes are atomic
 * (atomic-write.ts) and sanitized again, so the file can never hold a value
 * the sanitizer would drop. Two protections against losing the learner's
 * notes:
 *  - a file written by a NEWER format is never overwritten (write throws);
 *  - a file that exists but cannot be parsed is copied to
 *    learner-profile.json.bak before the first write replaces it.
 * Callers run read → operation → write inside one synchronous step; one
 * server process owns the file, like every other store here.
 */

import fs from "node:fs";
import path from "node:path";
import { LEARNER_PROFILE_FILE } from "../../config.ts";
import {
	isNewerProfileFormat,
	sanitizeLearnerProfile,
	type LearnerProfile,
} from "../core/learner-profile.ts";
import type { LearnerProfileStore } from "../core/ports.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

/** The parsed file, null when absent, undefined when present but unparsable. */
function readRaw(file: string): unknown | null | undefined {
	let text: string;
	try {
		text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8");
	} catch {
		return null;
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

/** A store over one file (tests pass a temp path; production uses LEARNER_PROFILE_FILE). */
export function createLearnerProfileStore(file: string): LearnerProfileStore {
	return {
		read() {
			const raw = readRaw(file);
			return sanitizeLearnerProfile(raw === undefined ? null : raw);
		},
		write(profile: LearnerProfile) {
			const existing = readRaw(file);
			if (isNewerProfileFormat(existing)) {
				throw new Error(`${path.basename(file)} was written by a newer LearnHarness; refusing to overwrite it`);
			}
			if (existing === undefined) {
				// Exists but is not valid JSON: keep the bytes the learner may want to repair.
				try { fs.copyFileSync(/* turbopackIgnore: true */ file, `${file}.bak`); }
				catch (error) { console.warn(`[store] could not back up unreadable ${file}:`, error); }
			}
			fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(file), { recursive: true });
			writeFileAtomicSync(file, `${JSON.stringify(sanitizeLearnerProfile(profile), null, "\t")}\n`, { allowInPlaceFallback: true });
		},
	};
}

export const learnerProfileStore: LearnerProfileStore = createLearnerProfileStore(LEARNER_PROFILE_FILE);
