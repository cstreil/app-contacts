import type { ContactDetailsData } from "@mailflare/plugin-sdk/host/lib/contacts/details-types";
import { decodeDataUri, encodeBase64 } from "../jmap/codec-utils";
import { escapeText, foldLine } from "../jmap/codec-lines";

/**
 * Plain normal vCard 3.0 lines for cards Mailflare writes itself (seeding, imports, the web app): FN, N, EMAIL, TEL,
 * ADR with real components, ORG, TITLE, BDAY, NOTE and PHOTO;ENCODING=b;TYPE=JPEG. No X-JSPROP and no JS* parameters,
 * so iOS, Android (DAVx5) and Thunderbird show every value.
 */

const eolOf = (eol = "\r\n") => eol;

export function plainLine(line: string, eol = "\r\n"): string {
	return `${foldLine(line, eol)}${eol}`;
}

function typeToken(type: string | undefined, phone: boolean): string {
	const lower = (type ?? "").trim().toLowerCase();
	if (!lower) return "";
	if (phone) {
		const map: Record<string, string> = { cell: "CELL", mobile: "CELL", home: "HOME", work: "WORK", fax: "FAX", pager: "PAGER", voice: "VOICE", text: "TEXT", "main-number": "MAIN" };
		if (map[lower]) return map[lower];
	} else {
		const map: Record<string, string> = { home: "HOME", work: "WORK" };
		if (map[lower]) return map[lower];
	}
	return /^[A-Za-z0-9-]{1,20}$/.test(type ?? "") ? (type as string).trim().toUpperCase() : "";
}

export function plainEmailLines(emails: string[]): string[] {
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const raw of emails) {
		const email = raw.trim();
		const lower = email.toLowerCase();
		if (!email || seen.has(lower) || lines.length >= 20) continue;
		seen.add(lower);
		lines.push(`EMAIL;TYPE=INTERNET:${escapeText(email)}`);
	}
	return lines;
}

export function plainPhoneLine(phone: { type?: string; value: string }): string | null {
	const value = phone.value.trim();
	if (!value) return null;
	const type = typeToken(phone.type, true);
	return `TEL${type ? `;TYPE=${type}` : ""}:${escapeText(value)}`;
}

export function plainAddressLine(address: { type?: string; formatted: string }): string | null {
	const formatted = address.formatted.trim();
	if (!formatted) return null;
	const type = typeToken(address.type, false);
	// The whole formatted address goes into the street component: clients that ignore LABEL still show it.
	return `ADR${type ? `;TYPE=${type}` : ""}:;;${escapeText(formatted)};;;;`;
}

export function plainOrgLine(organization: string): string | null {
	const name = organization.trim();
	return name ? `ORG:${escapeText(name)}` : null;
}

export function plainTitleLine(title: string): string | null {
	const name = title.trim();
	return name ? `TITLE:${escapeText(name)}` : null;
}

export function plainBirthdayLine(birthday: string): string | null {
	const value = birthday.trim();
	if (!/^(?:\d{4}|--)-?\d{2}-?\d{2}$/.test(value)) return null;
	const compact = value.replace(/-/g, "");
	return `BDAY:${value.startsWith("--") ? `--${compact}` : compact}`;
}

export function plainNoteLine(note: string): string | null {
	const value = note.trim();
	return value ? `NOTE:${escapeText(value)}` : null;
}

export function imageSubtype(mime: string): string {
	const lower = mime.trim().toLowerCase().split(";")[0];
	if (lower === "image/jpeg" || lower === "image/jpg" || lower === "jpeg" || lower === "jpg") return "JPEG";
	if (lower === "image/png" || lower === "png") return "PNG";
	if (lower === "image/gif" || lower === "gif") return "GIF";
	if (lower === "image/webp" || lower === "webp") return "WEBP";
	return "JPEG";
}

/** `PHOTO;ENCODING=b;TYPE=JPEG:<base64>` (no data URI, no MEDIATYPE parameter), or null for an invalid image. */
export function plainPhotoLine(uri: string, mime: string | undefined, kind: "photo" | "logo" | "sound" = "photo"): string | null {
	const data = decodeDataUri(uri, 10 * 1024 * 1024);
	if (!data || !data.bytes.byteLength) return null;
	const type = mime || data.mime;
	const lineName = kind === "logo" ? "LOGO" : kind === "sound" ? "SOUND" : "PHOTO";
	return `${lineName};ENCODING=b;TYPE=${imageSubtype(type)}:${encodeBase64(data.bytes)}`;
}

export function detailLines(details: ContactDetailsData | null | undefined): string[] {
	if (!details) return [];
	const lines: string[] = [];
	for (const phone of details.phones ?? []) {
		const line = plainPhoneLine(phone);
		if (line) lines.push(line);
	}
	for (const address of details.addresses ?? []) {
		const line = plainAddressLine(address);
		if (line) lines.push(line);
	}
	if (details.organization) {
		const line = plainOrgLine(details.organization);
		if (line) lines.push(line);
	}
	if (details.title) {
		const line = plainTitleLine(details.title);
		if (line) lines.push(line);
	}
	if (details.birthday) {
		const line = plainBirthdayLine(details.birthday);
		if (line) lines.push(line);
	}
	if (details.note) {
		const line = plainNoteLine(details.note);
		if (line) lines.push(line);
	}
	return lines;
}

function structuredName(name: string): string {
	const space = name.lastIndexOf(" ");
	const family = space < 0 ? name : name.slice(space + 1);
	const given = space < 0 ? "" : name.slice(0, space).trim();
	return `${escapeText(family)};${escapeText(given)};;;`;
}

export function buildPlainContactCard(input: {
	uid: string;
	name: string | null;
	emails: string[];
	details?: ContactDetailsData | null;
	avatar?: { uri: string; mime: string } | null;
}): string {
	const eol = eolOf();
	const cleanEmails = input.emails.map((email) => email.trim()).filter(Boolean);
	const display = input.name?.trim() || cleanEmails[0] || input.uid;
	const lines = [
		"BEGIN:VCARD",
		"VERSION:3.0",
		"PRODID:-//Mailflare//Contacts//EN",
		`UID:${escapeText(input.uid)}`,
		`FN:${escapeText(display)}`,
		`N:${structuredName(display)}`,
		...plainEmailLines([...(input.details?.emails ?? []), ...cleanEmails]),
		...detailLines(input.details),
	];
	if (input.avatar) {
		const photo = plainPhotoLine(input.avatar.uri, input.avatar.mime, "photo");
		if (photo) lines.push(photo);
	}
	lines.push("END:VCARD");
	return lines.map((line) => plainLine(line, eol)).join("");
}

/** Builds a plain 3.0 vCard with all imported contact details. */
export function buildRichContactCard(input: {
	uid: string;
	name: string | null;
	emails: string[];
	details: ContactDetailsData;
	avatar?: { uri: string; mime: string } | null;
}): string {
	return buildPlainContactCard(input);
}
