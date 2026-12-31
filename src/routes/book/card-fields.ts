import type { ContactDetailsData } from "@mailflare/plugin-sdk/host/lib/contacts/details-types";
import { normalizeContactDetails } from "@mailflare/plugin-sdk/host/lib/contacts/details-utils";
import { normalizeEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";

/** The editable part of a ContactCard, sent by the Contacts page and merged into the stored card. */
export type ContactFields = {
	name?: { full?: string; given?: string; family?: string; additional?: string; prefix?: string; suffix?: string };
	emails?: string[];
	phones?: { kind?: string; value: string }[];
	addresses?: { kind?: string; value: string }[];
	organization?: string;
	title?: string;
	/** YYYY-MM-DD, or --MM-DD without a year; empty removes it. */
	birthday?: string;
	websites?: string[];
	note?: string;
	nickname?: string;
};

export type NormalizedContactFields = {
	name: { full: string; given: string; family: string; additional: string; prefix: string; suffix: string };
	emails: string[];
	phones: { kind: string; value: string }[];
	addresses: { kind: string; value: string }[];
	organization: string;
	title: string;
	birthday: string;
	websites: string[];
	note: string;
	nickname: string;
};

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;
function nextKey(map: Obj, prefix: string): string {
	for (let index = 1; index < 100000; index++) {
		const key = `${prefix}${index}`;
		if (!(key in map)) return key;
	}
	return `${prefix}${Date.now()}`;
}

export function emailEntries(card: Obj): { key: string; address: string }[] {
	if (!isObj(card.emails)) return [];
	const out: { key: string; address: string }[] = [];
	for (const [key, entry] of Object.entries(card.emails)) {
		if (!isObj(entry)) continue;
		const address = text(entry.address).trim();
		if (address) out.push({ key, address });
	}
	return out;
}

export function phoneKindOf(entry: Obj): string {
	const features = isObj(entry.features) ? entry.features : {};
	const contexts = isObj(entry.contexts) ? entry.contexts : {};
	if (features.mobile) return "mobile";
	if (features.fax) return "fax";
	if (features.pager) return "pager";
	if (features.text) return "text";
	if (features.video) return "video";
	if (features["main-number"]) return "main";
	if (contexts.work) return "work";
	if (contexts.private) return "home";
	const extra = isObj(entry.vCardParams) ? entry.vCardParams.type : undefined;
	if (typeof extra === "string" && extra.trim()) return extra.trim().toLowerCase();
	if (Array.isArray(extra) && typeof extra[0] === "string" && extra[0].trim()) return extra[0].trim().toLowerCase();
	return "other";
}

export function phoneKindLabelKey(kind: string): string {
	if (kind === "mobile" || kind === "cell") return "contacts.kind.mobile";
	if (kind === "home" || kind === "private") return "contacts.kind.home";
	if (kind === "work" || kind === "business") return "contacts.kind.work";
	if (kind === "fax") return "contacts.kind.fax";
	if (kind === "pager") return "contacts.kind.pager";
	if (kind === "text") return "contacts.kind.text";
	if (kind === "video") return "contacts.kind.video";
	if (kind === "main") return "contacts.kind.main";
	return "contacts.kind.other";
}

function phoneKindShape(kind: string | undefined): { contexts?: Obj; features?: Obj } {
	switch ((kind ?? "").trim().toLowerCase()) {
		case "mobile":
		case "cell":
			return { features: { mobile: true } };
		case "home":
		case "private":
			return { contexts: { private: true } };
		case "work":
		case "business":
			return { contexts: { work: true } };
		case "fax":
			return { features: { fax: true } };
		case "pager":
			return { features: { pager: true } };
		case "text":
			return { features: { text: true } };
		case "video":
			return { features: { video: true } };
		case "main":
			return { features: { "main-number": true } };
		default:
			return {};
	}
}

export function phoneEntries(card: Obj): { key: string; number: string; kind: string }[] {
	if (!isObj(card.phones)) return [];
	const out: { key: string; number: string; kind: string }[] = [];
	for (const [key, entry] of Object.entries(card.phones)) {
		if (!isObj(entry)) continue;
		const number = text(entry.number).trim();
		if (number) out.push({ key, number, kind: phoneKindOf(entry) });
	}
	return out;
}

export function addressDisplay(entry: Obj): string {
	const full = text(entry.full).trim();
	if (full) return full;
	if (Array.isArray(entry.components)) {
		const parts = entry.components
			.filter((item): item is Obj => isObj(item) && item.kind !== "separator")
			.map((item) => text(item.value).trim())
			.filter(Boolean);
		if (parts.length) return parts.join(", ");
	}
	return "";
}

export function addressKindOf(entry: Obj): string {
	const contexts = isObj(entry.contexts) ? entry.contexts : {};
	if (contexts.work) return "work";
	if (contexts.private) return "home";
	return "other";
}

export function addressEntries(card: Obj): { key: string; value: string; kind: string }[] {
	if (!isObj(card.addresses)) return [];
	const out: { key: string; value: string; kind: string }[] = [];
	for (const [key, entry] of Object.entries(card.addresses)) {
		if (!isObj(entry)) continue;
		const value = addressDisplay(entry);
		if (value) out.push({ key, value, kind: addressKindOf(entry) });
	}
	return out;
}

export function linkEntries(card: Obj): { key: string; uri: string; website: boolean }[] {
	if (!isObj(card.links)) return [];
	const out: { key: string; uri: string; website: boolean }[] = [];
	for (const [key, entry] of Object.entries(card.links)) {
		if (!isObj(entry)) continue;
		const uri = text(entry.uri).trim();
		if (!uri) continue;
		const website = entry.kind !== "contact" && text(entry.vCardName).toLowerCase() !== "contact-uri";
		out.push({ key, uri, website });
	}
	return out;
}

function firstMapObject(value: unknown): Obj | null {
	if (!isObj(value)) return null;
	for (const entry of Object.values(value)) if (isObj(entry)) return entry;
	return null;
}

export function firstOrganizationName(card: Obj): string {
	return text(firstMapObject(card.organizations)?.name).trim();
}

export function firstTitleName(card: Obj): string {
	if (!isObj(card.titles)) return "";
	const entries = Object.values(card.titles).filter(isObj);
	const entry = entries.find((item) => text(item.kind).trim().toLowerCase() !== "role");
	return text(entry?.name).trim();
}

export function firstNote(card: Obj): string {
	return text(firstMapObject(card.notes)?.note);
}

export function firstNickname(card: Obj): string {
	return text(firstMapObject(card.nicknames)?.name).trim();
}

/** A partial date `{ year?, month, day }` from the form's YYYY-MM-DD / --MM-DD value; null when it is not one. */
export function parseBirthday(value: string): Obj | null {
	const trimmed = value.trim();
	if (!trimmed) return null;
	const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
	const noYear = /^--(\d{2})-(\d{2})$/.exec(trimmed);
	const year = full ? Number(full[1]) : undefined;
	const month = Number((full ?? noYear)?.[full ? 2 : 1] ?? 0);
	const day = Number((full ?? noYear)?.[full ? 3 : 2] ?? 0);
	if (!full && !noYear) return null;
	if (month < 1 || month > 12 || day < 1 || day > 31) return null;
	const maxDay = new Date(Date.UTC(year ?? 2000, month, 0)).getUTCDate();
	if (day > maxDay) return null;
	if (year !== undefined && (year < 1 || year > 9999)) return null;
	return year === undefined ? { month, day } : { year, month, day };
}

export function formatBirthdayValue(date: unknown): string {
	if (!isObj(date)) return "";
	const year = typeof date.year === "number" ? date.year : undefined;
	const month = typeof date.month === "number" ? date.month : undefined;
	const day = typeof date.day === "number" ? date.day : undefined;
	if (month === undefined || day === undefined) return "";
	const mm = String(month).padStart(2, "0");
	const dd = String(day).padStart(2, "0");
	return year === undefined ? `--${mm}-${dd}` : `${String(year).padStart(4, "0")}-${mm}-${dd}`;
}

export function firstBirthday(card: Obj): { key: string; value: string } | null {
	if (!isObj(card.anniversaries)) return null;
	for (const [key, entry] of Object.entries(card.anniversaries)) {
		if (!isObj(entry) || entry.kind !== "birth") continue;
		const value = formatBirthdayValue(entry.date);
		if (value) return { key, value };
	}
	return null;
}

/** The editable form view of a decoded JSContact card. */
export function fieldsFromCard(card: Obj): NormalizedContactFields {
	const nameObj = isObj(card.name) ? card.name : {};
	const components = Array.isArray(nameObj.components) ? nameObj.components.filter(isObj) : [];
	const componentText = (...kinds: string[]) => components.filter((item) => kinds.includes(text(item.kind))).map((item) => text(item.value)).filter(Boolean).join(" ");
	const name = {
		full: text(nameObj.full).trim() || [componentText("title"), componentText("given"), componentText("given2"), componentText("surname"), componentText("credential")].filter(Boolean).join(" "),
		given: componentText("given"),
		family: componentText("surname"),
		additional: componentText("given2"),
		prefix: componentText("title"),
		suffix: componentText("credential"),
	};
	return {
		name,
		emails: emailEntries(card).map((entry) => entry.address),
		phones: phoneEntries(card).map((entry) => ({ kind: entry.kind, value: entry.number })),
		addresses: addressEntries(card).map((entry) => ({ kind: entry.kind, value: entry.value })),
		organization: firstOrganizationName(card),
		title: firstTitleName(card),
		birthday: firstBirthday(card)?.value ?? "",
		websites: linkEntries(card).filter((entry) => entry.website).map((entry) => entry.uri),
		note: firstNote(card),
		nickname: firstNickname(card),
	};
}

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

export function diffFields(original: ContactFields, next: ContactFields): ContactFields {
	const out: ContactFields = {};
	for (const key of Object.keys(next) as (keyof ContactFields)[]) {
		if (next[key] !== undefined && !sameJson(next[key], original[key])) (out as Record<string, unknown>)[key] = next[key];
	}
	return out;
}

function normalizeNameField(input: NonNullable<ContactFields["name"]>, original: NormalizedContactFields["name"]): NormalizedContactFields["name"] {
	const pick = (value: string | undefined, fallback: string) => (value !== undefined ? value.trim() : fallback);
	return {
		full: pick(input.full, original.full),
		given: pick(input.given, original.given),
		family: pick(input.family, original.family),
		additional: pick(input.additional, original.additional),
		prefix: pick(input.prefix, original.prefix),
		suffix: pick(input.suffix, original.suffix),
	};
}

function normalizeEmailField(values: string[]): string[] {
	return values.map((value) => value.trim()).filter(Boolean);
}

function normalizePhoneField(values: NonNullable<ContactFields["phones"]>): { kind: string; value: string }[] {
	return values
		.map((item) => ({ kind: (item.kind ?? "other").trim().toLowerCase() || "other", value: item.value.trim() }))
		.filter((item) => item.value);
}

function normalizeAddressField(values: NonNullable<ContactFields["addresses"]>): { kind: string; value: string }[] {
	return values
		.map((item) => ({ kind: (item.kind ?? "other").trim().toLowerCase() || "other", value: item.value.trim() }))
		.filter((item) => item.value);
}

function normalizeWebsiteField(values: string[]): string[] {
	return values.map((value) => value.trim()).filter(Boolean);
}

function normalizeWebsiteUri(value: string): string {
	const trimmed = value.trim();
	return /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function orderedObjects(value: unknown): { key: string; entry: Obj }[] {
	if (!isObj(value)) return [];
	const out: { key: string; entry: Obj }[] = [];
	for (const [key, entry] of Object.entries(value)) if (isObj(entry)) out.push({ key, entry });
	return out;
}

/** One-to-one matching: exact matches first (so equal values with different kinds never collapse), then in order. */
function matchEntries<T>(existing: { key: string; entry: Obj }[], wanted: T[], exact: (entry: Obj, item: T) => boolean): (number | null)[] {
	const result: (number | null)[] = wanted.map(() => null);
	const used = new Set<number>();
	for (let index = 0; index < wanted.length; index++) {
		const found = existing.findIndex((candidate, candidateIndex) => !used.has(candidateIndex) && exact(candidate.entry, wanted[index]));
		if (found >= 0) {
			result[index] = found;
			used.add(found);
		}
	}
	const remaining = existing.map((_, index) => index).filter((index) => !used.has(index));
	let cursor = 0;
	for (let index = 0; index < wanted.length; index++) {
		if (result[index] === null && cursor < remaining.length) {
			result[index] = remaining[cursor++];
			used.add(result[index]!);
		}
	}
	return result;
}

function nextFreeKey(reserved: Set<string>, map: Obj, prefix: string): string {
	for (let index = 1; index < 100000; index++) {
		const key = `${prefix}${index}`;
		if (!reserved.has(key) && !(key in map)) return key;
	}
	return `${prefix}${Date.now()}`;
}

function nameFromFields(name: NormalizedContactFields["name"], current: unknown): Obj | undefined {
	const existing = isObj(current) ? clone(current) : {};
	const existingComponents = Array.isArray(existing.components) ? existing.components.filter(isObj) : [];
	const wanted: Record<string, string> = {
		title: name.prefix,
		given: name.given,
		given2: name.additional,
		surname: name.family,
		credential: name.suffix,
	};
	const nextComponents: Obj[] = [];
	const emitted = new Set<string>();
	for (const component of existingComponents) {
		const kind = text(component.kind);
		if (!Object.hasOwn(wanted, kind)) {
			nextComponents.push(clone(component));
			continue;
		}
		if (emitted.has(kind)) continue;
		emitted.add(kind);
		const group = existingComponents.filter((item) => text(item.kind) === kind);
		const joined = group.map((item) => text(item.value).trim()).filter(Boolean).join(" ");
		const value = wanted[kind];
		if (!value) continue;
		if (joined === value) nextComponents.push(...group.map((item) => clone(item)));
		else nextComponents.push({ ...clone(group[0]), value });
	}
	for (const kind of ["title", "given", "given2", "surname", "credential"]) {
		if (emitted.has(kind)) continue;
		if (wanted[kind]) nextComponents.push({ kind, value: wanted[kind] });
	}
	const derived = nextComponents.filter((component) => Object.hasOwn(wanted, text(component.kind))).map((component) => text(component.value).trim()).filter(Boolean).join(" ");
	const full = name.full.trim() || derived;
	const next: Obj = { ...existing };
	if (full) next.full = full;
	else delete next.full;
	if (nextComponents.length) next.components = nextComponents;
	else {
		delete next.components;
		delete next.isOrdered;
		delete next.defaultSeparator;
	}
	if (!next.full && !next.components) return undefined;
	return next;
}

function mergeEmails(current: unknown, wantedRaw: string[]): Obj | undefined {
	const existingMap = isObj(current) ? current : {};
	const existing = orderedObjects(current);
	const wanted = normalizeEmailField(wantedRaw);
	if (!wanted.length) return undefined;
	const matches = matchEntries(existing, wanted, (entry, item) => text(entry.address).trim() === item);
	const next: Obj = {};
	const reserved = new Set(Object.keys(existingMap));
	for (let index = 0; index < wanted.length; index++) {
		const value = wanted[index];
		const match = matches[index];
		if (match !== null) {
			const { key, entry } = existing[match];
			const updated: Obj = { ...clone(entry), address: value };
			next[key] = updated;
		} else {
			const key = nextFreeKey(reserved, next, "email");
			reserved.add(key);
			next[key] = { address: value };
		}
	}
	return Object.keys(next).length ? next : undefined;
}

function applyPhoneKind(entry: Obj, kind: string): void {
	const oldKind = phoneKindOf(entry);
	if (oldKind === kind) return;
	const oldShape = phoneKindShape(oldKind);
	const newShape = phoneKindShape(kind);
	const contexts = isObj(entry.contexts) ? { ...entry.contexts } : {};
	const features = isObj(entry.features) ? { ...entry.features } : {};
	for (const key of Object.keys(oldShape.contexts ?? {})) delete contexts[key];
	for (const key of Object.keys(oldShape.features ?? {})) delete features[key];
	Object.assign(contexts, newShape.contexts ?? {});
	Object.assign(features, newShape.features ?? {});
	if (Object.keys(contexts).length) entry.contexts = contexts;
	else delete entry.contexts;
	if (Object.keys(features).length) entry.features = features;
	else delete entry.features;
}

function mergePhones(current: unknown, wantedRaw: NonNullable<ContactFields["phones"]>): Obj | undefined {
	const existingMap = isObj(current) ? current : {};
	const existing = orderedObjects(current);
	const wanted = normalizePhoneField(wantedRaw);
	if (!wanted.length) return undefined;
	const matches = matchEntries(existing, wanted, (entry, item) => text(entry.number).trim().toLowerCase() === item.value.toLowerCase() && phoneKindOf(entry) === item.kind);
	const next: Obj = {};
	const reserved = new Set(Object.keys(existingMap));
	for (let index = 0; index < wanted.length; index++) {
		const item = wanted[index];
		const match = matches[index];
		if (match !== null) {
			const { key, entry } = existing[match];
			const updated: Obj = { ...clone(entry) };
			if (text(updated.number).trim() !== item.value) updated.number = item.value;
			applyPhoneKind(updated, item.kind);
			next[key] = updated;
		} else {
			const key = nextFreeKey(reserved, next, "phone");
			reserved.add(key);
			next[key] = { number: item.value, ...phoneKindShape(item.kind) };
		}
	}
	return Object.keys(next).length ? next : undefined;
}

function applyAddressKind(entry: Obj, kind: string): void {
	if (addressKindOf(entry) === kind) return;
	const contexts = isObj(entry.contexts) ? { ...entry.contexts } : {};
	delete contexts.private;
	delete contexts.work;
	if (kind === "home") contexts.private = true;
	else if (kind === "work") contexts.work = true;
	if (Object.keys(contexts).length) entry.contexts = contexts;
	else delete entry.contexts;
}

function mergeAddresses(current: unknown, wantedRaw: NonNullable<ContactFields["addresses"]>): Obj | undefined {
	const existingMap = isObj(current) ? current : {};
	const existing = orderedObjects(current);
	const wanted = normalizeAddressField(wantedRaw);
	if (!wanted.length) return undefined;
	const matches = matchEntries(existing, wanted, (entry, item) => addressDisplay(entry).trim().toLowerCase() === item.value.toLowerCase() && addressKindOf(entry) === item.kind);
	const next: Obj = {};
	const reserved = new Set(Object.keys(existingMap));
	for (let index = 0; index < wanted.length; index++) {
		const item = wanted[index];
		const match = matches[index];
		if (match !== null) {
			const { key, entry } = existing[match];
			const updated: Obj = { ...clone(entry) };
			if (addressDisplay(entry).trim() !== item.value) {
				updated.full = item.value;
				delete updated.components;
				delete updated.isOrdered;
				delete updated.defaultSeparator;
			}
			applyAddressKind(updated, item.kind);
			next[key] = updated;
		} else {
			const key = nextFreeKey(reserved, next, "address");
			reserved.add(key);
			next[key] = { full: item.value, ...addressKindShape(item.kind) };
		}
	}
	return Object.keys(next).length ? next : undefined;
}

function addressKindShape(kind: string | undefined): Obj {
	switch ((kind ?? "").trim().toLowerCase()) {
		case "home":
		case "private":
			return { contexts: { private: true } };
		case "work":
		case "business":
			return { contexts: { work: true } };
		default:
			return {};
	}
}

function setSingleValue(current: unknown, prefix: string, keyName: "name" | "note", value: string, preserveUnits = false): Obj | undefined {
	const existing = isObj(current) ? clone(current) : {};
	const keys = Object.keys(existing).filter((key) => isObj(existing[key]));
	if (!keys.length) {
		if (!value) return undefined;
		return { [`${prefix}1`]: { [keyName]: value } };
	}
	const firstKey = keys[0];
	const first = existing[firstKey] as Obj;
	if (value) {
		existing[firstKey] = { ...first, [keyName]: value };
		return existing;
	}
	if (preserveUnits && keyName === "name" && ((Array.isArray(first.units) && first.units.length > 0) || typeof first.sortAs === "string")) {
		const copy = { ...first };
		delete copy[keyName];
		existing[firstKey] = copy;
		return existing;
	}
	delete existing[firstKey];
	return Object.keys(existing).length ? existing : undefined;
}

function setTitleValue(current: unknown, value: string): Obj | undefined {
	const existing = isObj(current) ? clone(current) : {};
	const keys = Object.keys(existing).filter((key) => isObj(existing[key]));
	const wanted = value.trim();
	const titleKey = keys.find((key) => text((existing[key] as Obj).kind).trim().toLowerCase() !== "role");
	if (!titleKey) {
		if (!wanted) return keys.length ? existing : undefined;
		existing[nextKey(existing, "title")] = { name: wanted };
		return existing;
	}
	if (wanted) {
		existing[titleKey] = { ...(existing[titleKey] as Obj), name: wanted };
		return existing;
	}
	delete existing[titleKey];
	return Object.keys(existing).length ? existing : undefined;
}

function mergeWebsites(current: unknown, wantedRaw: string[]): Obj | undefined {
	const existingMap = isObj(current) ? current : {};
	const existingObjects = orderedObjects(current);
	const rest: Obj = {};
	const websites: { key: string; entry: Obj }[] = [];
	for (const { key, entry } of existingObjects) {
		const website = entry.kind !== "contact" && text(entry.vCardName).toLowerCase() !== "contact-uri";
		if (website) websites.push({ key, entry });
		else rest[key] = clone(entry);
	}
	const wanted = normalizeWebsiteField(wantedRaw);
	const matches = matchEntries(websites, wanted, (entry, item) => text(entry.uri).trim() === item || normalizeWebsiteUri(text(entry.uri)) === normalizeWebsiteUri(item));
	const next: Obj = { ...rest };
	const reserved = new Set(Object.keys(existingMap));
	for (let index = 0; index < wanted.length; index++) {
		const raw = wanted[index];
		const match = matches[index];
		if (match !== null) {
			const { key, entry } = websites[match];
			const updated: Obj = { ...clone(entry) };
			if (text(entry.uri).trim() !== raw) updated.uri = normalizeWebsiteUri(raw);
			next[key] = updated;
		} else {
			const key = nextFreeKey(reserved, next, "link");
			reserved.add(key);
			next[key] = { uri: normalizeWebsiteUri(raw) };
		}
	}
	return Object.keys(next).length ? next : undefined;
}

/**
 * Merges the editable form fields into a decoded JSContact card. Only fields that differ from the form view of the
 * current card are touched; every other property, entry, label, preference, parameter and unknown line stays as it is.
 */
export function applyFieldsToCard(current: Obj, fields: ContactFields): Obj {
	const original = fieldsFromCard(current);
	const next = clone(current);

	if (fields.name !== undefined) {
		const wanted = normalizeNameField(fields.name, original.name);
		if (!sameJson(wanted, original.name)) {
			const value = nameFromFields(wanted, next.name);
			if (value) next.name = value;
			else delete next.name;
		}
	}
	if (fields.nickname !== undefined) {
		const wanted = fields.nickname.trim();
		if (wanted !== original.nickname) {
			const value = setSingleValue(next.nicknames, "nickname", "name", wanted);
			if (value) next.nicknames = value;
			else delete next.nicknames;
		}
	}
	if (fields.emails !== undefined) {
		const wanted = normalizeEmailField(fields.emails);
		if (!sameJson(wanted, original.emails)) {
			const value = mergeEmails(next.emails, wanted);
			if (value) next.emails = value;
			else delete next.emails;
		}
	}
	if (fields.phones !== undefined) {
		const wanted = normalizePhoneField(fields.phones);
		if (!sameJson(wanted, original.phones)) {
			const value = mergePhones(next.phones, wanted);
			if (value) next.phones = value;
			else delete next.phones;
		}
	}
	if (fields.addresses !== undefined) {
		const wanted = normalizeAddressField(fields.addresses);
		if (!sameJson(wanted, original.addresses)) {
			const value = mergeAddresses(next.addresses, wanted);
			if (value) next.addresses = value;
			else delete next.addresses;
		}
	}
	if (fields.organization !== undefined) {
		const wanted = fields.organization.trim();
		if (wanted !== original.organization) {
			const value = setSingleValue(next.organizations, "organization", "name", wanted, true);
			if (value) next.organizations = value;
			else delete next.organizations;
		}
	}
	if (fields.title !== undefined) {
		const wanted = fields.title.trim();
		if (wanted !== original.title) {
			const value = setTitleValue(next.titles, wanted);
			if (value) next.titles = value;
			else delete next.titles;
		}
	}
	if (fields.websites !== undefined) {
		const wanted = normalizeWebsiteField(fields.websites);
		if (!sameJson(wanted, original.websites)) {
			const value = mergeWebsites(next.links, wanted);
			if (value) next.links = value;
			else delete next.links;
		}
	}
	if (fields.birthday !== undefined) {
		const wanted = fields.birthday.trim();
		if (wanted !== original.birthday) {
			const existing = isObj(next.anniversaries) ? clone(next.anniversaries) : {};
			const birthKey = Object.keys(existing).find((key) => isObj(existing[key]) && text((existing[key] as Obj).kind) === "birth");
			const parsed = parseBirthday(wanted);
			if (parsed) {
				if (birthKey) existing[birthKey] = { ...(existing[birthKey] as Obj), kind: "birth", date: parsed };
				else existing[nextKey(existing, "anniversary")] = { kind: "birth", date: parsed };
			} else if (birthKey) delete existing[birthKey];
			if (Object.keys(existing).length) next.anniversaries = existing;
			else delete next.anniversaries;
		}
	}
	if (fields.note !== undefined) {
		if (fields.note !== original.note) {
			const value = setSingleValue(next.notes, "note", "note", fields.note);
			if (value) next.notes = value;
			else delete next.notes;
		}
	}
	return next;
}

function phoneKindFromType(type: string): string {
	const lower = type.trim().toLowerCase();
	if (lower.includes("cell") || lower.includes("mobile")) return "mobile";
	if (lower.includes("fax")) return "fax";
	if (lower.includes("pager")) return "pager";
	if (lower.includes("home") || lower.includes("private")) return "home";
	if (lower.includes("work") || lower.includes("business")) return "work";
	if (lower.includes("text")) return "text";
	if (lower.includes("video")) return "video";
	if (lower.includes("main")) return "main";
	return lower || "other";
}

function birthdayDetailsValue(birthday: string | undefined): string {
	if (!birthday) return "";
	const trimmed = birthday.trim();
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
	const noYear = /^--(\d{2})-(\d{2})$/.exec(trimmed);
	if (match) return `${match[1]}-${match[2]}-${match[3]}`;
	if (noYear) return `--${noYear[1]}-${noYear[2]}`;
	return "";
}

/** A JSContact card built from a collected contact row and its imported details, ready to be edited or stored as a card. */
export function synthesizeCardFromContact(contact: { email: string; displayName: string | null }, detailsInput: ContactDetailsData | null | undefined): Obj {
	const details = normalizeContactDetails(detailsInput ?? {});
	const primary = normalizeEmailAddress(contact.email) || contact.email.trim();
	const name = contact.displayName?.trim() || primary;
	const card: Obj = { name: { full: name } };
	const emails: string[] = [];
	const addEmail = (value: string) => {
		const address = value.trim();
		if (address && !emails.some((item) => item.toLowerCase() === address.toLowerCase())) emails.push(address);
	};
	addEmail(primary);
	for (const extra of details.emails ?? []) addEmail(extra);
	const emailMap: Obj = {};
	emails.forEach((address, index) => { emailMap[`email${index + 1}`] = { address }; });
	if (emails.length) card.emails = emailMap;

	const phones: Obj = {};
	(details.phones ?? []).forEach((phone, index) => {
		const kind = phoneKindFromType(phone.type);
		const shaped = phoneKindShape(kind);
		phones[`phone${index + 1}`] = { number: phone.value, ...shaped };
	});
	if (Object.keys(phones).length) card.phones = phones;

	const addresses: Obj = {};
	(details.addresses ?? []).forEach((address, index) => {
		const kind = address.type.trim().toLowerCase();
		const contexts = kind.includes("work") ? { work: true } : kind.includes("home") ? { private: true } : {};
		addresses[`address${index + 1}`] = { full: address.formatted, ...(Object.keys(contexts).length ? { contexts } : {}) };
	});
	if (Object.keys(addresses).length) card.addresses = addresses;

	if (details.organization) card.organizations = { organization1: { name: details.organization } };
	if (details.title) card.titles = { title1: { name: details.title } };
	const birthday = birthdayDetailsValue(details.birthday);
	if (birthday) {
		const parsed = parseBirthday(birthday);
		if (parsed) card.anniversaries = { anniversary1: { kind: "birth", date: parsed } };
	}
	if (details.note) card.notes = { note1: { note: details.note } };
	return card;
}

/** The primary address of a card: the first EMAIL entry. */
export function cardPrimaryEmail(card: Obj): string {
	return emailEntries(card)[0]?.address ?? "";
}

export function cardEmails(card: Obj): string[] {
	return emailEntries(card).map((entry) => entry.address);
}

export function cardDisplayName(card: Obj, fallback = ""): string {
	const name = isObj(card.name) ? card.name : {};
	const full = text(name.full).trim();
	if (full) return full;
	if (Array.isArray(name.components)) {
		const parts = name.components.filter(isObj).filter((item) => item.kind !== "separator").map((item) => text(item.value).trim()).filter(Boolean);
		if (parts.length) return parts.join(" ");
	}
	return cardPrimaryEmail(card) || fallback;
}

/**
 * The card as sent to the browser: photo data URIs move to a top-level `photoUri` (so the list/detail never ships
 * base64 twice) and other data URIs are replaced by their media type so no hidden payload is rendered.
 */
export function scrubCardForClient(card: Obj): { card: Obj; photoUri: string | null } {
	const copy = clone(card);
	let photoUri: string | null = null;
	if (isObj(copy.media)) {
		const media: Obj = {};
		for (const [key, value] of Object.entries(copy.media)) {
			if (!isObj(value)) continue;
			const entry = { ...value };
			const uri = text(entry.uri);
			if (/^data:/i.test(uri)) {
				if (entry.kind === "photo") {
					if (!photoUri) photoUri = uri;
					delete entry.uri;
					entry.hasData = true;
				} else {
					delete entry.uri;
					entry.hasData = true;
				}
			}
			media[key] = entry;
		}
		if (Object.keys(media).length) copy.media = media;
		else delete copy.media;
	}
	return { card: copy, photoUri };
}
