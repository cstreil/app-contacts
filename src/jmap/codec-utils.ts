import { escapeParam, type OutParam } from "./codec-lines";

/** Shared vocabularies and small helpers of the vCard conversion. Static lookups are records, dynamic sets are sets. */

export const KIND_VALUES: Record<string, true> = { individual: true, group: true, org: true, location: true, device: true, application: true };
export const PHONE_FEATURE_TYPES: Record<string, string> = {
	cell: "mobile", mobile: "mobile", voice: "voice", text: "text", video: "video", "main-number": "main-number",
	textphone: "textphone", fax: "fax", pager: "pager",
};
export const PHONE_TYPE_BY_FEATURE: Record<string, string> = { mobile: "cell", voice: "voice", text: "text", video: "video", "main-number": "main-number", textphone: "textphone", fax: "fax", pager: "pager" };
export const RELATION_TYPES: Record<string, true> = {
	acquaintance: true, agent: true, child: true, "co-resident": true, "co-worker": true, colleague: true, contact: true, crush: true, date: true,
	emergency: true, friend: true, kin: true, me: true, met: true, muse: true, neighbor: true, parent: true, sibling: true, spouse: true, sweetheart: true,
};
export const CONTEXT_TYPES: Record<string, string> = { private: "home", work: "work" };
export const TYPE_CONTEXTS: Record<string, string> = { home: "private", work: "work" };
export const NAME_FIELD_KINDS = ["surname", "given", "given2", "title", "credential", "surname2", "generation"] as const;
export const ADDRESS_FIELD_KINDS = [
	"postOfficeBox", "apartment", "name", "locality", "region", "postcode", "country", "room", "apartment", "floor", "number", "name",
	"building", "block", "subdistrict", "district", "landmark", "direction",
] as const;
export const APPLIED_TYPES = new Set(["type", "pref", "prop-id", "group"]);
export const NOISE_TYPES: Record<string, true> = { internet: true, pref: true };

export const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export const isString = (value: unknown): value is string => typeof value === "string";

export const validIdPattern = /^[A-Za-z0-9_-]{1,255}$/;

/** Contexts / features from TYPE values; returns the values that did not map. */
export function consumeTypes(types: string[], features: boolean): { contexts: Record<string, true>; featureFlags: Record<string, true>; leftover: string[]; prefType: boolean } {
	const contexts: Record<string, true> = {};
	const featureFlags: Record<string, true> = {};
	const leftover: string[] = [];
	let prefType = false;
	for (const raw of types) {
		const value = raw.trim();
		if (!value) continue;
		const lower = value.toLowerCase();
		if (lower === "internet") continue;
		if (lower === "pref") { prefType = true; continue; }
		if (TYPE_CONTEXTS[lower]) { contexts[TYPE_CONTEXTS[lower]] = true; continue; }
		if (lower === "billing" || lower === "delivery") { contexts[lower] = true; continue; }
		if (features && PHONE_FEATURE_TYPES[lower]) { featureFlags[PHONE_FEATURE_TYPES[lower]] = true; continue; }
		leftover.push(value);
	}
	return { contexts, featureFlags, leftover, prefType };
}

export function typeValues(from: { contexts?: unknown; features?: unknown }): string[] {
	const values: string[] = [];
	if (isObject(from.contexts)) {
		for (const key of Object.keys(from.contexts)) values.push(CONTEXT_TYPES[key] ?? key);
	}
	if (isObject(from.features)) {
		for (const key of Object.keys(from.features)) values.push(PHONE_TYPE_BY_FEATURE[key] ?? key);
	}
	return values;
}

export function extraParamValues(value: Record<string, unknown>, name: string): string[] {
	if (!isObject(value.vCardParams)) return [];
	const raw = value.vCardParams[name];
	if (typeof raw === "string") return [raw];
	if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
	return [];
}

/** Standard parameters plus the object's vCardParams; a `type` entry in vCardParams extends TYPE. */
export function mergeParams(standard: OutParam[], value: Record<string, unknown>): OutParam[] {
	const out = standard.filter((param) => param.values.length > 0).map((param) => ({ name: param.name, values: [...param.values] }));
	const extra = value.vCardParams;
	if (!isObject(extra)) return out;
	for (const [key, raw] of Object.entries(extra)) {
		if (key === "group") continue;
		const values = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
		if (!values.length) continue;
		const upper = key.toUpperCase();
		if (out.some((param) => param.name === upper)) continue;
		out.push({ name: upper, values });
	}
	return out;
}

/** TYPE param values with `types` and a vCardParams.type extension merged without duplicates. */
export function typeParam(values: string[], value: Record<string, unknown>): OutParam[] {
	const all = [...new Set([...values, ...extraParamValues(value, "type")])];
	return all.length ? [{ name: "TYPE", values: all }] : [];
}

export function groupOf(value: Record<string, unknown>, oldGroup: string | undefined, usedGroups: Set<string>, labelPresent: boolean): string | undefined {
	if (oldGroup && /^[A-Za-z0-9-]+$/.test(oldGroup)) return oldGroup;
	const fromParams = value.vCardParams;
	if (isObject(fromParams) && typeof fromParams.group === "string" && /^[A-Za-z0-9-]+$/.test(fromParams.group)) return fromParams.group;
	if (!labelPresent) return undefined;
	for (let n = 1; n < 100_000; n++) {
		const candidate = `item${n}`;
		if (!usedGroups.has(candidate)) {
			usedGroups.add(candidate);
			return candidate;
		}
	}
	return undefined;
}

export const escapeGroupName = (group: string) => group.replace(/[^A-Za-z0-9-]/g, "");
export const isValidParamName = (name: string) => /^[A-Za-z0-9-]+$/.test(name);
export const escapeParamList = (values: string[]) => values.map(escapeParam).join(",");

/** Parses a vCard UTC timestamp (basic or extended form) into the JSContact UTCDateTime form, or null. */
export function parseUtcTimestamp(text: string): string | null {
	const match = /^(\d{4})-?(\d{2})-?(\d{2})T(\d{2}):?(\d{2}):?(\d{2})Z$/.exec(text.trim());
	if (!match) return null;
	const [, y, mo, d, h, mi, s] = match;
	const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)));
	if (Number.isNaN(date.getTime()) || date.getUTCFullYear() !== Number(y) || date.getUTCMonth() !== Number(mo) - 1 || date.getUTCDate() !== Number(d)) return null;
	if (date.getUTCHours() !== Number(h) || date.getUTCMinutes() !== Number(mi) || date.getUTCSeconds() !== Number(s)) return null;
	return `${y}-${mo}-${d}T${h}:${mi}:${s}Z`;
}

export const formatUtcTimestamp = (iso: string): string | null => {
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(iso);
	return match ? `${match[1]}${match[2]}${match[3]}T${match[4]}${match[5]}${match[6]}Z` : null;
};

export function parsePartialDate(text: string): unknown | null {
	const value = text.trim();
	const timestamp = /^(\d{4})-?(\d{2})-?(\d{2})T(\d{2}):?(\d{2}):?(\d{2})Z$/.exec(value);
	if (timestamp) {
		const utc = parseUtcTimestamp(value);
		return utc ? { "@type": "Timestamp", utc } : null;
	}
	const basic = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(value);
	if (basic) {
		const year = Number(basic[1]);
		const month = Number(basic[2]);
		const day = Number(basic[3]);
		const date = new Date(Date.UTC(year, month - 1, day));
		if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
		return { year, month, day };
	}
	const noYear = /^--?(\d{2})-?(\d{2})$/.exec(value);
	if (noYear) {
		const month = Number(noYear[1]);
		const day = Number(noYear[2]);
		if (month < 1 || month > 12 || day < 1 || day > 31) return null;
		return { month, day };
	}
	const yearMonth = /^(\d{4})-?(\d{2})$/.exec(value);
	if (yearMonth) {
		const year = Number(yearMonth[1]);
		const month = Number(yearMonth[2]);
		if (month < 1 || month > 12) return null;
		return { year, month };
	}
	const yearOnly = /^(\d{4})$/.exec(value);
	if (yearOnly) return { year: Number(yearOnly[1]) };
	return null;
}

export function formatPartialDate(date: Record<string, unknown>): { value: string; extended: boolean } | null {
	if (date["@type"] === "Timestamp" || typeof date.utc === "string") {
		const formatted = formatUtcTimestamp(date.utc as string);
		return formatted ? { value: formatted, extended: false } : null;
	}
	const year = typeof date.year === "number" ? date.year : undefined;
	const month = typeof date.month === "number" ? date.month : undefined;
	const day = typeof date.day === "number" ? date.day : undefined;
	if (year !== undefined && month !== undefined && day !== undefined) {
		return { value: `${String(year).padStart(4, "0")}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}`, extended: false };
	}
	if (year !== undefined && month !== undefined) return { value: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`, extended: false };
	if (year !== undefined) return { value: String(year).padStart(4, "0"), extended: false };
	if (month !== undefined && day !== undefined) return { value: `--${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}`, extended: false };
	return null;
}

/** Splits a SORT-AS parameter raw value into its comma-separated sort strings (supports quoted segments). */
export function splitSortAs(values: string[]): string[] {
	const out: string[] = [];
	for (const raw of values) {
		for (const part of raw.split(",")) out.push(part.trim());
	}
	return out;
}

export const isUriValue = (value: string) => /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value);
export const isDataUri = (value: string) => /^data:/i.test(value);

export function mimeFromImageType(type: string | undefined): string | undefined {
	if (!type) return undefined;
	const lower = type.trim().toLowerCase();
	if (lower.includes("/")) return lower;
	if (lower === "jpeg" || lower === "jpg") return "image/jpeg";
	if (lower === "png") return "image/png";
	if (lower === "gif") return "image/gif";
	if (lower === "webp") return "image/webp";
	return undefined;
}

export function mediaTypeOfDataUri(uri: string): string | undefined {
	const match = /^data:([^;,]+)[;,]?/i.exec(uri);
	return match ? match[1].toLowerCase() : undefined;
}

/** Base64 decodes a data URI (bounded) and returns its bytes and type, or null. */
export function decodeDataUri(uri: string, maxBytes = 1_048_576): { bytes: Uint8Array; mime: string } | null {
	const match = /^data:([^;,]+)(;[^,]*)?,(.*)$/is.exec(uri);
	if (!match) return null;
	const mime = match[1].toLowerCase();
	const params = match[2] ?? "";
	const payload = match[3] ?? "";
	if (!/;base64/i.test(params)) return null;
	const cleaned = payload.replace(/\s+/g, "");
	if (cleaned.length > Math.ceil((maxBytes * 4) / 3) + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) return null;
	let binary: string;
	try {
		binary = atob(cleaned);
	} catch {
		return null;
	}
	if (binary.length > maxBytes) return null;
	return { bytes: Uint8Array.from(binary, (char) => char.charCodeAt(0)), mime };
}

export function encodeBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}
