import { buildLine, buildRawLine, deepEqual, escapeText, jCardToLine, jspropLine, type OutParam } from "./codec-lines";
import {
	ADDRESS_FIELD_KINDS, consumeTypes, decodeDataUri, encodeBase64, extraParamValues, formatPartialDate, formatUtcTimestamp, groupOf, isObject, isString, isUriValue,
	mediaTypeOfDataUri, mergeParams, NAME_FIELD_KINDS, parsePartialDate, PHONE_TYPE_BY_FEATURE, typeParam, typeValues,
} from "./codec-utils";
import { decodeCard } from "./card-decode";
import type { DecodedCard, EntrySource, JsContactCard, VCardLine } from "./types";

/**
 * Writes JSContact changes back into a stored vCard. Only the lines of changed properties are rewritten; every
 * other line (folds, line endings, groups, parameters, X-/unknown properties) is returned byte for byte. A value
 * the native RFC 9555 mapping cannot express exactly is also stored as JSPROP/X-JSPROP (RFC 9555 section 3.2.1).
 */

type EncodeContext = { version: "3.0" | "4.0"; eol: string; usedGroups: Set<string>; omitPropIds?: Set<string> };
type OldEntry = { line?: VCardLine | null; group?: string } | undefined;

const SERVER_FIELDS = new Set(["@type", "version", "id", "addressBookIds", "created", "updated"]);
const CANONICAL_ORDER = [
	"uid", "kind", "language", "members", "prodId", "relatedTo", "name", "nicknames", "organizations", "speakToAs", "titles",
	"emails", "onlineServices", "phones", "preferredLanguages", "calendars", "schedulingAddresses", "addresses", "cryptoKeys",
	"directories", "links", "media", "localizations", "anniversaries", "keywords", "notes", "personalInfo", "vCardProps",
	"vCardParams", "vCardName",
];
const MAP_TOP = new Set([
	"relatedTo", "nicknames", "organizations", "titles", "emails", "onlineServices", "phones", "preferredLanguages", "calendars",
	"schedulingAddresses", "addresses", "cryptoKeys", "directories", "links", "media", "anniversaries", "notes", "personalInfo",
]);
const SINGLE_LINE_MAP = new Set(["keywords", "members"]);
const DEFAULT_KEY_PREFIX: Record<string, string> = {
	pronouns: "pronouns",
	nicknames: "nickname",
	organizations: "organization",
	titles: "title",
	emails: "email",
	onlineServices: "onlineService",
	phones: "phone",
	preferredLanguages: "lang",
	calendars: "calendar",
	schedulingAddresses: "scheduling",
	addresses: "address",
	cryptoKeys: "key",
	directories: "directory",
	links: "link",
	media: "media",
	anniversaries: "anniversary",
	notes: "note",
	personalInfo: "personal",
};

function propId(key: string): OutParam {
	return { name: "PROP-ID", values: [key] };
}

/** Keys whose 3.0 lines decode to the same key without PROP-ID, in map order. */
function omittedPropIds(top: string, keys: string[], version: "3.0" | "4.0"): Set<string> {
	const result = new Set<string>();
	const prefix = DEFAULT_KEY_PREFIX[top];
	if (version !== "3.0" || !prefix || !keys.length) return result;
	const taken = new Set<string>();
	for (const key of keys) {
		let ordinal = 1;
		while (taken.has(`${prefix}${ordinal}`)) ordinal++;
		if (key === `${prefix}${ordinal}`) result.add(key);
		taken.add(key);
	}
	return result;
}

function mapContext(ctx: EncodeContext, top: string, keys: string[]): EncodeContext {
	return { ...ctx, omitPropIds: omittedPropIds(top, keys, ctx.version) };
}

function propIdParams(key: string, _ctx: EncodeContext): OutParam[] {
	return [propId(key)];
}

function prefParam(value: Record<string, unknown>): OutParam[] {
	return typeof value.pref === "number" ? [{ name: "PREF", values: [String(value.pref)] }] : [];
}

function finishLine(
	name: string,
	valueString: string,
	standard: OutParam[],
	value: Record<string, unknown>,
	ctx: EncodeContext,
	options: { uri?: boolean; structured?: boolean; label?: boolean; oldGroup?: string } = {},
): string[] {
	const labelText = options.label && typeof value.label === "string" ? value.label : undefined;
	const group = groupOf(value, options.oldGroup, ctx.usedGroups, labelText !== undefined);
	const effective = standard.filter((param) => {
		if (param.name !== "PROP-ID") return true;
		// Without a group, or with a group equal to the key, decoding returns the same key without PROP-ID.
		if (ctx.omitPropIds?.has(param.values[0]) && (!group || param.values[0] === group)) return false;
		return !(group && param.values[0] === group);
	});
	const params = mergeParams(effective, value);
	const main = options.structured || options.uri
		? buildRawLine(name, valueString, params, { group, eol: ctx.eol })
		: buildLine(name, valueString, params, { group, eol: ctx.eol });
	const out = [main];
	if (labelText !== undefined && group) out.push(buildLine("X-ABLabel", labelText, [], { group, eol: ctx.eol }));
	return out;
}

function encodeUid(value: unknown, ctx: EncodeContext): string[] | null {
	if (!isString(value) || !value) return null;
	return [buildLine("UID", value, [], { eol: ctx.eol })];
}

function encodeKind(value: unknown, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value) || !value) return null;
	const name = old?.line?.name === "X-ADDRESSBOOKSERVER-KIND" && value === "group" ? "X-ADDRESSBOOKSERVER-KIND" : "KIND";
	return [buildLine(name, value, [], { eol: ctx.eol })];
}

function encodeLanguage(value: unknown, ctx: EncodeContext): string[] | null {
	if (!isString(value) || !value) return null;
	return [buildLine("LANGUAGE", value, [], { eol: ctx.eol })];
}

function encodeMembers(value: unknown, ctx: EncodeContext): string[] | null {
	if (!isObject(value)) return null;
	return Object.keys(value).map((uid) => buildLine("MEMBER", uid, [], { eol: ctx.eol }));
}

function encodeProdId(value: unknown, ctx: EncodeContext): string[] | null {
	if (!isString(value) || !value) return null;
	return [buildLine("PRODID", value, [], { eol: ctx.eol })];
}

function encodeRelatedToEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	const relation = isObject(value.relation) ? Object.keys(value.relation) : [];
	const params: OutParam[] = [...typeParam(relation, value)];
	if (isObject(value.vCardParams)) {
		const extra = value.vCardParams;
		for (const [name, raw] of Object.entries(extra)) {
			if (name === "group" || name === "type") continue;
			const values = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
			if (values.length) params.push({ name: name.toUpperCase(), values });
		}
	}
	void old;
	return [buildLine("RELATED", key, params, { eol: ctx.eol })];
}

function escapeJscomps(value: string): string {
	return value
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.replace(/\\/g, "\\\\")
		.replace(/,/g, "\\,")
		.replace(/;/g, "\\;");
}

function deriveFullName(components: Record<string, unknown>[], isOrdered: boolean, defaultSeparator: string | undefined): string {
	const parts: string[] = [];
	let lastWasSeparator = false;
	for (const component of components) {
		if (component.kind === "separator") {
			parts.push(String(component.value ?? ""));
			lastWasSeparator = true;
		} else {
			if (parts.length && !lastWasSeparator) parts.push(defaultSeparator ?? " ");
			parts.push(String(component.value ?? ""));
			lastWasSeparator = false;
		}
	}
	if (!isOrdered) return components.filter((component) => component.kind !== "separator").map((component) => String(component.value ?? "")).join(" ");
	return parts.join("");
}

function encodeName(value: Record<string, unknown>, ctx: EncodeContext): string[] | null {
	const components = Array.isArray(value.components) ? (value.components.filter(isObject) as Record<string, unknown>[]) : [];
	const full = typeof value.full === "string" ? value.full : undefined;
	const isOrdered = value.isOrdered === true;
	const defaultSeparator = typeof value.defaultSeparator === "string" ? value.defaultSeparator : undefined;
	if (!components.length && full === undefined) return null;
	const fields: string[][] = NAME_FIELD_KINDS.map(() => []);
	for (const component of components) {
		const kind = String(component.kind ?? "");
		const text = String(component.value ?? "");
		if (kind === "separator") continue;
		const index = NAME_FIELD_KINDS.indexOf(kind as (typeof NAME_FIELD_KINDS)[number]);
		if (index < 0) return null;
		fields[index].push(text);
	}
	// RFC 9555: secondary surnames are also placed in the family name, generations in the suffix, for older parsers.
	for (const value of fields[5]) fields[0].push(value);
	for (const value of fields[6]) fields[4].push(value);
	const structured = fields.map((items) => items.map(escapeText).join(",")).join(";");
	const nParams: OutParam[] = [];
	if (isOrdered && components.length) {
		const entries: string[] = [];
		entries.push(defaultSeparator !== undefined ? `s,${escapeJscomps(defaultSeparator)}` : "");
		const occurrence = new Map<string, number>();
		const fieldByKind: Record<string, number> = { surname: 0, given: 1, given2: 2, title: 3, credential: 4, surname2: 5, generation: 6 };
		for (const component of components) {
			const kind = String(component.kind ?? "");
			const text = String(component.value ?? "");
			if (kind === "separator") {
				entries.push(`s,${escapeJscomps(text)}`);
				continue;
			}
			const field = fieldByKind[kind];
			if (field === undefined) return null;
			const index = occurrence.get(kind) ?? 0;
			occurrence.set(kind, index + 1);
			entries.push(index === 0 ? String(field) : `${field},${index}`);
		}
		nParams.push({ name: "JSCOMPS", values: [entries.join(";")] });
	}
	if (isObject(value.sortAs)) {
		const sort = value.sortAs;
		const keys = Object.keys(sort);
		if (keys.some((key) => !["surname", "given", "given2"].includes(key))) return null;
		const parts = [sort.surname, sort.given, sort.given2].map((part) => (typeof part === "string" ? part : ""));
		while (parts.length && parts[parts.length - 1] === "") parts.pop();
		if (parts.length) nParams.push({ name: "SORT-AS", values: [parts.join(",")] });
	}
	if (isObject(value.vCardParams)) {
		for (const [name, raw] of Object.entries(value.vCardParams)) {
			if (name === "group" || name.toLowerCase() === "jscomps" || name.toLowerCase() === "sort-as") continue;
			const values = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
			if (values.length) nParams.push({ name: name.toUpperCase(), values });
		}
	}
	const group = isObject(value.vCardParams) && typeof value.vCardParams.group === "string" ? value.vCardParams.group : undefined;
	const nLine = buildRawLine("N", structured, nParams, { group, eol: ctx.eol });
	const fnParams: OutParam[] = [];
	let fnValue: string;
	let derived = false;
	if (full !== undefined) fnValue = full;
	else {
		fnValue = deriveFullName(components, isOrdered, defaultSeparator);
		derived = true;
	}
	if (derived) fnParams.push({ name: "DERIVED", values: ["TRUE"] });
	const fnLine = buildLine("FN", fnValue, fnParams, { eol: ctx.eol });
	return [nLine, fnLine];
}

function encodeEmailsEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.address) || !value.address) return null;
	const params = [...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx)];
	return finishLine("EMAIL", value.address, params, value, ctx, { label: true, oldGroup: old?.group });
}

function encodePhonesEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.number) || !value.number) return null;
	const params = [...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx)];
	const uri = isUriValue(value.number);
	return finishLine("TEL", value.number, params, value, ctx, { label: true, oldGroup: old?.group, uri });
}

function encodeOnlineServicesEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	const vCardName = typeof value.vCardName === "string" ? value.vCardName.toLowerCase() : undefined;
	if (vCardName && !["impp", "socialprofile", "x-socialprofile"].includes(vCardName)) return null;
	const service = typeof value.service === "string" ? value.service : undefined;
	const user = typeof value.user === "string" ? value.user : undefined;
	const uri = typeof value.uri === "string" ? value.uri : undefined;
	const source = vCardName ?? (uri && !/^https?:/i.test(uri) ? "impp" : service || uri || !user ? "socialprofile" : "impp");
	const contexts = (typeValues(value) as string[]).filter((type) => !service || type.toLowerCase() !== service.toLowerCase());
	const params: OutParam[] = [];
	if (source === "x-socialprofile") {
		const typeParts = [...(service ? [service] : []), ...contexts];
		params.push(...typeParam(typeParts, value));
		if (user !== undefined) params.push({ name: "X-USER", values: [user] });
	} else {
		params.push(...typeParam(contexts, value));
		if (service !== undefined) params.push({ name: "SERVICE-TYPE", values: [service] });
		if (user !== undefined) params.push({ name: "USERNAME", values: [user] });
	}
	params.push(...prefParam(value), ...propIdParams(key, ctx));
	const lineName = source === "x-socialprofile" ? "X-SOCIALPROFILE" : source.toUpperCase();
	const text = uri ?? user;
	if (text === undefined) return null;
	return finishLine(lineName, text, params, value, ctx, { label: true, oldGroup: old?.group, uri: isUriValue(text) });
}

function encodeLanguagesEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext): string[] | null {
	if (!isString(value.language) || !value.language) return null;
	const params = [...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx)];
	return finishLine("LANG", value.language, params, value, ctx, { oldGroup: undefined });
}

function encodeNicknamesEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext): string[] | null {
	if (!isString(value.name)) return null;
	const params = [...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx)];
	return finishLine("NICKNAME", value.name, params, value, ctx, {});
}

function encodeTitlesEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.name)) return null;
	const lineName = value.kind === "role" ? "ROLE" : "TITLE";
	const params = [...propIdParams(key, ctx)];
	return finishLine(lineName, value.name, params, value, ctx, { oldGroup: old?.group });
}

function encodeOrganizationsEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext): string[] | null {
	const name = typeof value.name === "string" ? value.name : "";
	const units = Array.isArray(value.units) ? value.units.filter(isObject).map((unit) => (typeof unit.name === "string" ? unit.name : "")) : [];
	if (!name && !units.length) return null;
	const parts = [name, ...units].map(escapeText).join(";");
	const params = [...typeParam(typeValues(value), value), ...propIdParams(key, ctx)];
	if (typeof value.sortAs === "string" || units.length) {
		const sorts = [typeof value.sortAs === "string" ? value.sortAs : "", ...(Array.isArray(value.units) ? value.units.filter(isObject).map((unit) => (typeof unit.sortAs === "string" ? unit.sortAs : "")) : [])];
		while (sorts.length && sorts[sorts.length - 1] === "") sorts.pop();
		if (sorts.length && sorts.some((item) => item !== "")) params.push({ name: "SORT-AS", values: [sorts.join(",")] });
	}
	return finishLine("ORG", parts, params, value, ctx, { structured: true });
}

function encodePronouns(value: Record<string, unknown>, ctx: EncodeContext): string[] | null {
	if (!isObject(value.pronouns)) return null;
	const lines: string[] = [];
	const pronounCtx = mapContext(ctx, "pronouns", Object.keys(value.pronouns));
	for (const [key, raw] of Object.entries(value.pronouns)) {
		if (!isObject(raw) || !isString(raw.pronouns)) continue;
		const params = [...typeParam(typeValues(raw), raw), ...prefParam(raw), ...propIdParams(key, pronounCtx)];
		lines.push(...finishLine("PRONOUNS", raw.pronouns, params, raw, pronounCtx, {}));
	}
	return lines;
}

function encodeSpeakToAs(value: Record<string, unknown>, ctx: EncodeContext): string[] | null {
	if (!isObject(value)) return null;
	const lines: string[] = [];
	if (isString(value.grammaticalGender)) lines.push(buildLine("GRAMGENDER", value.grammaticalGender, [], { eol: ctx.eol }));
	const pronounLines = encodePronouns(value, ctx);
	if (pronounLines) lines.push(...pronounLines);
	return lines.length ? lines : null;
}

function encodeCalendarsEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.uri)) return null;
	const params: OutParam[] = [];
	if (isString(value.mediaType)) params.push({ name: "MEDIATYPE", values: [value.mediaType] });
	params.push(...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx));
	const lineName = value.kind === "freeBusy" ? "FBURL" : "CALURI";
	return finishLine(lineName, value.uri, params, value, ctx, { label: true, oldGroup: old?.group, uri: true });
}

function encodeSchedulingEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.uri)) return null;
	const params = [...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx)];
	return finishLine("CALADRURI", value.uri, params, value, ctx, { label: true, oldGroup: old?.group, uri: true });
}

function componentFieldIndex(kind: string, extended: boolean): number {
	const extendedMap: Record<string, number> = {
		room: 7, apartment: 8, floor: 9, number: 10, name: 11, building: 12, block: 13, subdistrict: 14, district: 15, landmark: 16, direction: 17,
	};
	const standardMap: Record<string, number> = { postOfficeBox: 0, apartment: 1, name: 2, locality: 3, region: 4, postcode: 5, country: 6 };
	if (extended) return extendedMap[kind] ?? standardMap[kind] ?? -1;
	return standardMap[kind] ?? -1;
}

function encodeAddressesEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext): string[] | null {
	const components = Array.isArray(value.components)
		? (value.components.filter(isObject) as Record<string, unknown>[]).filter((component) => typeof component.value === "string" && typeof component.kind === "string" && component.kind !== "separator")
		: [];
	const extendedKinds = new Set(["room", "floor", "building", "number", "block", "subdistrict", "district", "landmark", "direction"]);
	const extended = components.some((component) => extendedKinds.has(component.kind as string));
	const fields: string[][] = Array.from({ length: extended ? 18 : 7 }, () => []);
	for (const component of components) {
		const fieldIndex = componentFieldIndex(component.kind as string, extended);
		if (fieldIndex < 0) return null;
		fields[fieldIndex].push(component.value as string);
	}
	if (extended) {
		// Backwards-compatible street value: number and name combined (RFC 9554); readers ignore it when extended fields exist.
		const number = fields[10].join(" ");
		const name = fields[11].join(" ");
		const street = [number, name].filter(Boolean).join(" ");
		if (street) fields[2] = [street];
		fields[1] = fields[8].length ? [...fields[8]] : fields[1];
	}
	if (!components.length && typeof value.full === "string" && value.full.trim()) fields[2] = [value.full];
	const structured = fields.map((items) => items.map(escapeText).join(",")).join(";");
	const params: OutParam[] = [];
	if (value.isOrdered === true && Array.isArray(value.components)) {
		const entries: string[] = [];
		entries.push(typeof value.defaultSeparator === "string" ? `s,${escapeJscomps(value.defaultSeparator)}` : "");
		const occurrence = new Map<string, number>();
		for (const component of value.components as Record<string, unknown>[]) {
			if (!isObject(component)) continue;
			const kind = String(component.kind ?? "");
			const text = String(component.value ?? "");
			if (kind === "separator") {
				entries.push(`s,${escapeJscomps(text)}`);
				continue;
			}
			const field = componentFieldIndex(kind, extended);
			if (field < 0) return null;
			const index = occurrence.get(kind) ?? 0;
			occurrence.set(kind, index + 1);
			entries.push(index === 0 ? String(field) : `${field},${index}`);
		}
		params.push({ name: "JSCOMPS", values: [entries.join(";")] });
	}
	if (typeof value.full === "string") params.push({ name: "LABEL", values: [value.full] });
	if (typeof value.countryCode === "string") params.push({ name: "CC", values: [value.countryCode] });
	if (typeof value.coordinates === "string") params.push({ name: "GEO", values: [value.coordinates] });
	if (typeof value.timeZone === "string") params.push({ name: "TZ", values: [value.timeZone] });
	if (typeof value.phoneticSystem === "string") params.push({ name: "PHONETIC", values: [value.phoneticSystem] });
	if (typeof value.phoneticScript === "string") params.push({ name: "SCRIPT", values: [value.phoneticScript] });
	params.push(...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx));
	return finishLine("ADR", structured, params, value, ctx, { structured: true });
}

function encodeCryptoKeysEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.uri) || !value.uri) return null;
	const params: OutParam[] = [];
	if (isString(value.mediaType)) params.push({ name: "MEDIATYPE", values: [value.mediaType] });
	params.push(...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx));
	return finishLine("KEY", value.uri, params, value, ctx, { label: true, oldGroup: old?.group, uri: isUriValue(value.uri) });
}

function encodeDirectoriesEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.uri) || !value.uri) return null;
	const params: OutParam[] = [];
	if (typeof value.listAs === "number") params.push({ name: "INDEX", values: [String(value.listAs)] });
	if (isString(value.mediaType)) params.push({ name: "MEDIATYPE", values: [value.mediaType] });
	params.push(...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx));
	const lineName = value.kind === "entry" ? "SOURCE" : "ORG-DIRECTORY";
	return finishLine(lineName, value.uri, params, value, ctx, { label: true, oldGroup: old?.group, uri: true });
}

function encodeLinksEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.uri) || !value.uri) return null;
	const vCardName = typeof value.vCardName === "string" ? value.vCardName.toLowerCase() : value.kind === "contact" ? "contact-uri" : "url";
	if (vCardName !== "url" && vCardName !== "contact-uri") return null;
	const params: OutParam[] = [];
	if (isString(value.mediaType)) params.push({ name: "MEDIATYPE", values: [value.mediaType] });
	params.push(...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx));
	return finishLine(vCardName === "contact-uri" ? "CONTACT-URI" : "URL", value.uri, params, value, ctx, { label: true, oldGroup: old?.group, uri: true });
}

function mediaSubtype(mime: string): string {
	const lower = mime.trim().toLowerCase();
	if (lower === "image/jpeg" || lower === "image/jpg" || lower === "jpeg" || lower === "jpg") return "JPEG";
	if (lower === "image/png" || lower === "png") return "PNG";
	if (lower === "image/gif" || lower === "gif") return "GIF";
	if (lower === "image/webp" || lower === "webp") return "WEBP";
	return "JPEG";
}

function encodeMediaEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.uri) || !value.uri) return null;
	const kind = value.kind;
	if (kind !== "photo" && kind !== "logo" && kind !== "sound") return null;
	const lineName = kind === "photo" ? "PHOTO" : kind === "logo" ? "LOGO" : "SOUND";
	const uri = value.uri;
	if (ctx.version === "3.0" && /^data:/i.test(uri)) {
		const data = decodeDataUri(uri, 10 * 1024 * 1024);
		if (!data || !data.bytes.byteLength) return null;
		const params: OutParam[] = [
			{ name: "ENCODING", values: ["b"] },
			...typeParam([mediaSubtype((value.mediaType as string) || data.mime), ...typeValues(value)], value),
			...prefParam(value),
		];
		params.push(...propIdParams(key, ctx));
		const base64 = encodeBase64(data.bytes);
		return finishLine(lineName, base64, params, value, ctx, { label: true, oldGroup: old?.group });
	}
	const params: OutParam[] = [];
	if (isString(value.mediaType)) params.push({ name: "MEDIATYPE", values: [value.mediaType] });
	params.push(...typeParam(typeValues(value), value), ...prefParam(value), ...propIdParams(key, ctx));
	return finishLine(lineName, uri, params, value, ctx, { label: true, oldGroup: old?.group, uri: isUriValue(uri) });
}

function encodeAnniversariesEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isObject(value) || !isObject(value.date)) return null;
	const formatted = formatPartialDate(value.date);
	if (!formatted) return null;
	const isApple = old?.line?.name === "X-ABDATE";
	const kind = value.kind;
	let lineName: string;
	if (isApple) lineName = "X-ABDATE";
	else if (kind === "wedding") lineName = "ANNIVERSARY";
	else if (kind === "death") lineName = "DEATHDATE";
	else lineName = "BDAY";
	const params: OutParam[] = [];
	if (typeof value.date.calendarScale === "string") params.push({ name: "CALSCALE", values: [value.date.calendarScale] });
	params.push(...propIdParams(key, ctx));
	const main = finishLine(lineName, formatted.value, params, value, ctx, { oldGroup: old?.group });
	if (isApple) {
		const label = kind === "wedding" ? "Anniversary" : kind === "death" ? "Deathday" : "Birthday";
		const group = old?.group ?? (isObject(value.vCardParams) && typeof value.vCardParams.group === "string" ? value.vCardParams.group : undefined) ?? groupOf(value, undefined, ctx.usedGroups, true);
		// finishLine may have created a group for a label; use the same group for the X-ABLabel line.
		const mainLine = main[0] ?? "";
		const match = /^([A-Za-z0-9-]+)\./.exec(mainLine);
		const useGroup = match?.[1] ?? group;
		if (useGroup) return [main[0]!, buildLine("X-ABLabel", label, [], { group: useGroup, eol: ctx.eol })];
	}
	return main;
}

function encodeNotesEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext): string[] | null {
	if (!isString(value.note)) return null;
	const params: OutParam[] = [];
	if (typeof value.created === "string") {
		const compact = formatUtcTimestamp(value.created);
		if (compact) params.push({ name: "CREATED", values: [compact] });
	}
	if (isObject(value.author)) {
		if (typeof value.author.name === "string") params.push({ name: "AUTHOR-NAME", values: [value.author.name] });
		if (typeof value.author.uri === "string") params.push({ name: "AUTHOR", values: [value.author.uri] });
	}
	params.push(...propIdParams(key, ctx));
	return finishLine("NOTE", value.note, params, value, ctx, {});
}

function encodePersonalInfoEntry(key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	if (!isString(value.value) || !value.value) return null;
	const kind = value.kind;
	if (kind !== "expertise" && kind !== "hobby" && kind !== "interest") return null;
	const lineName = kind === "expertise" ? "EXPERTISE" : kind === "hobby" ? "HOBBY" : "INTEREST";
	const params: OutParam[] = [];
	if (typeof value.level === "string") {
		const level = kind === "expertise" ? (value.level === "low" ? "beginner" : value.level === "medium" ? "average" : value.level === "high" ? "expert" : value.level) : value.level.toLowerCase();
		params.push({ name: "LEVEL", values: [level] });
	}
	if (typeof value.listAs === "number") params.push({ name: "INDEX", values: [String(value.listAs)] });
	params.push(...propIdParams(key, ctx));
	return finishLine(lineName, value.value, params, value, ctx, { label: true, oldGroup: old?.group });
}

function encodeMapEntry(top: string, key: string, value: Record<string, unknown>, ctx: EncodeContext, old: OldEntry): string[] | null {
	switch (top) {
		case "relatedTo": return encodeRelatedToEntry(key, value, ctx, old);
		case "nicknames": return encodeNicknamesEntry(key, value, ctx);
		case "organizations": return encodeOrganizationsEntry(key, value, ctx);
		case "titles": return encodeTitlesEntry(key, value, ctx, old);
		case "emails": return encodeEmailsEntry(key, value, ctx, old);
		case "onlineServices": return encodeOnlineServicesEntry(key, value, ctx, old);
		case "phones": return encodePhonesEntry(key, value, ctx, old);
		case "preferredLanguages": return encodeLanguagesEntry(key, value, ctx);
		case "calendars": return encodeCalendarsEntry(key, value, ctx, old);
		case "schedulingAddresses": return encodeSchedulingEntry(key, value, ctx, old);
		case "addresses": return encodeAddressesEntry(key, value, ctx);
		case "cryptoKeys": return encodeCryptoKeysEntry(key, value, ctx, old);
		case "directories": return encodeDirectoriesEntry(key, value, ctx, old);
		case "links": return encodeLinksEntry(key, value, ctx, old);
		case "media": return encodeMediaEntry(key, value, ctx, old);
		case "anniversaries": return encodeAnniversariesEntry(key, value, ctx, old);
		case "notes": return encodeNotesEntry(key, value, ctx);
		case "personalInfo": return encodePersonalInfoEntry(key, value, ctx, old);
		default: return null;
	}
}

function encodeScalar(top: string, value: unknown, ctx: EncodeContext, old: OldEntry): string[] | null {
	switch (top) {
		case "uid": return encodeUid(value, ctx);
		case "kind": return encodeKind(value, ctx, old);
		case "language": return encodeLanguage(value, ctx);
		case "members": return encodeMembers(value, ctx);
		case "prodId": return encodeProdId(value, ctx);
		case "name": return isObject(value) ? encodeName(value, ctx) : null;
		case "speakToAs": return isObject(value) ? encodeSpeakToAs(value, ctx) : null;
		case "keywords": {
			if (!isObject(value)) return null;
			const words = Object.keys(value);
			if (!words.length) return null;
			return [buildRawLine("CATEGORIES", words.map((word) => escapeText(word)).join(","), [], { eol: ctx.eol })];
		}
		default: return null;
	}
}

function encodeWholeNative(top: string, value: unknown, ctx: EncodeContext, oldEntries?: Map<string, EntrySource>, oldLines?: VCardLine[]): string[] | null {
	if (MAP_TOP.has(top)) {
		if (!isObject(value)) return null;
		const lines: string[] = [];
		const mapCtx = mapContext(ctx, top, Object.keys(value));
		for (const [key, entry] of Object.entries(value)) {
			if (!isObject(entry)) return null;
			const source = oldEntries?.get(key);
			const old: OldEntry = source ? { line: oldLines?.[source.line] ?? undefined, group: source.group } : undefined;
			const encoded = encodeMapEntry(top, key, entry, mapCtx, old);
			if (encoded === null) return null;
			lines.push(...encoded);
		}
		return lines;
	}
	return encodeScalar(top, value, ctx, undefined);
}

function syntheticDecode(value: unknown, lines: string[], version: "3.0" | "4.0", top: string): unknown {
	const body = `BEGIN:VCARD\r\nVERSION:${version}\r\n${lines.join("")}END:VCARD\r\n`;
	const decoded = decodeCard(body).card;
	return decoded[top];
}

function stripTypeMarkers(value: unknown): unknown {
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) value[index] = stripTypeMarkers(value[index]);
		return value;
	}
	if (!isObject(value)) return value;
	delete value["@type"];
	for (const key of Object.keys(value)) value[key] = stripTypeMarkers(value[key]);
	return value;
}

function normalizeForCompare(top: string, value: unknown): unknown {
	if (!isObject(value)) return value;
	const clone = stripTypeMarkers(JSON.parse(JSON.stringify(value))) as Record<string, unknown>;
	if (top === "name") {
		if (isObject(clone) && clone.isOrdered !== true && Array.isArray(clone.components)) {
			clone.components = [...clone.components].sort((a, b) => {
				const ai = NAME_FIELD_KINDS.indexOf(String((a as Record<string, unknown>)?.kind ?? "") as (typeof NAME_FIELD_KINDS)[number]);
				const bi = NAME_FIELD_KINDS.indexOf(String((b as Record<string, unknown>)?.kind ?? "") as (typeof NAME_FIELD_KINDS)[number]);
				return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
			});
		}
		return clone;
	}
	if (top === "titles" || top === "links" || top === "onlineServices" || top === "addresses") {
		const map = clone;
		for (const entry of Object.values(map)) {
			if (!isObject(entry)) continue;
			if (top === "titles" && entry.kind === "title") delete entry.kind;
			if ((top === "links" || top === "onlineServices") && "vCardName" in entry) delete entry.vCardName;
			if (top === "addresses") {
				if (typeof entry.full === "string" && Array.isArray(entry.components) && entry.components.length === 1) {
					const [component] = entry.components as Record<string, unknown>[];
					if (isObject(component) && component.kind === "name" && component.value === entry.full) delete entry.components;
				}
				if (entry.isOrdered !== true && Array.isArray(entry.components)) {
					entry.components = [...entry.components].sort((a, b) => {
						const ai = ADDRESS_FIELD_KINDS.indexOf(String((a as Record<string, unknown>)?.kind ?? "") as (typeof ADDRESS_FIELD_KINDS)[number]);
						const bi = ADDRESS_FIELD_KINDS.indexOf(String((b as Record<string, unknown>)?.kind ?? "") as (typeof ADDRESS_FIELD_KINDS)[number]);
						return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
					});
				}
			}
		}
	}
	return clone;
}

function nativeIsExact(top: string, value: unknown, lines: string[] | null, version: "3.0" | "4.0"): boolean {
	if (lines === null) return false;
	try {
		const decoded = syntheticDecode(value, lines, version, top);
		return deepEqual(normalizeForCompare(top, decoded), normalizeForCompare(top, value));
	} catch {
		return false;
	}
}

function propertyLines(top: string, value: unknown, version: "3.0" | "4.0", eol: string, usedGroups: Set<string>, oldEntries?: Map<string, EntrySource>, oldLines?: VCardLine[]): { native: string[] | null; exact: boolean; lines: string[] } {
	const ctx: EncodeContext = { version, eol, usedGroups: new Set(usedGroups) };
	const native = encodeWholeNative(top, value, ctx, oldEntries, oldLines);
	const exact = nativeIsExact(top, value, native, version);
	const lines = native ?? [];
	if (!exact) lines.push(jspropLine(version, `/${top}`, value, eol));
	return { native, exact, lines };
}

function endIndexFor(entries: DecodedCard["entries"]): number {
	for (let index = entries.length - 1; index >= 0; index--) {
		const line = entries[index].line;
		if (line && line.name === "END" && line.value.trim().toUpperCase() === "VCARD") return index;
	}
	return entries.length;
}

function collectUsedGroups(decoded: DecodedCard): Set<string> {
	const groups = new Set<string>();
	for (const entry of decoded.entries) if (entry.line?.group) groups.add(entry.line.group);
	return groups;
}

/** Builds the new body after a JSContact change, keeping every untouched entry's raw bytes. */
export function encodeCardUpdate(old: DecodedCard, newCard: JsContactCard): string {
	const version = old.version;
	const eol = old.entries.find((entry) => entry.eol)?.eol ?? "\r\n";
	const entries = old.entries;
	const endIndex = endIndexFor(entries);
	const removed = new Set<number>();
	for (const stale of old.staleJsprops ?? []) removed.add(stale.index);
	const before = new Map<number, string[]>();
	const endLines: string[] = [];
	const usedGroups = collectUsedGroups(old);

	const insertAt = (index: number, lines: string[]) => {
		if (!lines.length) return;
		const list = before.get(index);
		if (list) list.push(...lines);
		else before.set(index, [...lines]);
	};
	const removeEntryLine = (index: number) => {
		if (old.fixed.has(index)) return;
		removed.add(index);
	};
	const removePropertySources = (top: string) => {
		const set = old.sources.get(top);
		if (set) for (const index of set) removeEntryLine(index);
		for (const js of old.jsprops) if (js.top === top) removeEntryLine(js.index);
	};

	// Label lines are shared by every entry of their group; only remove one when no kept entry still uses it.
	const removedEntries = new Set<string>();
	const isKeptEntry = (top: string, key: string): boolean => {
		if (removedEntries.has(`${top}\u0000${key}`)) return false;
		const oldVal = isObject(old.card[top]) ? (old.card[top] as Record<string, unknown>)[key] : undefined;
		const newVal = isObject(newCard[top]) ? (newCard[top] as Record<string, unknown>)[key] : undefined;
		return oldVal !== undefined && newVal !== undefined && deepEqual(oldVal, newVal);
	};
	const labelStillUsed = (labelIndex: number): boolean => {
		for (const [top, map] of old.entrySources) {
			for (const [key, source] of map) {
				if (source.labelIndex === labelIndex && isKeptEntry(top, key)) return true;
			}
		}
		return false;
	};

	const topKeys = new Set<string>();
	for (const key of Object.keys(old.card)) if (!SERVER_FIELDS.has(key) && key !== "vCardProps") topKeys.add(key);
	for (const key of Object.keys(newCard)) if (!SERVER_FIELDS.has(key) && key !== "vCardProps") topKeys.add(key);

	for (const top of topKeys) {
		const oldVal = old.card[top];
		const newVal = newCard[top];
		if (deepEqual(oldVal, newVal)) continue;
		const oldSet = old.sources.get(top);
		const oldJsprops = old.jsprops.filter((js) => js.top === top);

		if (MAP_TOP.has(top) && !SINGLE_LINE_MAP.has(top) && isObject(oldVal ?? {}) && isObject(newVal ?? {})) {
			const oldMap = isObject(oldVal) ? oldVal : {};
			const newMap = isObject(newVal) ? newVal : {};
			const sourceMap = old.entrySources.get(top) ?? new Map<string, EntrySource>();
			const oldKeys = new Set([...Object.keys(oldMap), ...Object.keys(newMap)]);
			const mapCtx: EncodeContext = mapContext({ version, eol, usedGroups }, top, Object.keys(newMap));
			for (const key of oldKeys) {
				const oldEntry = oldMap[key];
				const newEntry = newMap[key];
				if (newEntry === undefined) {
					removedEntries.add(`${top}\u0000${key}`);
					const source = sourceMap.get(key);
					if (source) {
						removeEntryLine(source.line);
						if (source.labelIndex !== null && !labelStillUsed(source.labelIndex)) removeEntryLine(source.labelIndex);
					}
				} else if (oldEntry === undefined || !deepEqual(oldEntry, newEntry)) {
					removedEntries.add(`${top}\u0000${key}`);
					if (!isObject(newEntry)) continue;
					const source = sourceMap.get(key);
					const encoded = encodeMapEntry(top, key, newEntry, mapCtx, source ? { line: entries[source.line]?.line, group: source.group } : undefined);
					if (encoded === null) continue;
					if (source) {
						removeEntryLine(source.line);
						if (source.labelIndex !== null && !labelStillUsed(source.labelIndex)) removeEntryLine(source.labelIndex);
						insertAt(source.line, encoded);
					} else {
						endLines.push(...encoded);
					}
				}
			}
			for (const js of oldJsprops) removeEntryLine(js.index);
			if (newVal === undefined) continue;
			// Even when no single entry line changed visibly, the top-level property changed shape (e.g. key rename handled above).
			const native = encodeWholeNative(top, newMap, { version, eol, usedGroups: new Set(usedGroups) }, sourceMap, entries.map((entry) => entry.line ?? undefined) as VCardLine[]);
			const exact = nativeIsExact(top, newMap, native, version);
			const oldJs = oldJsprops[0];
			if (!exact) {
				const line = jspropLine(version, `/${top}`, newMap, eol);
				if (oldJs) insertAt(oldJs.index, [line]);
				else endLines.push(line);
			}
			continue;
		}

		// Name: when only FN or only the structured N side changed, touch only that line and keep the other raw bytes.
		if (top === "name" && isObject(oldVal) && isObject(newVal) && !oldJsprops.length) {
			const componentsSame = deepEqual(oldVal.components, newVal.components)
				&& deepEqual(oldVal.sortAs, newVal.sortAs)
				&& deepEqual(oldVal.vCardParams, newVal.vCardParams)
				&& oldVal.isOrdered === newVal.isOrdered
				&& oldVal.defaultSeparator === newVal.defaultSeparator;
			const fullSame = oldVal.full === newVal.full;
			if (componentsSame !== fullSame) {
				const nameCtx: EncodeContext = { version, eol, usedGroups: new Set(usedGroups) };
				const fresh = encodeName(newVal, nameCtx) ?? [];
				const newN = fresh.find((line) => /^N[;:]/.test(line));
				const newFn = fresh.find((line) => /^FN[;:]/.test(line));
				let changed = false;
				for (const index of oldSet ?? []) {
					const lineName = entries[index].line?.name;
					if (lineName === "N" && !componentsSame && newN) {
						removeEntryLine(index);
						insertAt(index, [newN]);
						changed = true;
					} else if (lineName === "FN" && !fullSame && newFn) {
						removeEntryLine(index);
						insertAt(index, [newFn]);
						changed = true;
					}
				}
				if (changed) continue;
			}
		}

		// Scalar or whole-map value: replace all lines owned by the property.
		const anchors = [...(oldSet ?? [])];
		const anchor = anchors.length ? Math.min(...anchors) : oldJsprops.length ? oldJsprops[0].index : endIndex;
		for (const index of anchors) removeEntryLine(index);
		for (const js of oldJsprops) removeEntryLine(js.index);
		if (newVal === undefined) continue;
		if (top === "name" && (newVal === undefined || newVal === null)) {
			// A removed name still leaves a valid vCard: empty FN and N stay.
			insertAt(anchor, [buildLine("FN", "", [], { eol }), buildRawLine("N", ";;;;", [], { eol })]);
			continue;
		}
		const sourceMap = old.entrySources.get(top);
		const result = propertyLines(top, newVal, version, eol, usedGroups, sourceMap, entries.map((entry) => entry.line ?? undefined) as VCardLine[]);
		if (anchors.length || oldJsprops.length) insertAt(anchor, result.lines);
		else endLines.push(...result.lines);
	}

	// vCardProps is diffed per entry so unchanged unknown lines stay byte for byte.
	const oldProps = old.rawProps.slice();
	const newPropsRaw = newCard.vCardProps;
	const newProps = Array.isArray(newPropsRaw) ? newPropsRaw : [];
	if (!deepEqual(old.card.vCardProps, Array.isArray(newPropsRaw) ? newPropsRaw : undefined) && !(old.card.vCardProps === undefined && !Array.isArray(newPropsRaw))) {
		const remaining = newProps.map((prop) => ({ prop, used: false }));
		const removedIndices: number[] = [];
		for (const item of oldProps) {
			const match = remaining.find((candidate) => !candidate.used && deepEqual(candidate.prop, item.prop));
			if (match) match.used = true;
			else removedIndices.push(item.index);
		}
		const added = remaining.filter((candidate) => !candidate.used).map((candidate) => jCardToLine(candidate.prop as [string, Record<string, unknown>, string, unknown], eol));
		const firstRemoved = removedIndices.length ? Math.min(...removedIndices) : endIndex;
		for (const index of removedIndices) removeEntryLine(index);
		if (added.length) {
			if (removedIndices.length) insertAt(firstRemoved, added);
			else endLines.push(...added);
		}
	}

	let body = "";
	for (let index = 0; index < entries.length; index++) {
		if (index === endIndex && endLines.length) body += endLines.join("");
		const extra = before.get(index);
		if (extra) body += extra.join("");
		if (removed.has(index)) continue;
		body += entries[index].raw;
	}
	if (endIndex === entries.length && endLines.length) body += endLines.join("");
	return body;
}

/** Builds a new 3.0 vCard for a ContactCard created over JMAP. */
export function encodeNewCard(card: JsContactCard, uid: string): string {
	const eol = "\r\n";
	const usedGroups = new Set<string>();
	const lines: string[] = [buildLine("BEGIN", "VCARD", [], { eol }), buildLine("VERSION", "3.0", [], { eol }), buildLine("UID", uid, [], { eol })];
	const name = isObject(card.name) ? card.name : undefined;
	let nameWritten = false;
	if (name) {
		const ctx: EncodeContext = { version: "3.0", eol, usedGroups: new Set(usedGroups) };
		const native = encodeName(name, ctx);
		if (native) {
			lines.push(...native);
			if (!nativeIsExact("name", name, native, "3.0")) lines.push(jspropLine("3.0", "/name", name, eol));
			nameWritten = true;
		}
	}
	if (!nameWritten) {
		const emails = isObject(card.emails) ? Object.values(card.emails).filter(isObject) : [];
		const fallbackEmail = emails.map((entry) => entry.address).find((address): address is string => typeof address === "string" && address !== "");
		const display = fallbackEmail ?? uid;
		lines.push(buildLine("FN", display, [], { eol }), buildRawLine("N", ";;;;", [], { eol }));
	}
	const keys = [...CANONICAL_ORDER, ...Object.keys(card).filter((key) => !CANONICAL_ORDER.includes(key))];
	const seen = new Set<string>();
	for (const top of keys) {
		if (seen.has(top) || SERVER_FIELDS.has(top) || top === "uid" || top === "name" || top === "vCardProps") continue;
		seen.add(top);
		const value = card[top];
		if (value === undefined) continue;
		const result = propertyLines(top, value, "3.0", eol, usedGroups);
		lines.push(...result.lines);
	}
	if (Array.isArray(card.vCardProps)) {
		for (const prop of card.vCardProps) {
			if (Array.isArray(prop) && prop.length === 4) lines.push(jCardToLine(prop as [string, Record<string, unknown>, string, unknown], eol));
		}
	}
	lines.push(buildLine("END", "VCARD", [], { eol }));
	return lines.join("");
}

export { encodeBase64, extraParamValues, mediaTypeOfDataUri, parsePartialDate, consumeTypes, PHONE_TYPE_BY_FEATURE, ADDRESS_FIELD_KINDS };
