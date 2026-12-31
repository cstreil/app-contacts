import type { VCardLine, VCardParam } from "./types";

/**
 * Low-level vCard line handling for the JMAP codec. A card is a list of logical content lines whose raw
 * bytes (folds, line endings, groups, parameters) are kept, so a write can replace only the lines of the
 * properties it changed and return every other line exactly as it came.
 */

/** One logical line: `raw` is the physical bytes including terminators, `text` the unfolded line. */
export function splitEntries(body: string): { raw: string; text: string; eol: string }[] {
	const entries: { raw: string; text: string; eol: string }[] = [];
	for (let start = 0; start < body.length; ) {
		let end = body.indexOf("\n", start);
		end = end < 0 ? body.length : end + 1;
		const physical = body.slice(start, end);
		const content = physical.endsWith("\r\n") ? physical.slice(0, -2) : physical.endsWith("\n") ? physical.slice(0, -1) : physical;
		start = end;
		const eol = physical.endsWith("\r\n") ? "\r\n" : physical.endsWith("\n") ? "\n" : "";
		const last = entries[entries.length - 1];
		if (last && (content[0] === " " || content[0] === "\t")) {
			last.raw += physical;
			last.text += content.slice(1);
			// A continuation resets the terminator of the entry to this physical line's own end.
			last.eol = eol;
		} else entries.push({ raw: physical, text: content, eol });
	}
	return entries;
}

/** First colon outside a double-quoted parameter value. */
function colonOf(text: string): number {
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === '"') quoted = !quoted;
		else if (text[i] === ":" && !quoted) return i;
	}
	return -1;
}

const unquote = (value: string) => (value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1).replace(/\\"/g, '"') : value);

function splitOutsideQuotes(value: string, separator: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quoted = false;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (char === '"') {
			quoted = !quoted;
			current += char;
		} else if (char === separator && !quoted) {
			parts.push(current);
			current = "";
		} else current += char;
	}
	parts.push(current);
	return parts;
}

/** Parses one property line (already unfolded). Returns null for lines without a valid `name:value`. */
export function parseVCardLine(entry: { raw: string; text: string; eol: string }): VCardLine | null {
	const colon = colonOf(entry.text);
	if (colon < 1) return null;
	const head = entry.text.slice(0, colon);
	const [rawName, ...rawParams] = splitOutsideQuotes(head, ";");
	const dot = rawName.indexOf(".");
	const group = dot > 0 ? rawName.slice(0, dot) : "";
	const name = (dot >= 0 ? rawName.slice(dot + 1) : rawName).trim().toUpperCase();
	if (!/^[A-Z0-9-]+$/.test(name)) return null;
	if (group && !/^[A-Za-z0-9-]+$/.test(group)) return null;
	const params: VCardParam[] = [];
	for (const raw of rawParams) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const eq = trimmed.indexOf("=");
		if (eq > 0) {
			const rawNameParam = trimmed.slice(0, eq).trim();
			const rawValue = trimmed.slice(eq + 1);
			const parsedValues = splitOutsideQuotes(rawValue, ",").map((part) => unquote(part.trim()));
			const values = rawNameParam.toUpperCase() === "TYPE" ? parsedValues.flatMap((part) => part.split(",").map((item) => item.trim()).filter(Boolean)) : parsedValues;
			params.push({ name: rawNameParam.toUpperCase(), rawName: rawNameParam, rawValue, values });
		} else {
			// vCard 2.1/3.0 shorthand: a bare value is a TYPE.
			params.push({ name: "TYPE", rawName: "TYPE", rawValue: trimmed, values: splitOutsideQuotes(trimmed, ",").map((part) => unquote(part.trim())) });
		}
	}
	return { raw: entry.raw, text: entry.text, eol: entry.eol, group, name, params, value: entry.text.slice(colon + 1) };
}

/** All content lines of a body; lines that do not parse are kept as raw pseudo-lines with a null name? They are dropped from the model and stay fixed. */
export function parseVCardLines(body: string): { lines: VCardLine[]; all: { raw: string; text: string; eol: string }[] } {
	const all = splitEntries(body);
	const lines: VCardLine[] = [];
	for (const entry of all) {
		const line = parseVCardLine(entry);
		if (line) lines.push(line);
	}
	return { lines, all };
}

export const paramsNamed = (line: VCardLine, name: string): VCardParam[] => line.params.filter((param) => param.name === name.toUpperCase());
export const firstParam = (line: VCardLine, name: string): string | undefined => paramsNamed(line, name)[0]?.values[0];

/** All values of a repeated or comma-separated parameter (TYPE, PREF, ...). */
export function paramValues(line: VCardLine, name: string): string[] {
	const out: string[] = [];
	for (const param of paramsNamed(line, name)) for (const value of param.values) if (value !== "") out.push(value);
	return out;
}

export function hasParam(line: VCardLine, name: string): boolean {
	return paramsNamed(line, name).length > 0;
}

/** Decodes quoted-printable bytes for vCard 2.1 imports, using the declared charset (UTF-8 when absent). */
function decodeQuotedPrintable(value: string, charset: string | undefined): string {
	const bytes: number[] = [];
	const encoder = new TextEncoder();
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (char === "=" && i + 2 < value.length && /^[0-9a-fA-F]{2}$/.test(value.slice(i + 1, i + 3))) {
			bytes.push(Number.parseInt(value.slice(i + 1, i + 3), 16));
			i += 2;
		} else bytes.push(...encoder.encode(char));
	}
	try {
		return new TextDecoder(charset?.trim() || "utf-8").decode(new Uint8Array(bytes));
	} catch {
		return new TextDecoder().decode(new Uint8Array(bytes));
	}
}

const isQuotedPrintable = (line: VCardLine) =>
	paramValues(line, "ENCODING").some((value) => value.toUpperCase() === "QUOTED-PRINTABLE") || paramValues(line, "TYPE").some((value) => value.toUpperCase() === "QUOTED-PRINTABLE");

/** Unescapes vCard TEXT escapes (RFC 6350 section 3.4). */
export function unescapeText(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (char === "\\" && i + 1 < value.length) {
			const next = value[++i];
			if (next === "n" || next === "N") out += "\n";
			else if (next === "\\" || next === "," || next === ";") out += next;
			else out += `\\${next}`;
		} else out += char;
	}
	return out;
}

/** The value as text: quoted-printable decoded when declared, then TEXT escapes resolved. */
export function lineText(line: VCardLine): string {
	const decoded = isQuotedPrintable(line) ? decodeQuotedPrintable(line.value, firstParam(line, "CHARSET")) : line.value;
	return unescapeText(decoded);
}

/** The raw value after quoted-printable decoding when declared (still vCard-escaped). */
export function rawDecodedValue(line: VCardLine): string {
	return isQuotedPrintable(line) ? decodeQuotedPrintable(line.value, firstParam(line, "CHARSET")) : line.value;
}

/** Splits raw text on unescaped separators, keeping escape sequences intact. */
export function splitEscaped(value: string, separator: string): string[] {
	const parts: string[] = [];
	let current = "";
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (char === "\\" && i + 1 < value.length) current += char + value[++i];
		else if (char === separator) {
			parts.push(current);
			current = "";
		} else current += char;
	}
	parts.push(current);
	return parts;
}

/** Splits a structured value on an unescaped separator and unescapes each part; quoted-printable applies first. */
export function structuredValues(line: VCardLine, separator = ";"): string[] {
	return splitEscaped(rawDecodedValue(line), separator).map(unescapeText);
}

/** Splits a structured value whose components are comma-separated lists (N, ADR). */
export function structuredListValues(line: VCardLine, separator = ";"): string[][] {
	return splitEscaped(rawDecodedValue(line), separator).map((field) => splitEscaped(field, ",").map(unescapeText));
}

/** TEXT escaping (RFC 6350 section 3.4); controls that could break a line are removed. */
export function escapeText(value: string): string {
	return value
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
		.replace(/\\/g, "\\\\")
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "")
		.replace(/;/g, "\\;")
		.replace(/,/g, "\\,");
}

/** A parameter value quoted per RFC 6350 when it holds a colon, semicolon, comma, quote or leading/trailing space. */
export function escapeParam(value: string): string {
	const clean = value.replace(/\r\n?|\n/g, "\\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
	if (/[:;,"\\]/.test(clean) || /^\s|\s$/.test(clean)) return `"${clean.replace(/"/g, '\\"')}"`;
	return clean;
}

/** Quoted parameter content: no raw control characters or line breaks can enter a content line. */
export function escapeQuotedParam(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/"/g, '\\"');
}

const safeGroup = (group: string | undefined): string => (group && /^[A-Za-z0-9-]+$/.test(group) ? group : "");

/** One content line cut into physical lines of at most 75 octets (RFC 6350 section 3.2); a UTF-8 character is never split. */
export function foldLine(line: string, eol = "\r\n"): string {
	let out = "";
	let used = 0;
	for (const char of line) {
		const cp = char.codePointAt(0)!;
		const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
		if (used + size > 75) {
			out += `${eol} `;
			used = 1;
		}
		out += char;
		used += size;
	}
	return out;
}

export type OutParam = { name: string; values: string[] };

/** Builds `group.NAME;PARAM=value;...:value` (folded, with the given line ending). */
export function buildLine(name: string, value: string, params: OutParam[] = [], options: { group?: string; eol?: string; rawValue?: boolean } = {}): string {
	const eol = options.eol ?? "\r\n";
	const group = safeGroup(options.group);
	const head: string[] = [`${group ? `${group}.` : ""}${name}`];
	for (const param of params) {
		if (!param.values.length) continue;
		const paramName = /^[A-Za-z0-9-]+$/.test(param.name) ? param.name.toUpperCase() : "";
		if (!paramName) continue;
		if (paramName === "JSPTR" || paramName === "X-JSPTR") {
			head.push(`${paramName}="${escapeQuotedParam(param.values[0])}"`);
			continue;
		}
		if (paramName === "SORT-AS" || paramName === "JSCOMPS") {
			head.push(`${paramName}="${escapeQuotedParam(param.values.join(","))}"`);
			continue;
		}
		head.push(`${paramName}=${param.values.map(escapeParam).join(",")}`);
	}
	const logical = `${head.join(";")}:${options.rawValue ? value : escapeText(value)}`;
	return `${foldLine(logical, eol)}${eol}`;
}

/** Builds a line from already-escaped structured parts (no extra escaping). */
export function buildRawLine(name: string, rawValue: string, params: OutParam[] = [], options: { group?: string; eol?: string } = {}): string {
	return buildLine(name, rawValue, params, { ...options, rawValue: true });
}

/** Lower-case parameter map of a line, for JSContact `vCardParams`; consumed names are left out. */
export function extraParams(line: VCardLine, consumed: string[]): Record<string, string | string[]> | undefined {
	const skip = new Set(consumed.map((name) => name.toUpperCase()));
	const out: Record<string, string | string[]> = {};
	for (const param of line.params) {
		if (skip.has(param.name)) continue;
		const key = param.name.toLowerCase();
		const values = param.values;
		const value = values.length <= 1 ? (values[0] ?? "") : values;
		const existing = out[key];
		if (existing === undefined) out[key] = value;
		else {
			const previous = Array.isArray(existing) ? existing : [existing];
			out[key] = [...previous, ...(Array.isArray(value) ? value : [value])];
		}
	}
	return Object.keys(out).length ? out : undefined;
}

/** Converts a line to a jCard property (`[name, params, type, value]`) for `vCardProps`. */
export function lineToJCard(line: VCardLine): [string, Record<string, string | string[]>, string, string] {
	const params: Record<string, string | string[]> = {};
	for (const param of line.params) {
		if (param.name === "VALUE" && param.values.length === 1) continue;
		const key = param.name.toLowerCase();
		const value = param.values.length <= 1 ? param.values[0] ?? "" : param.values;
		const existing = params[key];
		if (existing === undefined) params[key] = value;
		else params[key] = [...(Array.isArray(existing) ? existing : [existing]), ...(Array.isArray(value) ? value : [value])];
	}
	if (line.group) params.group = line.group;
	const valueParam = firstParam(line, "VALUE");
	const type = valueParam ? valueParam.toLowerCase() : "text";
	return [line.name.toLowerCase(), params, type, lineText(line)];
}

export function validJCardProp(value: unknown): value is [string, Record<string, unknown>, string, unknown] {
	if (!Array.isArray(value) || value.length !== 4) return false;
	const [name, params, type, propValue] = value;
	if (typeof name !== "string" || !/^[a-z0-9-]+$/.test(name)) return false;
	if (!params || typeof params !== "object" || Array.isArray(params)) return false;
	for (const [key, paramValue] of Object.entries(params)) {
		if (!/^[a-z0-9-]+$/.test(key)) return false;
		if (typeof paramValue === "string") {
			if (/[\u0000-\u001f\u007f]/.test(paramValue)) return false;
			if (key === "group" && !/^[A-Za-z0-9-]+$/.test(paramValue)) return false;
			continue;
		}
		if (Array.isArray(paramValue) && paramValue.every((item) => typeof item === "string" && !/[\u0000-\u001f\u007f]/.test(item))) continue;
		return false;
	}
	if (typeof type !== "string" || !/^[a-z0-9-]+$/.test(type)) return false;
	if (typeof propValue === "string") return true;
	if (Array.isArray(propValue) && propValue.every((item) => typeof item === "string" || (Array.isArray(item) && item.every((part) => typeof part === "string")))) return true;
	return false;
}

/** Builds a vCard line from a jCard property (used for new `vCardProps` entries). */
export function jCardToLine(prop: [string, Record<string, unknown>, string, unknown], eol = "\r\n"): string {
	const [name, params, type, value] = prop;
	const outParams: OutParam[] = [];
	let group: string | undefined;
	for (const [key, raw] of Object.entries(params)) {
		if (key === "group" && typeof raw === "string") {
			if (/^[A-Za-z0-9-]+$/.test(raw)) group = raw;
			continue;
		}
		const values = (Array.isArray(raw) ? raw : [raw]).filter((item): item is string => typeof item === "string");
		if (values.length) outParams.push({ name: key.toUpperCase(), values });
	}
	if (type !== "text" && type !== "unknown") outParams.push({ name: "VALUE", values: [type] });
	const parts = Array.isArray(value) ? value : [value];
	const encoded = parts
		.map((part) => (Array.isArray(part) ? part.map((item) => escapeText(String(item))).join(",") : escapeText(String(part))))
		.join(";");
	return buildRawLine(name.toUpperCase(), encoded, outParams, { group, eol });
}

export const escapePointerToken = (token: string) => token.replace(/~/g, "~0").replace(/\//g, "~1");
export const unescapePointerToken = (token: string) => token.replace(/~1/g, "/").replace(/~0/g, "~");

/** Splits `/a/b~1c` into `["a", "b/c"]`; null for an invalid pointer (must start with `/` or be empty). */
export function splitPointer(pointer: string): string[] | null {
	if (pointer === "") return [];
	if (!pointer.startsWith("/")) return null;
	const tokens = pointer.slice(1).split("/");
	if (tokens.some((token) => /~(?![01])/.test(token))) return null;
	return tokens.map(unescapePointerToken);
}

export const pointerOf = (tokens: string[]) => tokens.map((token) => `/${escapePointerToken(token)}`).join("");

/** Builds the `X-JSPROP;X-JSPTR` (3.0) or `JSPROP;JSPTR` (4.0) line with compact JSON TEXT-escaped and folded. */
export function jspropLine(version: "3.0" | "4.0", pointer: string, value: unknown, eol = "\r\n"): string {
	const name = version === "3.0" ? "X-JSPROP" : "JSPROP";
	const param = version === "3.0" ? "X-JSPTR" : "JSPTR";
	let json: string;
	try {
		json = JSON.stringify(value);
	} catch {
		json = "null";
	}
	return buildLine(name, json, [{ name: param, values: [pointer] }], { eol });
}

/** Reads a JSPROP/X-JSPROP line: pointer and parsed JSON, or null when malformed. */
export function parseJspropLine(line: VCardLine): { ptr: string; value: unknown } | null {
	if (line.name !== "JSPROP" && line.name !== "X-JSPROP") return null;
	const rawPtr = firstParam(line, "JSPTR") ?? firstParam(line, "X-JSPTR");
	if (!rawPtr) return null;
	try {
		const value: unknown = JSON.parse(lineText(line));
		return { ptr: rawPtr, value };
	} catch {
		return null;
	}
}

/** Deep equality of JSON values (object key order ignored). */
export function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((item, index) => deepEqual(item, b[index]));
	}
	const ao = a as Record<string, unknown>;
	const bo = b as Record<string, unknown>;
	const ak = Object.keys(ao);
	const bk = Object.keys(bo);
	if (ak.length !== bk.length) return false;
	return ak.every((key) => Object.hasOwn(bo, key) && deepEqual(ao[key], bo[key]));
}

/** Deep clone of JSON data. */
export function cloneJson<T>(value: T): T {
	return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** Deterministic JSON string (object keys sorted), for comparisons and hashing. */
export function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	const obj = value as Record<string, unknown>;
	return `{${Object.keys(obj)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableJson(obj[key])}`)
		.join(",")}}`;
}
