import { validJCardProp } from "./codec-lines";
import type { JsonObject } from "./types";

/**
 * Validation of a JSContact Card (RFC 9553) with the JMAP additions of RFC 9610.
 * Returns the top-level property names that are not valid; an empty list means valid.
 * Unknown IANA-style and vendor-specific properties are kept, as RFC 9553 section 1.7.4 requires.
 */

export const KNOWN_CARD_PROPERTIES = new Set([
	"@type", "version", "id", "addressBookIds", "uid", "created", "updated", "kind", "language", "members", "prodId", "relatedTo",
	"name", "nicknames", "organizations", "speakToAs", "titles", "emails", "onlineServices", "phones", "preferredLanguages",
	"calendars", "schedulingAddresses", "addresses", "cryptoKeys", "directories", "links", "media", "localizations",
	"anniversaries", "keywords", "notes", "personalInfo", "vCardProps", "vCardParams", "vCardName",
]);

const KIND_VALUES = new Set(["individual", "group", "org", "location", "device", "application"]);
const NAME_KINDS = new Set(["title", "given", "given2", "surname", "surname2", "credential", "generation", "separator"]);
const ADDRESS_KINDS = new Set([
	"room", "apartment", "floor", "building", "number", "name", "block", "subdistrict", "district", "locality", "region",
	"postcode", "country", "direction", "landmark", "postOfficeBox", "separator",
]);
const RELATION_TYPES = new Set([
	"acquaintance", "agent", "child", "co-resident", "co-worker", "colleague", "contact", "crush", "date", "emergency",
	"friend", "kin", "me", "met", "muse", "neighbor", "parent", "sibling", "spouse", "sweetheart",
]);
const PHONE_FEATURES = new Set(["mobile", "voice", "text", "video", "main-number", "textphone", "fax", "pager"]);
const GENDERS = new Set(["animate", "common", "feminine", "inanimate", "masculine", "neuter"]);
const PHONETIC_SYSTEMS = new Set(["ipa", "jyut", "piny"]);
const ANNIVERSARY_KINDS = new Set(["birth", "death", "wedding"]);
const PERSONAL_INFO_KINDS = new Set(["expertise", "hobby", "interest"]);
const PERSONAL_INFO_LEVELS = new Set(["high", "medium", "low"]);
const CALENDAR_KINDS = new Set(["calendar", "freeBusy"]);
const DIRECTORY_KINDS = new Set(["directory", "entry"]);
const MEDIA_KINDS = new Set(["photo", "sound", "logo"]);
const LINK_KINDS = new Set(["contact"]);

const ID_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;
const LANGUAGE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
const UTC_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d*[1-9]))?Z$/;
const URI_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s\u0000-\u001f\u007f]*$/;
const VENDOR_PREFIX = /^[A-Za-z0-9\u00a0-\uffff](?:[A-Za-z0-9\u00a0-\uffff-]*[A-Za-z0-9\u00a0-\uffff])?(?:\.[A-Za-z0-9\u00a0-\uffff](?:[A-Za-z0-9\u00a0-\uffff-]*[A-Za-z0-9\u00a0-\uffff])?)*$/u;
const VENDOR_NAME = /^[^"\u0000-\u001f\u007f/\\~]+$/u;
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Controls that must never appear in a card value; a line feed in text values is escaped by the vCard writer. */
const BAD_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const GROUP_NAME = /^[A-Za-z0-9-]+$/;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isInt = (value: unknown, min = -Infinity, max = Number.MAX_SAFE_INTEGER) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

function isVendorSpecific(name: string): boolean {
	const colon = name.indexOf(":");
	if (colon <= 0) return false;
	const prefix = name.slice(0, colon);
	const local = name.slice(colon + 1);
	if (!VENDOR_PREFIX.test(prefix) || !VENDOR_NAME.test(local) || !local) return false;
	const lower = prefix.toLowerCase();
	return lower !== "ietf.org" && !lower.endsWith(".ietf.org");
}

function validPropertyName(name: string): boolean {
	if (name === "extra" || CONTROL.test(name)) return false;
	if (KNOWN_CARD_PROPERTIES.has(name)) return true;
	// A name differing only in case from a known property is invalid according to RFC 9553 section 1.7.1.
	const lower = name.toLowerCase();
	if ([...KNOWN_CARD_PROPERTIES].some((known) => known.toLowerCase() === lower)) return false;
	if (isVendorSpecific(name)) return true;
	// Unknown IANA-style name: lower camel case ASCII letters/digits/@.
	return /^[a-z][A-Za-z0-9@]*$/.test(name);
}

function validUtcDateTime(value: unknown): boolean {
	if (!isString(value)) return false;
	const match = UTC_DATETIME.exec(value);
	if (!match) return false;
	const [, y, mo, d, h, mi, s] = match.map(Number) as unknown as number[];
	const t = Date.UTC(y, mo - 1, d, h, mi, s);
	const date = new Date(t);
	return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d && date.getUTCHours() === h && date.getUTCMinutes() === mi && date.getUTCSeconds() === s;
}

const validUri = (value: unknown): boolean => isString(value) && value.length <= 65536 && URI_PATTERN.test(value);
const validLang = (value: unknown): boolean => isString(value) && value.length <= 64 && LANGUAGE_TAG.test(value);
const validId = (value: unknown): boolean => isString(value) && ID_PATTERN.test(value);
const validString = (value: unknown): value is string => isString(value) && !CONTROL.test(value);
const validStringOrNull = (value: unknown): boolean => value === null || isString(value);

function validContexts(value: unknown): boolean {
	if (!isObject(value)) return false;
	for (const [key, flag] of Object.entries(value)) {
		if (!key || key.length > 64 || flag !== true) return false;
	}
	return true;
}

function validPref(value: unknown): boolean {
	return value === undefined || isInt(value, 1, 100);
}

function validLabel(value: unknown): boolean {
	return value === undefined || isString(value);
}

/** vCardParams/vCardName may sit on any JSContact object (RFC 9555 section 2.15). */
function validVCardExtra(obj: Record<string, unknown>): boolean {
	if (obj.vCardName !== undefined && (typeof obj.vCardName !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(obj.vCardName))) return false;
	if (obj.vCardParams !== undefined) {
		if (!isObject(obj.vCardParams)) return false;
		for (const [key, value] of Object.entries(obj.vCardParams)) {
			if (!/^[a-z0-9-]{1,64}$/i.test(key)) return false;
			if (key.toLowerCase() === "group") {
				if (typeof value !== "string" || !GROUP_NAME.test(value)) return false;
				continue;
			}
			if (typeof value === "string") {
				if (CONTROL.test(value)) return false;
				continue;
			}
			if (Array.isArray(value) && value.every((item) => typeof item === "string" && !CONTROL.test(item))) continue;
			return false;
		}
	}
	return true;
}

function validNestedName(obj: Record<string, unknown>, typeName: string): boolean {
	if (obj["@type"] !== undefined && obj["@type"] !== typeName) return false;
	return validVCardExtra(obj);
}

function validIdMap(value: unknown, validateEntry: (entry: Record<string, unknown>) => boolean): boolean {
	if (!isObject(value)) return false;
	for (const [key, entry] of Object.entries(value)) {
		if (!validId(key) || !isObject(entry) || !validateEntry(entry)) return false;
	}
	return true;
}

function validComponents(components: unknown, kinds: Set<string>, isOrdered: boolean, defaultSeparator: unknown, typeName: string): boolean {
	if (!Array.isArray(components) || components.length === 0 || components.length > 1000) return false;
	let nonSeparator = 0;
	for (const component of components) {
		if (!isObject(component) || !validNestedName(component, typeName)) return false;
		if (!isString(component.value) || typeof component.kind !== "string") return false;
		if (component.kind !== "separator" && !kinds.has(component.kind) && !isVendorSpecific(component.kind)) return false;
		if (component.kind === "separator") {
			if (!isOrdered) return false;
			if (CONTROL.test(component.value)) return false;
		} else nonSeparator++;
		if (component.phonetic !== undefined && (!isString(component.phonetic) || CONTROL.test(component.phonetic))) return false;
	}
	if (nonSeparator === 0) return false;
	if (defaultSeparator !== undefined && (!isOrdered || !isString(defaultSeparator) || CONTROL.test(defaultSeparator))) return false;
	return true;
}

function validName(value: unknown): boolean {
	if (!isObject(value) || !validNestedName(value, "Name")) return false;
	if (value.full !== undefined && !isString(value.full)) return false;
	const components = value.components;
	const isOrdered = value.isOrdered === true;
	if (value.isOrdered !== undefined && typeof value.isOrdered !== "boolean") return false;
	if (!components && value.full === undefined) return false;
	if (components !== undefined) {
		if (!validComponents(components, NAME_KINDS, isOrdered, value.defaultSeparator, "NameComponent")) return false;
		if (typeof value.defaultSeparator === "string" && !isOrdered) return false;
	}
	if (value.defaultSeparator !== undefined && (typeof value.defaultSeparator !== "string" || !components || !isOrdered)) return false;
	if (value.sortAs !== undefined) {
		if (!isObject(value.sortAs) || !components) return false;
		const present = new Set((components as Record<string, unknown>[]).map((component) => component.kind as string));
		for (const [kind, sort] of Object.entries(value.sortAs)) {
			if (!isString(sort) || CONTROL.test(sort) || !(kind === "surname" || kind === "given" || kind === "given2" || NAME_KINDS.has(kind)) || !present.has(kind)) return false;
		}
	}
	if (value.phoneticScript !== undefined && !validLang(value.phoneticScript)) return false;
	if (value.phoneticSystem !== undefined && !(isString(value.phoneticSystem) && (PHONETIC_SYSTEMS.has(value.phoneticSystem) || isVendorSpecific(value.phoneticSystem)))) return false;
	if (Array.isArray(components)) {
		for (const component of components as Record<string, unknown>[]) {
			if (component.phonetic !== undefined && value.phoneticSystem === undefined && value.phoneticScript === undefined) return false;
		}
	}
	return true;
}

function validAddress(value: unknown): boolean {
	if (!isObject(value) || !validNestedName(value, "Address")) return false;
	if (value.components === undefined && value.coordinates === undefined && value.countryCode === undefined && value.full === undefined && value.timeZone === undefined) return false;
	const isOrdered = value.isOrdered === true;
	if (value.isOrdered !== undefined && typeof value.isOrdered !== "boolean") return false;
	if (value.components !== undefined && !validComponents(value.components, ADDRESS_KINDS, isOrdered, value.defaultSeparator, "AddressComponent")) return false;
	if (value.defaultSeparator !== undefined && (typeof value.defaultSeparator !== "string" || CONTROL.test(value.defaultSeparator) || !value.components || !isOrdered)) return false;
	if (value.full !== undefined && !isString(value.full)) return false;
	if (value.countryCode !== undefined && !(isString(value.countryCode) && /^[A-Z]{2}$/.test(value.countryCode))) return false;
	if (value.coordinates !== undefined && !(isString(value.coordinates) && /^geo:/i.test(value.coordinates) && validUri(value.coordinates))) return false;
	if (value.timeZone !== undefined && !(isString(value.timeZone) && value.timeZone.length <= 100 && !CONTROL.test(value.timeZone))) return false;
	if (value.contexts !== undefined && !validContexts(value.contexts)) return false;
	if (!validPref(value.pref)) return false;
	if (value.phoneticScript !== undefined && !validLang(value.phoneticScript)) return false;
	if (value.phoneticSystem !== undefined && !(isString(value.phoneticSystem) && (PHONETIC_SYSTEMS.has(value.phoneticSystem) || isVendorSpecific(value.phoneticSystem)))) return false;
	return true;
}

function validResource(value: unknown, typeName: string, kinds: Set<string> | null, kindRequired: boolean): boolean {
	if (!isObject(value) || !validNestedName(value, typeName)) return false;
	if (kindRequired && typeof value.kind !== "string") return false;
	if (value.kind !== undefined && typeof value.kind !== "string") return false;
	if (typeof value.kind === "string" && kinds && !kinds.has(value.kind) && !isVendorSpecific(value.kind)) return false;
	if (!validUri(value.uri) && !(typeName === "Media" && value.blobId !== undefined)) return false;
	if (value.uri !== undefined && !validUri(value.uri)) return false;
	if (typeName === "Media" && value.blobId !== undefined && !validId(value.blobId)) return false;
	if (value.mediaType !== undefined && (!isString(value.mediaType) || CONTROL.test(value.mediaType))) return false;
	if (value.contexts !== undefined && !validContexts(value.contexts)) return false;
	if (!validPref(value.pref)) return false;
	if (!validLabel(value.label)) return false;
	return true;
}

function validRelation(value: unknown): boolean {
	if (!isObject(value) || !validNestedName(value, "Relation")) return false;
	if (value.relation !== undefined) {
		if (!isObject(value.relation)) return false;
		for (const [key, flag] of Object.entries(value.relation)) {
			if (flag !== true) return false;
			if (!RELATION_TYPES.has(key) && !isVendorSpecific(key)) return false;
		}
	}
	return true;
}

function validPartialDate(value: Record<string, unknown>): boolean {
	if (value["@type"] !== undefined && value["@type"] !== "PartialDate") return false;
	if (value.year !== undefined && !isInt(value.year, 1, 9999)) return false;
	if (value.month !== undefined && !isInt(value.month, 1, 12)) return false;
	if (value.day !== undefined && !isInt(value.day, 1, 31)) return false;
	if (value.month !== undefined && value.year === undefined && value.day === undefined) return false;
	if (value.day !== undefined && value.month === undefined) return false;
	if (value.year === undefined && value.month === undefined && value.day === undefined) return false;
	if (value.year !== undefined && value.month !== undefined && value.day !== undefined) {
		const date = new Date(Date.UTC(value.year as number, (value.month as number) - 1, value.day as number));
		if (date.getUTCFullYear() !== value.year || date.getUTCMonth() !== (value.month as number) - 1 || date.getUTCDate() !== value.day) return false;
	}
	if (value.calendarScale !== undefined && !(isString(value.calendarScale) && /^[a-z0-9-]+$/.test(value.calendarScale))) return false;
	return validVCardExtra(value);
}

function validTimestamp(value: Record<string, unknown>): boolean {
	return value["@type"] === "Timestamp" && validUtcDateTime(value.utc) && validVCardExtra(value);
}

function validAnniversary(value: unknown): boolean {
	if (!isObject(value) || !validNestedName(value, "Anniversary")) return false;
	if (typeof value.kind !== "string" || !ANNIVERSARY_KINDS.has(value.kind)) return false;
	if (!isObject(value.date)) return false;
	if (value.date["@type"] === "Timestamp") {
		if (!validTimestamp(value.date)) return false;
	} else if (!validPartialDate(value.date)) return false;
	if (value.place !== undefined && !validAddress(value.place)) return false;
	return true;
}

function validUnknownValue(value: unknown): boolean {
	try {
		JSON.stringify(value);
		return true;
	} catch {
		return false;
	}
}

function validPatchObject(value: unknown, root: boolean): boolean {
	if (!isObject(value)) return false;
	for (const [path, patchValue] of Object.entries(value)) {
		const tokens = path.startsWith("/") ? path.slice(1).split("/") : path.split("/");
		if (!path || tokens.some((token) => token === "" || token === "-" || /~(?![01])/.test(token))) return false;
		if (tokens[0] === "localizations" && !root) return false;
		if (root && tokens[0] === "localizations") return false;
		if (!validUnknownValue(patchValue)) return false;
	}
	return true;
}

function badControlValue(value: unknown): boolean {
	if (isString(value)) return BAD_CONTROL.test(value);
	if (Array.isArray(value)) return value.some(badControlValue);
	if (isObject(value)) return Object.entries(value).some(([key, item]) => BAD_CONTROL.test(key) || badControlValue(item));
	return false;
}

export function validateCard(card: unknown): string[] {
	if (!isObject(card)) return ["@type"];
	const bad = new Set<string>();
	for (const [key, value] of Object.entries(card)) {
		if (!validPropertyName(key)) {
			bad.add(key);
			continue;
		}
		if (value === undefined) continue;
		if (badControlValue(value)) {
			bad.add(key);
			continue;
		}
		switch (key) {
			case "@type":
				if (value !== "Card") bad.add(key);
				break;
			case "version":
				if (value !== "1.0") bad.add(key);
				break;
			case "id":
			case "addressBookIds":
				// JMAP server-managed; checked by the JMAP layer.
				if (key === "id" && !validId(value)) bad.add(key);
				if (key === "addressBookIds" && (!isObject(value) || Object.entries(value).some(([id, flag]) => !validId(id) || flag !== true))) bad.add(key);
				break;
			case "uid":
				if (!validString(value) || value.length === 0 || value.length > 191) bad.add(key);
				break;
			case "created":
			case "updated":
				if (!validUtcDateTime(value)) bad.add(key);
				break;
			case "kind":
				if (!isString(value) || (!KIND_VALUES.has(value) && !isVendorSpecific(value))) bad.add(key);
				break;
			case "language":
				if (!validLang(value)) bad.add(key);
				break;
			case "members":
				if (!isObject(value) || Object.entries(value).some(([uid, flag]) => !uid || CONTROL.test(uid) || flag !== true)) bad.add(key);
				break;
			case "prodId":
				if (!isString(value) || value.length === 0) bad.add(key);
				break;
			case "relatedTo":
				if (!isObject(value) || Object.entries(value).some(([uid, relation]) => !uid || CONTROL.test(uid) || !validRelation(relation))) bad.add(key);
				break;
			case "name":
				if (!validName(value)) bad.add(key);
				break;
			case "nicknames":
				if (!validIdMap(value, (entry) => validNestedName(entry, "Nickname") && typeof entry.name === "string" && (entry.contexts === undefined || validContexts(entry.contexts)) && validPref(entry.pref))) bad.add(key);
				break;
			case "organizations":
				if (!validIdMap(value, (entry) => {
					if (!validNestedName(entry, "Organization")) return false;
					if (entry.name !== undefined && !isString(entry.name)) return false;
					if (entry.units !== undefined) {
						if (!Array.isArray(entry.units) || entry.units.length === 0) return false;
						for (const unit of entry.units) {
							if (!isObject(unit) || !validNestedName(unit, "OrgUnit") || typeof unit.name !== "string") return false;
							if (unit.sortAs !== undefined && (!isString(unit.sortAs) || CONTROL.test(unit.sortAs))) return false;
						}
					}
					if (entry.name === undefined && entry.units === undefined) return false;
					if (entry.sortAs !== undefined && (!isString(entry.sortAs) || CONTROL.test(entry.sortAs))) return false;
					if (entry.contexts !== undefined && !validContexts(entry.contexts)) return false;
					return true;
				})) bad.add(key);
				break;
			case "speakToAs":
				if (!isObject(value) || !validNestedName(value, "SpeakToAs")) bad.add(key);
				else {
					if (value.grammaticalGender !== undefined && !(isString(value.grammaticalGender) && GENDERS.has(value.grammaticalGender))) bad.add(key);
					if (value.pronouns !== undefined && !validIdMap(value.pronouns, (entry) => validNestedName(entry, "Pronouns") && typeof entry.pronouns === "string" && (entry.contexts === undefined || validContexts(entry.contexts)) && validPref(entry.pref))) bad.add(key);
					if (value.grammaticalGender === undefined && value.pronouns === undefined) bad.add(key);
				}
				break;
			case "titles":
				if (!validIdMap(value, (entry) => validNestedName(entry, "Title") && typeof entry.name === "string" && (entry.kind === undefined || entry.kind === "title" || entry.kind === "role") && (entry.organizationId === undefined || validId(entry.organizationId)))) bad.add(key);
				break;
			case "emails": {
				const count = isObject(value) ? Object.keys(value).length : 0;
				if (count > 20) bad.add(key);
				if (!validIdMap(value, (entry) => validNestedName(entry, "EmailAddress") && typeof entry.address === "string" && /^[^\s@<>",;]+@[^\s@<>",;]+$/.test(entry.address) && (entry.contexts === undefined || validContexts(entry.contexts)) && validPref(entry.pref) && validLabel(entry.label))) bad.add(key);
				break;
			}
			case "onlineServices":
				if (!validIdMap(value, (entry) => {
					if (!validNestedName(entry, "OnlineService")) return false;
					if (entry.service !== undefined && !isString(entry.service)) return false;
					if (entry.uri !== undefined && !validUri(entry.uri)) return false;
					if (entry.user !== undefined && !isString(entry.user)) return false;
					if (entry.uri === undefined && entry.user === undefined) return false;
					if (entry.contexts !== undefined && !validContexts(entry.contexts)) return false;
					return validPref(entry.pref) && validLabel(entry.label);
				})) bad.add(key);
				break;
			case "phones":
				if (!validIdMap(value, (entry) => {
					if (!validNestedName(entry, "Phone") || typeof entry.number !== "string" || !entry.number || CONTROL.test(entry.number)) return false;
					if (entry.features !== undefined) {
						if (!isObject(entry.features) || Object.entries(entry.features).some(([feature, flag]) => flag !== true || (!PHONE_FEATURES.has(feature) && !isVendorSpecific(feature)))) return false;
					}
					if (entry.contexts !== undefined && !validContexts(entry.contexts)) return false;
					return validPref(entry.pref) && validLabel(entry.label);
				})) bad.add(key);
				break;
			case "preferredLanguages":
				if (!validIdMap(value, (entry) => validNestedName(entry, "LanguagePref") && validLang(entry.language) && (entry.contexts === undefined || validContexts(entry.contexts)) && validPref(entry.pref))) bad.add(key);
				break;
			case "calendars":
				if (!validIdMap(value, (entry) => validResource(entry, "Calendar", CALENDAR_KINDS, true))) bad.add(key);
				break;
			case "schedulingAddresses":
				if (!validIdMap(value, (entry) => validNestedName(entry, "SchedulingAddress") && validUri(entry.uri) && (entry.contexts === undefined || validContexts(entry.contexts)) && validPref(entry.pref) && validLabel(entry.label))) bad.add(key);
				break;
			case "addresses":
				if (!validIdMap(value, (entry) => validAddress(entry))) bad.add(key);
				break;
			case "cryptoKeys":
				if (!validIdMap(value, (entry) => validResource(entry, "CryptoKey", null, false))) bad.add(key);
				break;
			case "directories":
				if (!validIdMap(value, (entry) => validResource(entry, "Directory", DIRECTORY_KINDS, true) && (entry.listAs === undefined || isInt(entry.listAs, 1)))) bad.add(key);
				break;
			case "links":
				if (!validIdMap(value, (entry) => validResource(entry, "Link", LINK_KINDS, false))) bad.add(key);
				break;
			case "media":
				if (!validIdMap(value, (entry) => validResource(entry, "Media", MEDIA_KINDS, true))) bad.add(key);
				break;
			case "localizations":
				if (!isObject(value) || Object.entries(value).some(([lang, patch]) => !validLang(lang) || !validPatchObject(patch, true))) bad.add(key);
				break;
			case "anniversaries":
				if (!validIdMap(value, validAnniversary)) bad.add(key);
				break;
			case "keywords":
				if (!isObject(value) || Object.entries(value).some(([word, flag]) => !word || word.length > 500 || flag !== true)) bad.add(key);
				break;
			case "notes":
				if (!validIdMap(value, (entry) => {
					if (!validNestedName(entry, "Note") || typeof entry.note !== "string") return false;
					if (entry.created !== undefined && !validUtcDateTime(entry.created)) return false;
					if (entry.author !== undefined) {
						if (!isObject(entry.author) || !validNestedName(entry.author, "Author")) return false;
						if (entry.author.name !== undefined && !isString(entry.author.name)) return false;
						if (entry.author.uri !== undefined && !validUri(entry.author.uri)) return false;
						if (entry.author.name === undefined && entry.author.uri === undefined) return false;
					}
					return true;
				})) bad.add(key);
				break;
			case "personalInfo":
				if (!validIdMap(value, (entry) => validNestedName(entry, "PersonalInfo") && typeof entry.kind === "string" && PERSONAL_INFO_KINDS.has(entry.kind) && typeof entry.value === "string" && (entry.level === undefined || (isString(entry.level) && PERSONAL_INFO_LEVELS.has(entry.level))) && (entry.listAs === undefined || isInt(entry.listAs, 1)) && validLabel(entry.label))) bad.add(key);
				break;
			case "vCardProps":
				if (!Array.isArray(value) || value.length > 20_000 || value.some((prop) => !validJCardProp(prop))) bad.add(key);
				break;
			case "vCardParams": {
				if (!isObject(value)) { bad.add(key); break; }
				for (const [param, paramValue] of Object.entries(value)) {
					if (!/^[A-Za-z0-9-]{1,64}$/.test(param)) { bad.add(key); break; }
					if (param.toLowerCase() === "group") {
						if (typeof paramValue !== "string" || !GROUP_NAME.test(paramValue)) { bad.add(key); break; }
						continue;
					}
					if (typeof paramValue === "string") {
						if (CONTROL.test(paramValue)) { bad.add(key); break; }
						continue;
					}
					if (Array.isArray(paramValue) && paramValue.every((item) => typeof item === "string" && !CONTROL.test(item))) continue;
					bad.add(key);
					break;
				}
				break;
			}
			case "vCardName":
				if (typeof value !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(value)) bad.add(key);
				break;
			default:
				// Unknown valid property: any JSON value is allowed (RFC 9553 section 1.8).
				if (!validUnknownValue(value)) bad.add(key);
				break;
		}
	}
	// Cross-property rules of RFC 9553.
	if (isObject(card.members) && card.kind !== "group") bad.add("members");
	if (card.kind === "group" && card.members !== undefined && !isObject(card.members)) bad.add("members");
	if (card.kind !== undefined && card.members !== undefined && card.kind !== "group") bad.add("kind");
	if (isObject(card.name)) {
		const components = Array.isArray(card.name.components) ? (card.name.components as Record<string, unknown>[]) : null;
		if (components && components.some((component) => component.kind === "separator") && card.name.isOrdered !== true) bad.add("name");
		if (card.name.isOrdered !== true && card.name.defaultSeparator !== undefined) bad.add("name");
	}
	if (bad.size > 0) return [...bad];
	return [];
}

/** Whether a value is a valid Id (used for map keys and blob ids). */
export const isValidId = (value: unknown): value is string => isString(value) && ID_PATTERN.test(value);
export const isValidUtcDateTime = (value: unknown): boolean => validUtcDateTime(value);
export const isValidLanguageTag = validLang;
