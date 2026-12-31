import { and, eq } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { davCards } from "@mailflare/plugin-sdk/host/db/schema";
import { MAX_CARD_BYTES, MAX_PUT_BODY, staleGuard } from "@mailflare/plugin-sdk/host/lib/dav/writes";
import { addressBookCollectionId, etagSeqs } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import type { ContactDetailsData } from "@mailflare/plugin-sdk/host/lib/contacts/details-types";
import { decodeCard } from "../jmap/card-decode";
import { splitEntries } from "../jmap/codec-lines";
import { isObject } from "../jmap/codec-utils";
import { parseCard } from "./card-parse";
import { cardUsage } from "./card-store";
import { plainAddressLine, plainBirthdayLine, plainEmailLines, plainNoteLine, plainOrgLine, plainPhoneLine, plainTitleLine, plainLine } from "./contact-card-builder";

const normalizeText = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}+]/gu, "");
const wholeSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000);

function textOfAddress(entry: Record<string, unknown>): string {
	if (typeof entry.full === "string" && entry.full.trim()) return entry.full;
	if (Array.isArray(entry.components)) {
		return entry.components
			.filter(isObject)
			.map((component) => (typeof component.value === "string" ? component.value : ""))
			.filter(Boolean)
			.join(" ");
	}
	return "";
}

function birthdayCompact(details: string): string | null {
	const match = /^(?:(\d{4})|--)-?(\d{2})-?(\d{2})$/.exec(details.trim());
	if (!match) return null;
	return `${match[1] ?? "--"}${match[2]}${match[3]}`;
}

function anniversaryCompact(date: Record<string, unknown>): string | null {
	const year = typeof date.year === "number" ? String(date.year).padStart(4, "0") : "--";
	const month = typeof date.month === "number" ? String(date.month).padStart(2, "0") : null;
	const day = typeof date.day === "number" ? String(date.day).padStart(2, "0") : null;
	if (!month || !day) return null;
	return `${year}${month}${day}`;
}

function missingLines(card: Record<string, unknown>, emails: string[], details: ContactDetailsData | null): string[] {
	const lines: string[] = [];
	const existingEmails = new Set<string>();
	const emailMap = isObject(card.emails) ? card.emails : {};
	for (const entry of Object.values(emailMap)) if (isObject(entry) && typeof entry.address === "string") existingEmails.add(entry.address.trim().toLowerCase());
	const wantedEmails = [...new Set([...(details?.emails ?? []), ...emails])].filter(Boolean);
	const missingEmails = wantedEmails.filter((email) => !existingEmails.has(email.trim().toLowerCase()));
	for (const line of plainEmailLines(missingEmails)) {
		// plainEmailLines caps at 20 of its own list; the card's existing addresses count too.
		if (existingEmails.size + lines.filter((item) => item.startsWith("EMAIL")).length >= 20) break;
		lines.push(line);
	}
	for (const phone of details?.phones ?? []) {
		const value = phone.value.trim();
		if (!value) continue;
		const key = normalizeText(value);
		const phoneMap = isObject(card.phones) ? card.phones : {};
		const present = Object.values(phoneMap).some((entry) => isObject(entry) && typeof entry.number === "string" && normalizeText(entry.number) === key);
		if (present) continue;
		const line = plainPhoneLine(phone);
		if (line) lines.push(line);
	}
	for (const address of details?.addresses ?? []) {
		const text = normalizeText(address.formatted);
		if (!text) continue;
		const addressMap = isObject(card.addresses) ? card.addresses : {};
		const present = Object.values(addressMap).some((entry) => isObject(entry) && normalizeText(textOfAddress(entry)) === text);
		if (present) continue;
		const line = plainAddressLine(address);
		if (line) lines.push(line);
	}
	for (const organization of details?.organization ? [details.organization] : []) {
		const name = organization.trim();
		if (!name) continue;
		const orgMap = isObject(card.organizations) ? card.organizations : {};
		const present = Object.values(orgMap).some((entry) => isObject(entry) && typeof entry.name === "string" && entry.name.trim().toLowerCase() === name.toLowerCase());
		if (!present) {
			const line = plainOrgLine(name);
			if (line) lines.push(line);
		}
	}
	for (const title of details?.title ? [details.title] : []) {
		const name = title.trim();
		if (!name) continue;
		const titleMap = isObject(card.titles) ? card.titles : {};
		const present = Object.values(titleMap).some((entry) => isObject(entry) && typeof entry.name === "string" && entry.name.trim().toLowerCase() === name.toLowerCase());
		if (!present) {
			const line = plainTitleLine(name);
			if (line) lines.push(line);
		}
	}
	if (details?.birthday) {
		const wanted = birthdayCompact(details.birthday);
		const anniversaryMap = isObject(card.anniversaries) ? card.anniversaries : {};
		const hasBirth = Object.values(anniversaryMap).some((entry) => {
			if (!isObject(entry)) return false;
			if (entry.kind && entry.kind !== "birth") return false;
			if (!isObject(entry.date)) return true;
			const existing = anniversaryCompact(entry.date);
			return existing === null || existing === wanted;
		});
		if (wanted && !hasBirth) {
			const line = plainBirthdayLine(details.birthday);
			if (line) lines.push(line);
		}
	}
	for (const note of details?.note ? [details.note] : []) {
		const value = note.trim();
		if (!value) continue;
		const noteMap = isObject(card.notes) ? card.notes : {};
		const present = Object.values(noteMap).some((entry) => isObject(entry) && typeof entry.note === "string" && entry.note.trim() === value);
		if (!present) {
			const line = plainNoteLine(value);
			if (line) lines.push(line);
		}
	}
	return lines;
}

function insertBeforeEnd(body: string, lines: string[], skip: Set<number> = new Set()): string {
	const entries = splitEntries(body);
	let end = -1;
	for (let index = entries.length - 1; index >= 0; index--) {
		if (entries[index].text.trim().toUpperCase() === "END:VCARD") {
			end = index;
			break;
		}
	}
	if (end < 0) return body;
	const eol = entries.find((entry) => entry.eol)?.eol || "\r\n";
	const prefix = entries.slice(0, end).map((entry, index) => (skip.has(index) ? "" : entry.raw)).join("");
	const suffix = entries.slice(end).map((entry, index) => (skip.has(end + index) ? "" : entry.raw)).join("");
	return `${prefix}${lines.map((line) => plainLine(line, eol)).join("")}${suffix}`;
}

/** Adds imported details missing from a linked card as plain 3.0 lines; never removes or overwrites existing lines. */
export async function mergeDetailsIntoCard(
	env: CloudflareEnv,
	userId: string,
	cardId: string,
	input: { emails: string[]; details: ContactDetailsData | null },
): Promise<"done" | "same" | "missing" | "tooLarge" | "skipped"> {
	const db = getDb(env);
	const cid = addressBookCollectionId(userId);
	for (let attempt = 0; attempt < 3; attempt++) {
		const [row] = await db.select().from(davCards).where(and(eq(davCards.id, cardId), eq(davCards.userId, userId), eq(davCards.collectionId, cid))).limit(1);
		if (!row) return "missing";
		const decoded = decodeCard(row.body);
		const lines = missingLines(decoded.card, input.emails, input.details);
		const stale = new Set((decoded.staleJsprops ?? []).map((item) => item.index));
		if (!lines.length && !stale.size) return "same";
		const body = insertBeforeEnd(row.body, lines, stale);
		if (body === row.body) return "same";
		const size = new TextEncoder().encode(body).byteLength;
		if (size > MAX_PUT_BODY) return "tooLarge";
		if (size > row.size) {
			const usage = await cardUsage(env, userId);
			if (usage.bytes - row.size + size > MAX_CARD_BYTES) return "tooLarge";
		}
		const parsed = parseCard(body);
		if ("error" in parsed) return "skipped";
		const seq = (await etagSeqs(env, cid, [cardId])).get(cardId) ?? null;
		const now = wholeSecond();
		try {
			await db.batch([
				...staleGuard(db, davCards, cid, cardId, userId, { seq, updatedAt: row.updatedAt }),
				db.update(davCards).set({ body, size, emails: JSON.stringify(parsed.emails), updatedAt: now }).where(and(eq(davCards.id, cardId), eq(davCards.userId, userId))),
			] as never);
			return "done";
		} catch (error) {
			if (!isUniqueConstraintError(error)) throw error;
		}
	}
	return "skipped";
}
