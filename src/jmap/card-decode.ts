import { deepEqual, escapePointerToken, extraParams, firstParam, lineText, lineToJCard, paramValues, parseJspropLine, parseVCardLine, rawDecodedValue, splitEscaped, splitPointer, structuredListValues, unescapeText } from "./codec-lines";
import {
	ADDRESS_FIELD_KINDS, APPLIED_TYPES, consumeTypes, isDataUri, isObject, isString, isUriValue, mediaTypeOfDataUri, mimeFromImageType, NAME_FIELD_KINDS,
	parsePartialDate, parseUtcTimestamp, RELATION_TYPES, splitSortAs, TYPE_CONTEXTS, validIdPattern,
} from "./codec-utils";
import { KNOWN_CARD_PROPERTIES } from "./validate-card";
import type { CardEntry, DecodedCard, EntrySource, JsContactCard, VCardLine } from "./types";

/**
 * Reads stored vCard text into a JSContact Card (RFC 9553 / 9555), keeping every line's raw bytes so the writer can
 * leave untouched lines exactly as they are. Native vCard properties convert first; JSPROP/X-JSPROP values are
 * applied afterwards (RFC 9555 section 3.2.1). Unmapped lines become `vCardProps`.
 */

type Bucket = { line: VCardLine; index: number };

const LABEL_TOP = new Set(["emails", "onlineServices", "phones", "calendars", "schedulingAddresses", "cryptoKeys", "directories", "links", "media", "personalInfo"]);
const SERVER_ONLY = new Set(["@type", "version", "id", "addressBookIds", "created", "updated", "uid"]);
const MAP_TOP = new Set([
	"relatedTo", "nicknames", "organizations", "titles", "emails", "onlineServices", "phones", "preferredLanguages", "calendars",
	"schedulingAddresses", "addresses", "cryptoKeys", "directories", "links", "media", "anniversaries", "notes", "personalInfo",
]);
/** Whether native lines still carry the same data as a JSPROP value; otherwise the JSPROP is stale and native wins. */
function nativeMatchesJsp(nativeValue: unknown, jspValue: unknown, map: boolean): boolean {
	if (map) {
		if (!isObject(nativeValue) || !isObject(jspValue)) return false;
		const nativeKeys = Object.keys(nativeValue);
		if (nativeKeys.length !== Object.keys(jspValue).length) return false;
		return nativeKeys.every((key) => Object.hasOwn(jspValue, key) && nestedMatchesNative(nativeValue[key], jspValue[key]));
	}
	return nestedMatchesNative(nativeValue, jspValue);
}

function nestedMatchesNative(nativeValue: unknown, jspValue: unknown): boolean {
	if (Array.isArray(nativeValue) || Array.isArray(jspValue)) {
		return Array.isArray(nativeValue) && Array.isArray(jspValue) && nativeValue.length === jspValue.length && nativeValue.every((item, index) => nestedMatchesNative(item, jspValue[index]));
	}
	if (isObject(nativeValue) && isObject(jspValue)) {
		for (const [key, value] of Object.entries(nativeValue)) {
			if (!Object.hasOwn(jspValue, key) || !nestedMatchesNative(value, jspValue[key])) return false;
		}
		return true;
	}
	return deepEqual(nativeValue, jspValue);
}

/** Whether a JSPROP value is data that normally has native lines; with none left, the JSPROP is stale after a phone removed them. */
function jspNativeExpected(top: string, value: unknown): boolean {
	if (!isObject(value)) return false;
	const entries = Object.values(value);
	if (top === "emails") return entries.some((entry) => isObject(entry) && typeof entry.address === "string" && entry.address.length > 0);
	if (top === "phones") return entries.some((entry) => isObject(entry) && typeof entry.number === "string" && entry.number.length > 0);
	if (top === "addresses") {
		return entries.some((entry) => {
			if (!isObject(entry)) return false;
			if (Array.isArray(entry.components)) {
				return entry.components.every((component) => isObject(component) && typeof component.kind === "string" && (ADDRESS_FIELD_KINDS.includes(component.kind as (typeof ADDRESS_FIELD_KINDS)[number]) || component.kind === "separator"));
			}
			return typeof entry.full === "string" || typeof entry.coordinates === "string" || typeof entry.countryCode === "string" || typeof entry.timeZone === "string";
		});
	}
	if (top === "notes") return entries.some((entry) => isObject(entry) && typeof entry.note === "string");
	if (top === "nicknames") return entries.some((entry) => isObject(entry) && typeof entry.name === "string");
	if (top === "titles") return entries.some((entry) => isObject(entry) && typeof entry.name === "string");
	if (top === "organizations") return entries.some((entry) => isObject(entry) && ((typeof entry.name === "string" && entry.name.trim() !== "") || (Array.isArray(entry.units) && entry.units.length > 0)));
	if (top === "preferredLanguages") return entries.some((entry) => isObject(entry) && typeof entry.language === "string" && entry.language.length > 0);
	if (["calendars", "schedulingAddresses", "cryptoKeys", "directories"].includes(top)) return entries.some((entry) => isObject(entry) && typeof entry.uri === "string" && entry.uri.length > 0);
	if (top === "media") return entries.some((entry) => isObject(entry) && typeof entry.uri === "string" && entry.uri.length > 0 && (entry.kind === "photo" || entry.kind === "logo" || entry.kind === "sound"));
	if (top === "relatedTo") return entries.length > 0;
	return false;
}

function labelLineText(line: VCardLine): string {
	return lineText(line).trim();
}

/** Parses JSCOMPS against the raw structured fields. Returns ordered components or null when the parameter is invalid. */
function parseJscomps(line: VCardLine, fields: string[][], descriptions: readonly string[]): { components: Record<string, unknown>[]; defaultSeparator?: string } | null {
	const raw = firstParam(line, "JSCOMPS");
	if (raw === undefined) return null;
	const entries = splitEscaped(raw, ";");
	if (entries.length === 0) return null;
	let defaultSeparator: string | undefined;
	const first = entries[0];
	const unescapeComps = (value: string) => value.replace(/\\([\\,;])/g, "$1");
	if (first !== "") {
		if (!first.startsWith("s,")) return null;
		defaultSeparator = unescapeComps(first.slice(2));
	}
	const components: Record<string, unknown>[] = [];
	for (const entry of entries.slice(1)) {
		if (entry.startsWith("s,")) {
			components.push({ kind: "separator", value: unescapeComps(entry.slice(2)) });
			continue;
		}
		const match = /^(\d+)(?:,(\d+))?$/.exec(entry);
		if (!match) return null;
		const fieldIndex = Number(match[1]);
		const valueIndex = match[2] === undefined ? 0 : Number(match[2]);
		const kind = descriptions[fieldIndex];
		if (!kind || !fields[fieldIndex] || valueIndex >= fields[fieldIndex].length) return null;
		components.push({ kind, value: fields[fieldIndex][valueIndex] });
	}
	if (!components.some((component) => component.kind !== "separator")) return null;
	return { components, ...(defaultSeparator !== undefined ? { defaultSeparator } : {}) };
}

function decodeName(nameLines: Bucket[], consumed: Set<number>, sources: Map<string, Set<number>>, card: JsContactCard): void {
	if (!nameLines.length) return;
	const fnLines = nameLines.filter((item) => item.line.name === "FN");
	const nLines = nameLines.filter((item) => item.line.name === "N" && !paramValues(item.line, "PHONETIC").length);
	if (!fnLines.length && !nLines.length) return;
	const primaryFn = [...fnLines].sort((a, b) => a.line.params.length - b.line.params.length)[0];
	const primaryN = nLines[0];
	const name: Record<string, unknown> = {};
	const consumedParams = new Set(["SORT-AS", "JSCOMPS", "PHONETIC", "SCRIPT", "DERIVED"]);
	let extras: Record<string, string | string[]> | undefined;
	const own = (index: number) => {
		let set = sources.get("name");
		if (!set) sources.set("name", (set = new Set()));
		set.add(index);
		consumed.add(index);
	};
	if (primaryFn) {
		const full = lineText(primaryFn.line);
		if (full !== "") name.full = full;
		const found = extraParams(primaryFn.line, [...APPLIED_TYPES, ...consumedParams]);
		if (found) extras = { ...extras, ...found };
		own(primaryFn.index);
	}
	if (primaryN) {
		const fields = structuredListValues(primaryN.line, ";");
		while (fields.length < 7) fields.push([]);
		const js = parseJscomps(primaryN.line, fields, NAME_FIELD_KINDS);
		let components: Record<string, unknown>[];
		let isOrdered = false;
		let defaultSeparator: string | undefined;
		if (js) {
			components = js.components;
			isOrdered = true;
			defaultSeparator = js.defaultSeparator;
		} else {
			const family = fields[0] ?? [];
			const given = fields[1] ?? [];
			const additional = fields[2] ?? [];
			const prefix = fields[3] ?? [];
			const suffix = fields[4] ?? [];
			const secondary = fields[5] ?? [];
			const generation = fields[6] ?? [];
			const secondarySet = new Set(secondary);
			const generationSet = new Set(generation);
			components = [];
			for (const value of family) if (!secondarySet.has(value)) components.push({ kind: "surname", value });
			for (const value of given) components.push({ kind: "given", value });
			for (const value of additional) components.push({ kind: "given2", value });
			for (const value of prefix) components.push({ kind: "title", value });
			for (const value of suffix) if (!generationSet.has(value)) components.push({ kind: "credential", value });
			for (const value of secondary) components.push({ kind: "surname2", value });
			for (const value of generation) components.push({ kind: "generation", value });
			components = components.filter((component) => typeof component.value === "string" && component.value !== "");
		}
		if (components.length) {
			name.components = components;
			if (isOrdered) {
				name.isOrdered = true;
				if (defaultSeparator !== undefined) name.defaultSeparator = defaultSeparator;
			}
		}
		const sortRaw = firstParam(primaryN.line, "SORT-AS");
		if (sortRaw !== undefined) {
			const parts = splitSortAs([sortRaw]);
			const sortAs: Record<string, string> = {};
			if (parts[0]) sortAs.surname = parts[0];
			if (parts[1]) sortAs.given = parts[1];
			if (parts[2]) sortAs.given2 = parts[2];
			if (Object.keys(sortAs).length) name.sortAs = sortAs;
		}
		const found = extraParams(primaryN.line, [...APPLIED_TYPES, ...consumedParams]);
		if (found) extras = { ...extras, ...found };
		own(primaryN.index);
	}
	if (extras && Object.keys(extras).length) name.vCardParams = extras;
	if (Object.keys(name).length) card.name = name;
}

function decodeEmails(lines: Bucket[], consumed: Set<number>, sources: Map<string, Set<number>>, entrySources: Map<string, Map<string, EntrySource>>, card: JsContactCard, groupLabels: Map<string, { index: number; label: string }>): void {
	const emails: Record<string, Record<string, unknown>> = {};
	const sourcesOf = new Map<string, EntrySource>();
	for (const { line, index } of lines) {
		const address = lineText(line).trim().replace(/^mailto:/i, "");
		if (!/^[^\s@<>",;]+@[^\s@<>",;]+$/.test(address)) continue;
		const types = consumeTypes(paramValues(line, "TYPE"), false);
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		const value: Record<string, unknown> = { address };
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const label = line.group ? groupLabels.get(line.group) : undefined;
		if (label) value.label = label.label;
		const extras = extraParams(line, [...APPLIED_TYPES, "VALUE"]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		else if (extras) delete extras.type;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		const propId = firstParam(line, "PROP-ID");
		const key = propId && validIdPattern.test(propId) && !emails[propId] ? propId : line.group && validIdPattern.test(line.group) && !emails[line.group] ? line.group : nextKey(emails, "email");
		emails[key] = value;
		sourcesOf.set(key, { line: index, group: line.group, labelIndex: label ? label.index : null });
		if (label) ownIndex(sources, "emails", label.index, consumed);
		ownIndex(sources, "emails", index, consumed);
	}
	if (Object.keys(emails).length) {
		card.emails = emails;
		entrySources.set("emails", sourcesOf);
	}
}

function ownIndex(sources: Map<string, Set<number>>, top: string, index: number, consumed: Set<number>): void {
	let set = sources.get(top);
	if (!set) sources.set(top, (set = new Set()));
	set.add(index);
	consumed.add(index);
}

function nextKey(map: Record<string, unknown>, prefix: string): string {
	for (let n = 1; n < 100_000; n++) {
		const key = `${prefix}${n}`;
		if (!(key in map)) return key;
	}
	return `${prefix}${Date.now()}`;
}

function decodePhones(lines: Bucket[], consumed: Set<number>, sources: Map<string, Set<number>>, entrySources: Map<string, Map<string, EntrySource>>, card: JsContactCard, groupLabels: Map<string, { index: number; label: string }>): void {
	const phones: Record<string, Record<string, unknown>> = {};
	const sourcesOf = new Map<string, EntrySource>();
	for (const { line, index } of lines) {
		const number = lineText(line).trim();
		if (!number) continue;
		const types = consumeTypes(paramValues(line, "TYPE"), true);
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		const value: Record<string, unknown> = { number };
		if (Object.keys(types.featureFlags).length) value.features = types.featureFlags;
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const label = line.group ? groupLabels.get(line.group) : undefined;
		if (label) value.label = label.label;
		const extras = extraParams(line, [...APPLIED_TYPES]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		const propId = firstParam(line, "PROP-ID");
		const key = propId && validIdPattern.test(propId) && !phones[propId] ? propId : line.group && validIdPattern.test(line.group) && !phones[line.group] ? line.group : nextKey(phones, "phone");
		phones[key] = value;
		sourcesOf.set(key, { line: index, group: line.group, labelIndex: label ? label.index : null });
		if (label) ownIndex(sources, "phones", label.index, consumed);
		ownIndex(sources, "phones", index, consumed);
	}
	if (Object.keys(phones).length) {
		card.phones = phones;
		entrySources.set("phones", sourcesOf);
	}
}

function decodeOnlineServices(lines: Bucket[], consumed: Set<number>, sources: Map<string, Set<number>>, entrySources: Map<string, Map<string, EntrySource>>, card: JsContactCard, groupLabels: Map<string, { index: number; label: string }>): void {
	const services: Record<string, Record<string, unknown>> = {};
	const sourcesOf = new Map<string, EntrySource>();
	for (const { line, index } of lines) {
		const kind = line.name;
		const rawValue = lineText(line).trim();
		if (!rawValue) continue;
		const value: Record<string, unknown> = {};
		const types = paramValues(line, "TYPE").map((item) => item.trim()).filter(Boolean);
		const contexts: Record<string, true> = {};
		let service: string | undefined;
		const leftoverTypes: string[] = [];
		for (const type of types) {
			const lower = type.toLowerCase();
			if (lower === "internet" || lower === "pref") continue;
			if (TYPE_CONTEXTS[lower]) { contexts[TYPE_CONTEXTS[lower]] = true; continue; }
			if (kind === "X-SOCIALPROFILE" && !service) { service = type; continue; }
			if ((kind === "SOCIALPROFILE" || kind === "X-SOCIALPROFILE") && !service) { service = type; continue; }
			leftoverTypes.push(type);
		}
		const serviceType = firstParam(line, "SERVICE-TYPE") ?? firstParam(line, "X-SERVICE-TYPE");
		if (serviceType) service = serviceType;
		const user = firstParam(line, "USERNAME") ?? firstParam(line, "X-USER");
		if (service) value.service = service;
		if (kind === "IMPP") value.uri = rawValue;
		else if (isUriValue(rawValue)) value.uri = rawValue;
		else value.user = rawValue;
		if (user) value.user = user;
		if (Object.keys(contexts).length) value.contexts = contexts;
		const prefRaw = firstParam(line, "PREF");
		if (prefRaw !== undefined && /^\d+$/.test(prefRaw) && Number(prefRaw) >= 1 && Number(prefRaw) <= 100) value.pref = Number(prefRaw);
		else if (types.some((type) => type.toLowerCase() === "pref")) value.pref = 1;
		const label = line.group ? groupLabels.get(line.group) : undefined;
		if (label) value.label = label.label;
		value.vCardName = kind.toLowerCase();
		const consumedParams = ["TYPE", "PREF", "PROP-ID", "SERVICE-TYPE", "X-SERVICE-TYPE", "USERNAME", "X-USER"];
		const extras = extraParams(line, consumedParams);
		if (extras && leftoverTypes.length) extras.type = leftoverTypes.length === 1 ? leftoverTypes[0] : leftoverTypes;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		const propId = firstParam(line, "PROP-ID");
		const key = propId && validIdPattern.test(propId) && !services[propId] ? propId : line.group && validIdPattern.test(line.group) && !services[line.group] ? line.group : nextKey(services, "onlineService");
		services[key] = value;
		sourcesOf.set(key, { line: index, group: line.group, labelIndex: label ? label.index : null });
		if (label) ownIndex(sources, "onlineServices", label.index, consumed);
		ownIndex(sources, "onlineServices", index, consumed);
	}
	if (Object.keys(services).length) {
		card.onlineServices = services;
		entrySources.set("onlineServices", sourcesOf);
	}
}

function decodeSimpleMap(
	top: string,
	prefix: string,
	lines: Bucket[],
	consumed: Set<number>,
	sources: Map<string, Set<number>>,
	entrySources: Map<string, Map<string, EntrySource>>,
	card: JsContactCard,
	groupLabels: Map<string, { index: number; label: string }>,
	build: (line: VCardLine, index: number) => Record<string, unknown> | null,
	options: { label?: boolean; extraConsumed?: string[] } = {},
): void {
	const map: Record<string, Record<string, unknown>> = {};
	const sourcesOf = new Map<string, EntrySource>();
	for (const { line, index } of lines) {
		const value = build(line, index);
		if (!value) continue;
		let labelIndex: number | null = null;
		if (options.label === true && line.group) {
			const label = groupLabels.get(line.group);
			if (label) {
				if (!value.label) value.label = label.label;
				labelIndex = label.index;
				ownIndex(sources, top, label.index, consumed);
			}
		}
		const propId = firstParam(line, "PROP-ID");
		const key = propId && validIdPattern.test(propId) && !map[propId] ? propId : line.group && validIdPattern.test(line.group) && !map[line.group] ? line.group : nextKey(map, prefix);
		map[key] = value;
		sourcesOf.set(key, { line: index, group: line.group, labelIndex });
		ownIndex(sources, top, index, consumed);
	}
	if (Object.keys(map).length) {
		card[top] = map;
		entrySources.set(top, sourcesOf);
	}
}

function splitEntriesWithLines(body: string): { raw: string; text: string; eol: string; line: VCardLine | null }[] {
	const entries: { raw: string; text: string; eol: string; line: VCardLine | null }[] = [];
	let current: { raw: string; text: string; eol: string } | null = null;
	const flush = () => {
		if (!current) return;
		entries.push({ ...current, line: parseVCardLine(current) });
		current = null;
	};
	for (let start = 0; start < body.length; ) {
		let end = body.indexOf("\n", start);
		end = end < 0 ? body.length : end + 1;
		const physical = body.slice(start, end);
		const content = physical.endsWith("\r\n") ? physical.slice(0, -2) : physical.endsWith("\n") ? physical.slice(0, -1) : physical;
		const eol = physical.endsWith("\r\n") ? "\r\n" : physical.endsWith("\n") ? "\n" : "";
		start = end;
		if (current && (content[0] === " " || content[0] === "\t")) {
			current.raw += physical;
			current.text += content.slice(1);
			current.eol = eol;
		} else {
			flush();
			current = { raw: physical, text: content, eol };
		}
	}
	flush();
	return entries;
}

/** Decodes one stored vCard body into JSContact, recording every line's ownership for later edits. */
export function decodeCard(body: string): DecodedCard {
	const entries: CardEntry[] = splitEntriesWithLines(body);
	const parsed: Bucket[] = [];
	entries.forEach((entry, index) => {
		if (entry.line) parsed.push({ line: entry.line, index });
	});
	let version: "3.0" | "4.0" = "3.0";
	const fixed = new Set<number>();
	const card: JsContactCard = { "@type": "Card", version: "1.0" };
	const sources = new Map<string, Set<number>>();
	const entrySources = new Map<string, Map<string, EntrySource>>();
	const consumed = new Set<number>();
	const rawProps: { prop: unknown; index: number }[] = [];
	const jsprops: { top: string; ptr: string; value: unknown; index: number }[] = [];
	const groupLabels = new Map<string, { index: number; label: string }>();
	const buckets = new Map<string, Bucket[]>();

	let versionSeen = false;
	for (const { line, index } of parsed) {
		if (line.name === "BEGIN" || line.name === "END") {
			fixed.add(index);
			consumed.add(index);
			continue;
		}
		if (line.name === "VERSION" && !versionSeen) {
			const value = lineText(line).trim();
			if (value === "4.0") version = "4.0";
			versionSeen = true;
			fixed.add(index);
			consumed.add(index);
			continue;
		}
		if (line.name === "X-ABLABEL" && line.group) {
			if (!groupLabels.has(line.group)) groupLabels.set(line.group, { index, label: labelLineText(line) });
			// The label is owned by the object of the same group when one consumes it; otherwise it stays a raw prop.
			continue;
		}
		if (line.name === "JSPROP" || line.name === "X-JSPROP") {
			const parsedLine = parseJspropLine(line);
			if (parsedLine) {
				const ptr = parsedLine.ptr.startsWith("/") ? parsedLine.ptr : `/${parsedLine.ptr}`;
				const tokens = splitPointer(ptr);
				if (tokens && tokens.length > 0 && tokens.every((token) => token !== "" && token !== "-") && !SERVER_ONLY.has(tokens[0] as string)) {
					jsprops.push({ top: tokens[0] as string, ptr, value: parsedLine.value, index });
					continue;
				}
			}
			rawProps.push({ prop: lineToJCard(line), index });
			continue;
		}
		const list = buckets.get(line.name);
		if (list) list.push({ line, index });
		else buckets.set(line.name, [{ line, index }]);
	}

	const take = (name: string): Bucket[] => buckets.get(name) ?? [];
	const byIndex = (a: Bucket, b: Bucket) => a.index - b.index;

	// uid
	const uidLine = take("UID")[0];
	if (uidLine) {
		const uid = lineText(uidLine.line).trim();
		if (uid) {
			card.uid = uid;
			ownIndex(sources, "uid", uidLine.index, consumed);
		}
	}
	// kind: KIND or Apple X-ADDRESSBOOKSERVER-KIND
	const kindLines = [...take("KIND"), ...take("X-ADDRESSBOOKSERVER-KIND")];
	if (kindLines.length) {
		const value = lineText(kindLines[0].line).trim();
		if (value) {
			const lower = value.toLowerCase();
			card.kind = ["individual", "group", "org", "location", "device", "application"].includes(lower) ? lower : value;
			ownIndex(sources, "kind", kindLines[0].index, consumed);
		}
	}
	const languageLine = take("LANGUAGE")[0];
	if (languageLine) {
		const value = lineText(languageLine.line).trim();
		if (value) {
			card.language = value;
			ownIndex(sources, "language", languageLine.index, consumed);
		}
	}
	const memberLines = take("MEMBER");
	if (memberLines.length) {
		const members: Record<string, true> = {};
		const sourceSet = new Set<number>();
		for (const { line, index } of memberLines) {
			const uid = lineText(line).trim();
			if (!uid) continue;
			members[uid] = true;
			sourceSet.add(index);
			consumed.add(index);
		}
		if (Object.keys(members).length) {
			card.members = members;
			sources.set("members", sourceSet);
		}
	}
	const prodLine = take("PRODID")[0];
	if (prodLine) {
		const value = lineText(prodLine.line);
		if (value) {
			card.prodId = value;
			ownIndex(sources, "prodId", prodLine.index, consumed);
		}
	}
	// relatedTo
	const relatedLines = take("RELATED");
	if (relatedLines.length) {
		const related: Record<string, Record<string, unknown>> = {};
		const sourcesOf = new Map<string, EntrySource>();
		for (const { line, index } of relatedLines) {
			const uid = lineText(line).trim();
			if (!uid) continue;
			const relation: Record<string, true> = {};
			const leftover: string[] = [];
			for (const type of paramValues(line, "TYPE")) {
				const lower = type.trim().toLowerCase();
				if (!lower || lower === "internet" || lower === "pref") continue;
				if (RELATION_TYPES[lower]) relation[lower] = true;
				else leftover.push(type.trim());
			}
			const entry: Record<string, unknown> = {};
			if (Object.keys(relation).length) entry.relation = relation;
			const extras = extraParams(line, ["TYPE", "PREF", "PROP-ID"]);
			if (extras && leftover.length) extras.type = leftover.length === 1 ? leftover[0] : leftover;
			if (extras && Object.keys(extras).length) entry.vCardParams = extras;
			related[uid] = entry;
			sourcesOf.set(uid, { line: index, group: line.group, labelIndex: null });
			ownIndex(sources, "relatedTo", index, consumed);
		}
		if (Object.keys(related).length) {
			card.relatedTo = related;
			entrySources.set("relatedTo", sourcesOf);
		}
	}
	// name (FN and N)
	{
		const fnLines = take("FN");
		const nLines = take("N");
		decodeName([...fnLines, ...nLines], consumed, sources, card);
	}
	// nicknames
	decodeSimpleMap("nicknames", "nickname", take("NICKNAME"), consumed, sources, entrySources, card, groupLabels, (line) => {
		const name = lineText(line);
		if (!name) return null;
		const types = consumeTypes(paramValues(line, "TYPE"), false);
		const value: Record<string, unknown> = { name };
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const extras = extraParams(line, [...APPLIED_TYPES]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: false });
	// organizations (needed before titles for organizationId)
	const orgGroups = new Map<string, string>();
	const orgLines = take("ORG");
	if (orgLines.length) {
		const organizations: Record<string, Record<string, unknown>> = {};
		const sourcesOf = new Map<string, EntrySource>();
		for (const { line, index } of orgLines) {
			const parts = splitEscaped(rawDecodedValue(line), ";").map(unescapeText);
			if (!parts.some((part) => part !== "")) continue;
			const organization: Record<string, unknown> = {};
			const name = parts[0] ?? "";
			if (name) organization.name = name;
			const units: Record<string, unknown>[] = [];
			for (const unitName of parts.slice(1)) if (unitName !== "") units.push({ name: unitName });
			if (units.length) organization.units = units;
			const sortRaw = firstParam(line, "SORT-AS");
			if (sortRaw !== undefined) {
				const sorts = splitSortAs([sortRaw]);
				if (sorts[0]) organization.sortAs = sorts[0];
				units.forEach((unit, idx) => {
					if (sorts[idx + 1]) unit.sortAs = sorts[idx + 1];
				});
			}
			const types = consumeTypes(paramValues(line, "TYPE"), false);
			if (Object.keys(types.contexts).length) organization.contexts = types.contexts;
			const extras = extraParams(line, [...APPLIED_TYPES, "SORT-AS"]);
			if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
			if (extras && Object.keys(extras).length) organization.vCardParams = extras;
			const propId = firstParam(line, "PROP-ID");
			const key = propId && validIdPattern.test(propId) && !organizations[propId] ? propId : line.group && validIdPattern.test(line.group) && !organizations[line.group] ? line.group : nextKey(organizations, "organization");
			organizations[key] = organization;
			if (line.group) orgGroups.set(line.group, key);
			sourcesOf.set(key, { line: index, group: line.group, labelIndex: null });
			ownIndex(sources, "organizations", index, consumed);
		}
		if (Object.keys(organizations).length) {
			card.organizations = organizations;
			entrySources.set("organizations", sourcesOf);
		}
	}
	// titles
	const titleLines = [...take("TITLE"), ...take("ROLE")].sort(byIndex);
	if (titleLines.length) {
		const titles: Record<string, Record<string, unknown>> = {};
		const sourcesOf = new Map<string, EntrySource>();
		for (const { line, index } of titleLines) {
			const name = lineText(line);
			if (!name) continue;
			const value: Record<string, unknown> = { name };
			if (line.name === "ROLE") value.kind = "role";
			if (line.group && orgGroups.has(line.group)) value.organizationId = orgGroups.get(line.group);
			const extras = extraParams(line, ["PROP-ID"]);
			if (extras && Object.keys(extras).length) value.vCardParams = extras;
			const propId = firstParam(line, "PROP-ID");
			const key = propId && validIdPattern.test(propId) && !titles[propId] ? propId : line.group && validIdPattern.test(line.group) && !titles[line.group] ? line.group : nextKey(titles, "title");
			titles[key] = value;
			sourcesOf.set(key, { line: index, group: line.group, labelIndex: null });
			ownIndex(sources, "titles", index, consumed);
		}
		if (Object.keys(titles).length) {
			card.titles = titles;
			entrySources.set("titles", sourcesOf);
		}
	}
	// speakToAs: GRAMGENDER and PRONOUNS
	const genderLine = take("GRAMGENDER")[0];
	const pronounLines = take("PRONOUNS");
	if (genderLine || pronounLines.length) {
		const speak: Record<string, unknown> = {};
		if (genderLine) {
			const gender = lineText(genderLine.line).trim().toLowerCase();
			if (gender) {
				speak.grammaticalGender = gender;
				ownIndex(sources, "speakToAs", genderLine.index, consumed);
			}
		}
		if (pronounLines.length) {
			const pronouns: Record<string, Record<string, unknown>> = {};
			for (const { line, index } of pronounLines) {
				const text = lineText(line);
				if (!text) continue;
				const value: Record<string, unknown> = { pronouns: text };
				const types = consumeTypes(paramValues(line, "TYPE"), false);
				if (Object.keys(types.contexts).length) value.contexts = types.contexts;
				const prefRaw = firstParam(line, "PREF");
				const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
				if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
				const extras = extraParams(line, [...APPLIED_TYPES]);
				if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
				if (extras && Object.keys(extras).length) value.vCardParams = extras;
				const propId = firstParam(line, "PROP-ID");
				const key = propId && validIdPattern.test(propId) && !pronouns[propId] ? propId : line.group && validIdPattern.test(line.group) && !pronouns[line.group] ? line.group : nextKey(pronouns, "pronouns");
				pronouns[key] = value;
				ownIndex(sources, "speakToAs", index, consumed);
			}
			if (Object.keys(pronouns).length) speak.pronouns = pronouns;
		}
		if (Object.keys(speak).length) card.speakToAs = speak;
	}
	decodeEmails(take("EMAIL"), consumed, sources, entrySources, card, groupLabels);
	decodeOnlineServices([...take("IMPP"), ...take("SOCIALPROFILE"), ...take("X-SOCIALPROFILE")].sort(byIndex), consumed, sources, entrySources, card, groupLabels);
	decodePhones(take("TEL"), consumed, sources, entrySources, card, groupLabels);
	decodeSimpleMap("preferredLanguages", "lang", take("LANG"), consumed, sources, entrySources, card, groupLabels, (line) => {
		const language = lineText(line).trim();
		if (!language) return null;
		const value: Record<string, unknown> = { language };
		const types = consumeTypes(paramValues(line, "TYPE"), false);
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const extras = extraParams(line, [...APPLIED_TYPES]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: false });
	// calendars: CALURI, FBURL
	decodeSimpleMap("calendars", "calendar", [...take("CALURI"), ...take("FBURL")], consumed, sources, entrySources, card, groupLabels, (line) => {
		const uri = lineText(line).trim();
		if (!uri) return null;
		const value: Record<string, unknown> = { kind: line.name === "FBURL" ? "freeBusy" : "calendar", uri };
		const mediaType = firstParam(line, "MEDIATYPE");
		if (mediaType) value.mediaType = mediaType;
		const types = consumeTypes(paramValues(line, "TYPE"), false);
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const extras = extraParams(line, [...APPLIED_TYPES, "MEDIATYPE"]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: true });
	decodeSimpleMap("schedulingAddresses", "scheduling", take("CALADRURI"), consumed, sources, entrySources, card, groupLabels, (line) => {
		const uri = lineText(line).trim();
		if (!uri) return null;
		const value: Record<string, unknown> = { uri };
		const types = consumeTypes(paramValues(line, "TYPE"), false);
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const extras = extraParams(line, [...APPLIED_TYPES]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: true });
	// addresses
	decodeSimpleMap("addresses", "address", take("ADR"), consumed, sources, entrySources, card, groupLabels, (line) => {
		const rawFields = splitEscaped(rawDecodedValue(line), ";");
		const fields = rawFields.map((field) => splitEscaped(field, ",").map(unescapeText));
		while (fields.length < 7) fields.push([]);
		const extended = fields.slice(7).some((field) => field.some((value) => value !== ""));
		const addressKinds = [...ADDRESS_FIELD_KINDS];
		if (fields[10]?.[0] && !/^\d/.test(fields[10][0]) && fields[11]?.[0] && /^\d/.test(fields[11][0])) {
			// RFC 9555 Figure 53 writes street name in field 10 and number in field 11; accept both orders.
			addressKinds[10] = "name";
			addressKinds[11] = "number";
		}
		const js = parseJscomps(line, fields, addressKinds);
		let components: Record<string, unknown>[] = [];
		let isOrdered = false;
		let defaultSeparator: string | undefined;
		if (js) {
			components = js.components;
			isOrdered = true;
			defaultSeparator = js.defaultSeparator;
		} else {
			const addField = (fieldIndex: number) => {
				const kind = ADDRESS_FIELD_KINDS[fieldIndex];
				if (!kind) return;
				for (const value of fields[fieldIndex] ?? []) if (value !== "") components.push({ kind, value });
			};
			addField(0);
			if (extended) {
				for (let index = 7; index < ADDRESS_FIELD_KINDS.length; index++) addField(index);
			} else {
				addField(1);
				addField(2);
			}
			addField(3);
			addField(4);
			addField(5);
			addField(6);
		}
		components = components.filter((component) => typeof component.value === "string" && component.value !== "");
		const value: Record<string, unknown> = {};
		if (components.length) value.components = components;
		if (isOrdered) {
			value.isOrdered = true;
			if (defaultSeparator !== undefined) value.defaultSeparator = defaultSeparator;
		}
		const labelParam = firstParam(line, "LABEL");
		if (labelParam !== undefined) value.full = unescapeText(labelParam);
		const cc = firstParam(line, "CC");
		if (cc && /^[A-Za-z]{2}$/.test(cc)) value.countryCode = cc.toUpperCase();
		const geo = firstParam(line, "GEO");
		if (geo && isUriValue(geo)) value.coordinates = geo;
		const tz = firstParam(line, "TZ");
		if (tz) value.timeZone = tz;
		const types = consumeTypes(paramValues(line, "TYPE"), false);
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const phoneticSystem = firstParam(line, "PHONETIC");
		if (phoneticSystem && phoneticSystem !== "script") value.phoneticSystem = phoneticSystem.toLowerCase();
		const phoneticScript = firstParam(line, "SCRIPT");
		if (phoneticScript) value.phoneticScript = phoneticScript;
		const extras = extraParams(line, [...APPLIED_TYPES, "JSCOMPS", "LABEL", "CC", "GEO", "TZ", "PHONETIC", "SCRIPT", "VALUE"]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		if (value.components === undefined && value.full === undefined && value.countryCode === undefined && value.coordinates === undefined && value.timeZone === undefined) return null;
		return value;
	}, { label: false });
	// cryptoKeys
	decodeSimpleMap("cryptoKeys", "key", take("KEY"), consumed, sources, entrySources, card, groupLabels, (line) => {
		const uri = lineText(line).trim();
		if (!uri) return null;
		const value: Record<string, unknown> = { uri };
		const mediaType = firstParam(line, "MEDIATYPE");
		if (mediaType) value.mediaType = mediaType;
		const types = consumeTypes(paramValues(line, "TYPE"), false);
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const extras = extraParams(line, [...APPLIED_TYPES, "MEDIATYPE"]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: true });
	// directories: SOURCE, ORG-DIRECTORY
	decodeSimpleMap("directories", "directory", [...take("SOURCE"), ...take("ORG-DIRECTORY")].sort(byIndex), consumed, sources, entrySources, card, groupLabels, (line) => {
		const uri = lineText(line).trim();
		if (!uri) return null;
		const value: Record<string, unknown> = { kind: line.name === "SOURCE" ? "entry" : "directory", uri };
		const indexRaw = firstParam(line, "INDEX");
		if (indexRaw !== undefined && /^\d+$/.test(indexRaw) && Number(indexRaw) > 0) value.listAs = Number(indexRaw);
		const mediaType = firstParam(line, "MEDIATYPE");
		if (mediaType) value.mediaType = mediaType;
		const types = consumeTypes(paramValues(line, "TYPE"), false);
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const extras = extraParams(line, [...APPLIED_TYPES, "MEDIATYPE", "INDEX"]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: true });
	// links: URL, CONTACT-URI
	decodeSimpleMap("links", "link", [...take("URL"), ...take("CONTACT-URI")].sort(byIndex), consumed, sources, entrySources, card, groupLabels, (line) => {
		const uri = lineText(line).trim();
		if (!uri) return null;
		const value: Record<string, unknown> = { uri, vCardName: line.name.toLowerCase() };
		if (line.name === "CONTACT-URI") value.kind = "contact";
		const mediaType = firstParam(line, "MEDIATYPE");
		if (mediaType) value.mediaType = mediaType;
		const types = consumeTypes(paramValues(line, "TYPE"), false);
		if (Object.keys(types.contexts).length) value.contexts = types.contexts;
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : types.prefType ? 1 : undefined;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const extras = extraParams(line, [...APPLIED_TYPES, "MEDIATYPE"]);
		if (extras && types.leftover.length) extras.type = types.leftover.length === 1 ? types.leftover[0] : types.leftover;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: true });
	// media: PHOTO, LOGO, SOUND
	decodeSimpleMap("media", "media", [...take("PHOTO"), ...take("LOGO"), ...take("SOUND")].sort(byIndex), consumed, sources, entrySources, card, groupLabels, (line) => {
		let rawValue = lineText(line).trim();
		if (!rawValue) return null;
		const value: Record<string, unknown> = { kind: line.name === "PHOTO" ? "photo" : line.name === "LOGO" ? "logo" : "sound" };
		const encoding = paramValues(line, "ENCODING").map((item) => item.toUpperCase());
		const typeValues = paramValues(line, "TYPE").map((item) => item.trim()).filter(Boolean);
		const isBase64 = encoding.some((item) => item === "B" || item === "BASE64") || typeValues.some((item) => mimeFromImageType(item) !== undefined) && !paramValues(line, "VALUE").some((item) => item.toLowerCase() === "uri") && !isUriValue(rawValue);
		if (!isDataUri(rawValue) && isBase64) {
			const mime = mimeFromImageType(typeValues.find((item) => mimeFromImageType(item) !== undefined)) ?? "application/octet-stream";
			const cleaned = rawValue.replace(/\s+/g, "");
			if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) return null;
			rawValue = `data:${mime};base64,${cleaned}`;
		}
		value.uri = rawValue;
		const mediaTypeParam = firstParam(line, "MEDIATYPE");
		if (mediaTypeParam) value.mediaType = mediaTypeParam;
		else if (isDataUri(rawValue)) {
			const detected = mediaTypeOfDataUri(rawValue);
			if (detected) value.mediaType = detected;
		} else {
			const imageType = typeValues.find((item) => mimeFromImageType(item) !== undefined);
			if (imageType) value.mediaType = mimeFromImageType(imageType);
		}
		const contexts: Record<string, true> = {};
		const leftovers: string[] = [];
		let prefType = false;
		for (const type of typeValues) {
			const lower = type.toLowerCase();
			if (lower === "internet") continue;
			if (lower === "pref") { prefType = true; continue; }
			if (TYPE_CONTEXTS[lower]) { contexts[TYPE_CONTEXTS[lower]] = true; continue; }
			if (mimeFromImageType(type) || lower === "b" || lower === "base64" || lower === "jpeg" || lower === "png" || lower === "gif" || lower === "webp") continue;
			leftovers.push(type);
		}
		if (Object.keys(contexts).length) value.contexts = contexts;
		const prefRaw = firstParam(line, "PREF");
		const pref = prefRaw !== undefined && /^\d+$/.test(prefRaw) ? Number(prefRaw) : prefType ? 1 : undefined;
		if (pref !== undefined && pref >= 1 && pref <= 100) value.pref = pref;
		const extras = extraParams(line, [...APPLIED_TYPES, "MEDIATYPE", "ENCODING", "VALUE"]);
		if (extras && leftovers.length) extras.type = leftovers.length === 1 ? leftovers[0] : leftovers;
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: true });
	// anniversaries: BDAY, ANNIVERSARY, DEATHDATE, Apple grouped X-ABDATE
	{
		const lines = [...take("BDAY"), ...take("ANNIVERSARY"), ...take("DEATHDATE"), ...take("X-ABDATE")].sort(byIndex);
		const anniversaries: Record<string, Record<string, unknown>> = {};
		const sourcesOf = new Map<string, EntrySource>();
		for (const { line, index } of lines) {
			const parsedDate = parsePartialDate(lineText(line));
			if (!parsedDate) continue;
			const value: Record<string, unknown> = {};
			let kind: "birth" | "death" | "wedding" = "birth";
			if (line.name === "ANNIVERSARY") kind = "wedding";
			else if (line.name === "DEATHDATE") kind = "death";
			else if (line.name === "X-ABDATE") {
				const label = line.group ? groupLabels.get(line.group) : undefined;
				const lower = label?.label.trim().toLowerCase() ?? "";
				if (lower === "anniversary" || lower === "wedding") kind = "wedding";
				else if (lower === "deathday" || lower === "death") kind = "death";
				else if (lower === "birthday" || lower === "birth") kind = "birth";
				else if (label) {
					// An unknown label stays a raw property; the anniversary itself is still readable as a birthday.
					kind = "birth";
				}
				if (label && ["anniversary", "wedding", "deathday", "death", "birthday", "birth"].includes(lower)) ownIndex(sources, "anniversaries", label.index, consumed);
			}
			value.kind = kind;
			const date = parsedDate as Record<string, unknown>;
			const calscale = firstParam(line, "CALSCALE");
			if (calscale && date.utc === undefined) date.calendarScale = calscale.toLowerCase();
			value.date = date;
			const extras = extraParams(line, [...APPLIED_TYPES, "CALSCALE", "VALUE"]);
			if (extras && Object.keys(extras).length) value.vCardParams = extras;
			const propId = firstParam(line, "PROP-ID");
			const key = propId && validIdPattern.test(propId) && !anniversaries[propId] ? propId : line.group && validIdPattern.test(line.group) && !anniversaries[line.group] ? line.group : nextKey(anniversaries, "anniversary");
			anniversaries[key] = value;
			sourcesOf.set(key, { line: index, group: line.group, labelIndex: line.name === "X-ABDATE" && line.group && groupLabels.has(line.group) ? groupLabels.get(line.group)!.index : null });
			ownIndex(sources, "anniversaries", index, consumed);
		}
		if (Object.keys(anniversaries).length) {
			card.anniversaries = anniversaries;
			entrySources.set("anniversaries", sourcesOf);
		}
	}
	// keywords
	const categoryLines = take("CATEGORIES");
	if (categoryLines.length) {
		const keywords: Record<string, true> = {};
		const sourceSet = new Set<number>();
		for (const { line, index } of categoryLines) {
			for (const word of structuredValuesComma(line)) if (word) keywords[word] = true;
			sourceSet.add(index);
			consumed.add(index);
		}
		if (Object.keys(keywords).length) {
			card.keywords = keywords;
			sources.set("keywords", sourceSet);
		}
	}
	// notes
	decodeSimpleMap("notes", "note", take("NOTE"), consumed, sources, entrySources, card, groupLabels, (line) => {
		const note = lineText(line);
		if (!note) return null;
		const value: Record<string, unknown> = { note };
		const createdRaw = firstParam(line, "CREATED");
		if (createdRaw) {
			const created = parseUtcTimestamp(createdRaw);
			if (created) value.created = created;
		}
		const authorUri = firstParam(line, "AUTHOR");
		const authorName = firstParam(line, "AUTHOR-NAME");
		if (authorUri || authorName) {
			const author: Record<string, unknown> = {};
			if (authorName) author.name = authorName;
			if (authorUri) author.uri = authorUri;
			value.author = author;
		}
		const extras = extraParams(line, ["PROP-ID", "CREATED", "AUTHOR", "AUTHOR-NAME"]);
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: false });
	// personalInfo
	decodeSimpleMap("personalInfo", "personal", [...take("EXPERTISE"), ...take("HOBBY"), ...take("INTEREST")], consumed, sources, entrySources, card, groupLabels, (line) => {
		const raw = lineText(line);
		if (!raw) return null;
		const kind = line.name === "EXPERTISE" ? "expertise" : line.name === "HOBBY" ? "hobby" : "interest";
		const value: Record<string, unknown> = { kind, value: raw };
		const levelRaw = firstParam(line, "LEVEL");
		if (levelRaw) {
			const lower = levelRaw.toLowerCase();
			if (kind === "expertise") value.level = lower === "beginner" ? "low" : lower === "average" ? "medium" : lower === "expert" ? "high" : lower;
			else value.level = lower;
		}
		const indexRaw = firstParam(line, "INDEX");
		if (indexRaw !== undefined && /^\d+$/.test(indexRaw) && Number(indexRaw) > 0) value.listAs = Number(indexRaw);
		const extras = extraParams(line, ["PROP-ID", "LEVEL", "INDEX"]);
		if (extras && Object.keys(extras).length) value.vCardParams = extras;
		return value;
	}, { label: true });

	// Remaining lines become vCardProps (including CREATED/REV, extra FN/N, GENDER, X-*).
	const jspropIndices = new Set(jsprops.map((item) => item.index));
	for (const { line, index } of parsed) {
		if (consumed.has(index) || fixed.has(index) || jspropIndices.has(index)) continue;
		rawProps.push({ prop: lineToJCard(line), index });
	}
	rawProps.sort((a, b) => a.index - b.index);
	if (rawProps.length) card.vCardProps = rawProps.map((item) => item.prop);

	// JSPROP/X-JSPROP values apply after all native conversion (RFC 9555 section 3.2.1). A native line always wins:
	// a JSPROP that no longer matches the native lines is stale and is dropped from the model (and later writes).
	const appliedJsprops: DecodedCard["jsprops"] = [];
	const staleJsprops: DecodedCard["staleJsprops"] = [];
	for (const item of jsprops) {
		const tokens = splitPointer(item.ptr);
		const line = entries[item.index]?.line;
		if (!tokens || tokens.length === 0 || SERVER_ONLY.has(item.top)) {
			if (line) rawProps.push({ prop: lineToJCard(line), index: item.index });
			continue;
		}
		const nativeValue = Object.hasOwn(card, item.top) ? card[item.top] : undefined;
		if (nativeValue !== undefined) {
			if (!nativeMatchesJsp(nativeValue, item.value, MAP_TOP.has(item.top))) {
				staleJsprops.push({ index: item.index });
				continue;
			}
		} else if (jspNativeExpected(item.top, item.value)) {
			// A phone removed every native line for this property; the leftover JSPROP must not bring the old values back.
			staleJsprops.push({ index: item.index });
			continue;
		}
		if (!applyPatch(card, tokens, item.value)) {
			if (line) rawProps.push({ prop: lineToJCard(line), index: item.index });
			continue;
		}
		appliedJsprops.push(item);
		ownIndex(sources, item.top, item.index, consumed);
	}
	rawProps.sort((a, b) => a.index - b.index);
	if (rawProps.length) card.vCardProps = rawProps.map((item) => item.prop);
	else delete card.vCardProps;

	return { version, entries, card, sources, entrySources, rawProps, jsprops: appliedJsprops, staleJsprops, fixed };
}

function structuredValuesComma(line: VCardLine): string[] {
	return splitEscaped(rawDecodedValue(line), ",").map((item) => unescapeText(item).trim());
}

/** Applies one JSON-pointer patch value; null deletes. Fails for a missing parent or a path through an array. */
function applyPatch(root: Record<string, unknown>, tokens: string[], value: unknown): boolean {
	let current: unknown = root;
	for (let i = 0; i < tokens.length - 1; i++) {
		if (Array.isArray(current) || !isObject(current)) return false;
		const token = tokens[i];
		if (!Object.hasOwn(current, token)) return false;
		current = current[token];
	}
	if (Array.isArray(current) || !isObject(current)) return false;
	const last = tokens[tokens.length - 1];
	if (value === null) delete current[last];
	else if (value === undefined) return false;
	else current[last] = value;
	return true;
}

/** Escapes a property name into a JSPROP pointer (exported for the writer). */
export const propertyPointer = (name: string) => `/${escapePointerToken(name)}`;

/** Whether a top-level name is known to the codec (otherwise it is stored only as JSPROP). */
export const isKnownProperty = (name: string) => KNOWN_CARD_PROPERTIES.has(name);
