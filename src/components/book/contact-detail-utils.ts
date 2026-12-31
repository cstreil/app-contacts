import {
	addressEntries,
	addressKindOf,
	cardDisplayName,
	cardEmails,
	cardPrimaryEmail,
	emailEntries,
	firstBirthday,
	firstNote,
	firstOrganizationName,
	firstTitleName,
	formatBirthdayValue,
	linkEntries,
	parseBirthday,
	phoneEntries,
	phoneKindOf,
} from "../../routes/book/card-fields";

export type Obj = Record<string, unknown>;
export const isObj = (value: unknown): value is Obj => !!value && typeof value === "object" && !Array.isArray(value);
export const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

export function birthdayDisplayParts(value: string, locale: string): { formatted: string; age: number | null; nextDate: string | null; daysUntil: number | null } {
	const parsed = parseBirthday(value);
	const date = isObj(parsed) ? parsed : null;
	const year = date && typeof date.year === "number" ? date.year : undefined;
	const month = date && typeof date.month === "number" ? date.month : undefined;
	const day = date && typeof date.day === "number" ? date.day : undefined;
	if (month === undefined || day === undefined) return { formatted: value, age: null, nextDate: null, daysUntil: null };
	const base = new Date(Date.UTC(year ?? 2000, month - 1, day));
	let formatted = value;
	try {
		formatted = new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "long", day: "numeric", ...(year ? { year: "numeric" } : {}) }).format(base);
	} catch {
		formatted = value;
	}
	const now = new Date();
	const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	let age: number | null = null;
	if (year !== undefined) {
		age = now.getFullYear() - year;
		const birthdayThisYear = new Date(now.getFullYear(), month - 1, day);
		if (birthdayThisYear.getTime() > today.getTime()) age -= 1;
	}
	let next = new Date(today.getFullYear(), month - 1, day);
	if (next.getTime() < today.getTime()) next = new Date(today.getFullYear() + 1, month - 1, day);
	const daysUntil = Math.round((next.getTime() - today.getTime()) / 86_400_000);
	let nextDate: string | null = null;
	try {
		nextDate = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", year: "numeric" }).format(next);
	} catch {
		nextDate = next.toLocaleDateString();
	}
	return { formatted, age, nextDate, daysUntil };
}

export function formatPartialDateObject(date: unknown, locale: string): string {
	if (!isObj(date)) return "";
	const value = formatBirthdayValue(date);
	if (value) {
		const parsed = parseBirthday(value);
		if (isObj(parsed)) {
			const year = typeof parsed.year === "number" ? parsed.year : 2000;
			const d = new Date(Date.UTC(year, Number(parsed.month ?? 1) - 1, Number(parsed.day ?? 1)));
			try {
				return new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "long", day: "numeric", ...(typeof parsed.year === "number" ? { year: "numeric" } : {}) }).format(d);
			} catch {
				return value;
			}
		}
	}
	if (typeof date.utc === "string") return date.utc;
	if (typeof date.year === "number" && typeof date.month === "number") return `${String(date.month).padStart(2, "0")}/${date.year}`;
	if (typeof date.year === "number") return String(date.year);
	return JSON.stringify(date);
}

export function mapSearchUrl(address: string): string {
	return `https://www.openstreetmap.org/search?query=${encodeURIComponent(address)}`;
}

export function telHref(phone: string): string {
	return `tel:${phone.replace(/[^\d+*#]/g, "")}`;
}

export function chatHref(card: Obj): string | null {
	if (!isObj(card.onlineServices)) return null;
	for (const entry of Object.values(card.onlineServices)) {
		if (!isObj(entry)) continue;
		const uri = textOf(entry.uri).trim();
		if (uri && /^(https?|xmpp|matrix|sip|tg|whatsapp):/i.test(uri)) return uri;
	}
	return null;
}

export function formatExtraScalar(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value)) return value.map(formatExtraScalar).filter(Boolean).join(", ");
	if (isObj(value)) {
		if (Array.isArray(value.components)) return formatExtraScalar(value.components);
		const preferred = ["full", "name", "note", "value", "pronouns", "address", "number", "uri", "user", "service"].map((key) => textOf(value[key]).trim()).filter(Boolean);
		if (preferred.length) return [...new Set(preferred)].join(" — ");
		const parts = Object.entries(value).map(([key, item]) => `${key}: ${formatExtraScalar(item)}`).filter((line) => !line.endsWith(": "));
		return parts.join("; ");
	}
	return "";
}

export type ExtraField = { key: string; labelKey?: string; label: string; value: string };

export type RelationRow = { key: string; id: string | null; name: string };

/** Related people: the resolved card's name (to link) when it exists, else the readable relation/UID value. */
export function relationRows(card: Obj, related?: Record<string, { id: string; name: string }>): RelationRow[] {
	if (!isObj(card.relatedTo)) return [];
	const rows: RelationRow[] = [];
	for (const [uid, entry] of Object.entries(card.relatedTo)) {
		const target = related?.[uid];
		if (target) {
			rows.push({ key: uid, id: target.id, name: target.name });
			continue;
		}
		const relations = isObj(entry) && isObj(entry.relation) ? Object.keys(entry.relation) : [];
		const readable = relations.length
			? relations.join(", ")
			: uid.includes("@") || !/^(?:urn:|[0-9a-f]{8}-[0-9a-f-]{20,})/i.test(uid)
				? uid
				: "";
		if (readable) rows.push({ key: uid, id: null, name: readable });
	}
	return rows;
}

const PROPERTY_LABEL_KEYS: Record<string, string> = {
	uid: "contacts.prop.uid",
	kind: "contacts.prop.kind",
	language: "contacts.prop.language",
	prodId: "contacts.prop.prodId",
	relatedTo: "contacts.prop.relatedTo",
	nicknames: "contacts.prop.nicknames",
	speakToAs: "contacts.prop.speakToAs",
	onlineServices: "contacts.prop.onlineServices",
	preferredLanguages: "contacts.prop.preferredLanguages",
	calendars: "contacts.prop.calendars",
	keywords: "contacts.prop.keywords",
	personalInfo: "contacts.prop.personalInfo",
	media: "contacts.prop.media",
	vCardProps: "contacts.prop.vCardProps",
	anniversaries: "contacts.field.anniversaries",
};

function formatJCardProps(value: unknown): string {
	if (!Array.isArray(value)) return formatExtraScalar(value);
	return value
		.map((item) => {
			if (!Array.isArray(item) || item.length < 4) return formatExtraScalar(item);
			const [name, params, , raw] = item as [unknown, unknown, unknown, unknown];
			const paramsText = isObj(params)
				? Object.entries(params)
						.filter(([key]) => key !== "group")
						.map(([key, rawValue]) => `${key}=${Array.isArray(rawValue) ? rawValue.join(",") : String(rawValue)}`)
						.join(";")
				: "";
			const valueText = Array.isArray(raw) ? raw.map((part) => String(part)).join(":") : String(raw ?? "");
			return `${String(name).toUpperCase()}${paramsText ? `;${paramsText}` : ""}: ${valueText}`;
		})
		.join("\n");
}

function formatProperty(top: string, value: unknown): string {
	if (top === "vCardProps") return formatJCardProps(value);
	if (top === "keywords" || top === "members") {
		if (isObj(value)) return Object.keys(value).join(", ");
		return formatExtraScalar(value);
	}
	if (top === "onlineServices" && isObj(value)) {
		return Object.values(value)
			.filter(isObj)
			.map((entry) => [textOf(entry.service), textOf(entry.user), textOf(entry.uri)].filter(Boolean).join(" · "))
			.filter(Boolean)
			.join("\n") || formatExtraScalar(value);
	}
	if (top === "relatedTo" && isObj(value)) {
		return Object.entries(value)
			.map(([uid, entry]) => {
				const relation = isObj(entry) && isObj(entry.relation) ? Object.keys(entry.relation).join(", ") : "";
				return relation ? `${uid} (${relation})` : uid;
			})
			.join("\n");
	}
	if (isObj(value) && top !== "component") {
		const entries = Object.values(value);
		if (entries.length && entries.every((entry) => !isObj(entry) && !Array.isArray(entry))) return entries.map(formatExtraScalar).join(", ");
		if (entries.length && entries.every((entry) => isObj(entry))) {
			const lines = entries.map((entry) => formatExtraScalar(entry)).filter(Boolean);
			if (lines.length) return lines.join("\n");
		}
	}
	return formatExtraScalar(value);
}

/**
 * Everything on the card the main sections do not show: extra map entries (second organizations, extra notes, contact
 * links, media metadata), nicknames, online services, custom fields, raw vCard properties and card identifiers.
 */
export function extraFields(card: Obj, t: (key: string) => string): ExtraField[] {
	const out: ExtraField[] = [];
	const skipTop = new Set([
		"name", "emails", "phones", "addresses", "organizations", "titles", "anniversaries", "links", "notes",
		"@type", "version", "id", "addressBookIds", "uid", "prodId", "created", "updated", "vCardParams", "vCardName", "kind", "relatedTo",
	]);
	const push = (key: string, labelKey: string | undefined, label: string, value: unknown) => {
		const formatted = formatProperty(key, value);
		if (formatted) out.push({ key, labelKey, label, value: formatted });
	};
	const labelFor = (key: string) => (PROPERTY_LABEL_KEYS[key] ? t(PROPERTY_LABEL_KEYS[key]) : key);

	// Organizations after the one shown in the header.
	if (isObj(card.organizations)) {
		const entries = Object.entries(card.organizations).filter(([, value]) => isObj(value));
		for (const [key, entry] of entries.slice(1)) push(`organizations.${key}`, "contact.organization", `${labelFor("organizations")} ${key}`, entry);
		if (entries.length === 1) {
			const units = (entries[0][1] as Obj).units;
			if (Array.isArray(units) && units.length) push("organizations.units", "contact.organization", `${t("contact.organization")} · units`, units);
		}
	}
	// Extra titles after the first.
	if (isObj(card.titles)) {
		const entries = Object.entries(card.titles).filter(([, value]) => isObj(value));
		for (const [key, entry] of entries.slice(1)) push(`titles.${key}`, "contact.title", `${labelFor("titles")} ${key}`, entry);
	}
	// Anniversaries other than the birthday shown above.
	if (isObj(card.anniversaries)) {
		const birth = firstBirthday(card);
		for (const [key, entry] of Object.entries(card.anniversaries)) {
			if (!isObj(entry)) continue;
			if (birth && key === birth.key) continue;
			push(`anniversaries.${key}`, "contacts.field.anniversaries", `${t("contacts.field.anniversaries")} ${key}`, entry);
		}
	}
	// Notes after the first one.
	if (isObj(card.notes)) {
		const entries = Object.entries(card.notes).filter(([, value]) => isObj(value));
		for (const [key, entry] of entries.slice(1)) push(`notes.${key}`, "contact.note", `${labelFor("notes")} ${key}`, entry);
	}
	// Links that are not web pages (CONTACT-URI) and extra metadata on edited links.
	if (isObj(card.links)) {
		for (const [key, entry] of Object.entries(card.links)) {
			if (!isObj(entry)) continue;
			const website = entry.kind !== "contact" && textOf(entry.vCardName).toLowerCase() !== "contact-uri";
			if (!website) push(`links.${key}`, undefined, "links", entry);
		}
	}
	// Media metadata other than the photo shown in the header (logos and sounds stay readable).
	if (isObj(card.media)) {
		for (const [key, entry] of Object.entries(card.media)) {
			if (!isObj(entry) || entry.kind === "photo") continue;
			const copy = { ...entry } as Obj;
			if (typeof copy.uri === "string" && /^data:/i.test(copy.uri)) delete copy.uri;
			push(`media.${key}`, "contacts.prop.media", `${labelFor("media")} ${key}`, copy);
		}
	}
	for (const [key, value] of Object.entries(card)) {
		if (skipTop.has(key) || key === "media" || key === "vCardProps" || key === "links") continue;
		push(key, PROPERTY_LABEL_KEYS[key], labelFor(key), value);
	}
	if (Array.isArray(card.vCardProps)) {
		const meaningful = card.vCardProps.filter((prop) => {
			if (!Array.isArray(prop)) return false;
			const name = textOf(prop[0]).toUpperCase();
			return !["UID", "PRODID", "REV", "CREATED", "VERSION"].includes(name) && !name.startsWith("X-");
		});
		if (meaningful.length) push("vCardProps", "contacts.prop.vCardProps", labelFor("vCardProps"), meaningful);
	}
	return out;
}

export function personSummary(card: Obj): { name: string; primaryEmail: string; emails: string[]; organization: string; title: string; phones: { kind: string; value: string }[]; addresses: { kind: string; value: string }[]; websites: { uri: string; label: string }[]; birthday: string; note: string } {
	return {
		name: cardDisplayName(card),
		primaryEmail: cardPrimaryEmail(card),
		emails: emailEntries(card).map((entry) => entry.address),
		organization: firstOrganizationName(card),
		title: firstTitleName(card),
		phones: phoneEntries(card).map((entry) => ({ kind: entry.kind, value: entry.number })),
		addresses: addressEntries(card).map((entry) => ({ kind: entry.kind, value: entry.value })),
		websites: linkEntries(card)
			.filter((entry) => entry.website)
			.map((entry) => ({ uri: entry.uri, label: entry.uri })),
		birthday: firstBirthday(card)?.value ?? "",
		note: firstNote(card),
	};
}

export { addressKindOf, phoneKindOf, formatBirthdayValue, linkEntries, phoneEntries, addressEntries, emailEntries, firstOrganizationName, firstTitleName, firstNote, firstBirthday, cardDisplayName, cardEmails, cardPrimaryEmail };
