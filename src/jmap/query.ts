import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { davCards } from "@mailflare/plugin-sdk/host/db/schema";
import { addressBookCollectionId as collectionFor } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { decodeCard } from "./card-decode";
import { contactsStateToken } from "./state";
import { addressBookId, seedOnRead } from "./address-book";
import { CONTACTS_LIMITS } from "./types";

type FilterNode =
	| { kind: "operator"; operator: "AND" | "OR" | "NOT"; conditions: FilterNode[] }
	| { kind: "condition"; condition: Condition };

type Condition = {
	inAddressBook?: string;
	uid?: string;
	kind?: string;
	hasMember?: string;
	createdBefore?: number;
	createdAfter?: number;
	updatedBefore?: number;
	updatedAfter?: number;
	text?: string;
	name?: string;
	"name/given"?: string;
	"name/surname"?: string;
	"name/surname2"?: string;
	nickname?: string;
	organization?: string;
	email?: string;
	phone?: string;
	onlineService?: string;
	address?: string;
	note?: string;
};

type QueryRow = {
	id: string;
	uid: string;
	fn: string;
	emails: string;
	body: string;
	size: number;
	createdAt: Date;
	updatedAt: Date;
};

type MetaRow = { id: string; uid: string; fn: string; emails: string; size: number; createdAt: Date; updatedAt: Date };

type QueryComparator = { property: string; isAscending: boolean; collation: string };

const CONDITION_KEYS = new Set([
	"inAddressBook", "uid", "kind", "hasMember", "createdBefore", "createdAfter", "updatedBefore", "updatedAfter", "text", "name",
	"name/given", "name/surname", "name/surname2", "nickname", "organization", "email", "phone", "onlineService", "address", "note",
]);
const SORT_PROPERTIES = new Set(["created", "updated", "name/given", "name/surname", "name/surname2"]);
const COLLATIONS = new Set(["i;ascii-casemap", "i;unicode-casemap"]);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function parseDateCondition(value: unknown, key: string): number | string {
	if (typeof value !== "string" || !DATE_PATTERN.test(value)) return `${key} must be a UTC date-time`;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : `${key} must be a UTC date-time`;
}

function validateCondition(input: Record<string, unknown>): { ok: true; condition: Condition } | { ok: false; error: Record<string, unknown> } {
	const condition: Condition = {};
	for (const [key, value] of Object.entries(input)) {
		if (!CONDITION_KEYS.has(key)) return { ok: false, error: { type: "unsupportedFilter", description: `Unsupported filter condition: ${key}` } };
		if (key === "createdBefore" || key === "createdAfter" || key === "updatedBefore" || key === "updatedAfter") {
			const parsed = parseDateCondition(value, key);
			if (typeof parsed === "string") return { ok: false, error: { type: "invalidArguments", description: parsed } };
			(condition as Record<string, unknown>)[key] = parsed;
			continue;
		}
		if (typeof value !== "string") return { ok: false, error: { type: "invalidArguments", description: `${key} must be a string` } };
		(condition as Record<string, unknown>)[key] = value;
	}
	return { ok: true, condition };
}

function parseFilter(input: unknown): { ok: true; filter: FilterNode | null } | { ok: false; error: Record<string, unknown> } {
	if (input === undefined || input === null) return { ok: true, filter: null };
	if (!isObject(input)) return { ok: false, error: { type: "invalidArguments", description: "filter must be an object" } };
	if (Object.hasOwn(input, "operator")) {
		const unknown = Object.keys(input).filter((key) => key !== "operator" && key !== "conditions");
		if (unknown.length) return { ok: false, error: { type: "unsupportedFilter", description: `Unsupported filter key: ${unknown[0]}` } };
		const operator = input.operator;
		if (operator !== "AND" && operator !== "OR" && operator !== "NOT") return { ok: false, error: { type: "invalidArguments", description: "Unknown filter operator" } };
		if (!Array.isArray(input.conditions)) return { ok: false, error: { type: "invalidArguments", description: "conditions must be an array" } };
		if (input.conditions.length === 0) return { ok: false, error: { type: "invalidArguments", description: "conditions must not be empty" } };
		if (operator === "NOT" && input.conditions.length !== 1) return { ok: false, error: { type: "invalidArguments", description: "NOT takes exactly one condition" } };
		const conditions: FilterNode[] = [];
		for (const child of input.conditions) {
			const parsed = parseFilter(child);
			if (!parsed.ok) return parsed;
			if (parsed.filter) conditions.push(parsed.filter);
		}
		return { ok: true, filter: { kind: "operator", operator, conditions } };
	}
	const condition = validateCondition(input);
	if (!condition.ok) return condition;
	return { ok: true, filter: { kind: "condition", condition: condition.condition } };
}

function parseSort(input: unknown): { ok: true; comparators: QueryComparator[]; needsBody: boolean } | { ok: false; error: Record<string, unknown> } {
	if (input === undefined || input === null) return { ok: true, comparators: [{ property: "created", isAscending: true, collation: "i;unicode-casemap" }], needsBody: false };
	if (!Array.isArray(input)) return { ok: false, error: { type: "invalidArguments", description: "sort must be an array of comparators" } };
	const comparators: QueryComparator[] = [];
	let needsBody = false;
	for (const item of input) {
		if (!isObject(item) || typeof item.property !== "string") return { ok: false, error: { type: "invalidArguments", description: "Each comparator needs a property" } };
		if (!SORT_PROPERTIES.has(item.property)) return { ok: false, error: { type: "unsupportedSort", description: `Unsupported sort property: ${item.property}` } };
		const collation = item.collation === undefined || item.collation === null ? "i;unicode-casemap" : item.collation;
		if (typeof collation !== "string" || !COLLATIONS.has(collation)) return { ok: false, error: { type: "unsupportedSort", description: `Unsupported collation: ${String(item.collation)}` } };
		if (item.isAscending !== undefined && typeof item.isAscending !== "boolean") return { ok: false, error: { type: "invalidArguments", description: "isAscending must be a boolean" } };
		if (item.property !== "created" && item.property !== "updated") needsBody = true;
		comparators.push({ property: item.property, isAscending: item.isAscending !== false, collation });
	}
	if (!comparators.length) comparators.push({ property: "created", isAscending: true, collation: "i;unicode-casemap" });
	return { ok: true, comparators, needsBody };
}

function filterNeedsBody(filter: FilterNode | null): boolean {
	if (!filter) return false;
	if (filter.kind === "operator") return filter.conditions.some(filterNeedsBody);
	const keys = Object.keys(filter.condition).filter((key) => filter.condition[key as keyof Condition] !== undefined);
	return keys.some((key) => !["inAddressBook", "uid", "createdBefore", "createdAfter", "updatedBefore", "updatedAfter"].includes(key));
}

type Term = { text: string; phrase: boolean };

function queryTerms(query: string): Term[] {
	const terms: Term[] = [];
	let current = "";
	let quoted = false;
	let quoteChar = "";
	let wasQuoted = false;
	const push = () => {
		if (!current) return;
		terms.push({ text: current.replace(/\s+/g, " ").trim().toLowerCase(), phrase: wasQuoted });
		current = "";
		wasQuoted = false;
	};
	for (let i = 0; i < query.length; i++) {
		const char = query[i];
		if (char === "\\" && i + 1 < query.length && (query[i + 1] === '"' || query[i + 1] === "'" || query[i + 1] === "\\")) {
			current += query[++i];
			continue;
		}
		if (quoted) {
			if (char === quoteChar) {
				quoted = false;
				push();
			} else current += char;
			continue;
		}
		if (char === '"' || char === "'") {
			push();
			quoted = true;
			quoteChar = char;
			wasQuoted = true;
			continue;
		}
		if (/\s/.test(char)) {
			push();
			continue;
		}
		current += char;
	}
	push();
	return terms.filter((term) => term.text.length > 0);
}

function candidateMatches(query: string, candidate: string): boolean {
	const terms = queryTerms(query);
	if (!terms.length) return true;
	const text = candidate.replace(/\s+/g, " ").toLowerCase();
	return terms.every((term) => text.includes(term.text));
}

function anyCandidate(query: string, candidates: string[]): boolean {
	return candidates.some((candidate) => candidateMatches(query, candidate));
}

function collectText(value: unknown, out: string[], depth = 0): void {
	if (depth > 8 || out.length > 5000) return;
	if (typeof value === "string") {
		if (value.length <= 4096 && !/^data:/i.test(value)) out.push(value);
		return;
	}
	if (typeof value === "number" || typeof value === "boolean") return;
	if (Array.isArray(value)) {
		for (const item of value) collectText(item, out, depth + 1);
		return;
	}
	if (isObject(value)) {
		for (const [key, item] of Object.entries(value)) {
			if (["vCardProps", "vCardParams", "vCardName", "id", "addressBookIds", "created", "updated", "@type", "version"].includes(key)) continue;
			if (["keywords", "members"].includes(key) && isObject(item)) {
				for (const word of Object.keys(item)) out.push(word);
				continue;
			}
			out.push(key);
			collectText(item, out, depth + 1);
		}
	}
}

function cardText(card: Record<string, unknown>): string[] {
	const out: string[] = [];
	collectText(card, out);
	return out;
}

function conditionMatches(condition: Condition, card: Record<string, unknown>, meta: MetaRow, userId: string): boolean {
	if (condition.inAddressBook !== undefined && condition.inAddressBook !== addressBookId(userId)) return false;
	if (condition.uid !== undefined && meta.uid !== condition.uid) return false;
	if (condition.kind !== undefined && (card.kind ?? "individual") !== condition.kind) return false;
	if (condition.hasMember !== undefined) {
		const members = card.members;
		if (!isObject(members) || members[condition.hasMember] !== true) return false;
	}
	const created = new Date(meta.createdAt).getTime();
	const updated = new Date(meta.updatedAt).getTime();
	if (condition.createdBefore !== undefined && !(created < condition.createdBefore)) return false;
	if (condition.createdAfter !== undefined && !(created >= condition.createdAfter)) return false;
	if (condition.updatedBefore !== undefined && !(updated < condition.updatedBefore)) return false;
	if (condition.updatedAfter !== undefined && !(updated >= condition.updatedAfter)) return false;
	const matches = (query: string, candidates: string[]) => anyCandidate(query, candidates);
	if (condition.text !== undefined && !anyCandidate(condition.text, cardText(card))) return false;
	if (condition.name !== undefined) {
		const name = isObject(card.name) ? card.name : {};
		const candidates: string[] = [];
		if (typeof name.full === "string") candidates.push(name.full);
		if (Array.isArray(name.components)) for (const component of name.components) if (isObject(component) && typeof component.value === "string") candidates.push(component.value);
		if (!matches(condition.name, candidates)) return false;
	}
	const nameComponents = (kind: string): string[] => {
		const name = isObject(card.name) ? card.name : {};
		if (!Array.isArray(name.components)) return [];
		return name.components.filter((component): component is Record<string, unknown> => isObject(component) && component.kind === kind && typeof component.value === "string").map((component) => component.value as string);
	};
	if (condition["name/given"] !== undefined && !matches(condition["name/given"], nameComponents("given"))) return false;
	if (condition["name/surname"] !== undefined && !matches(condition["name/surname"], nameComponents("surname"))) return false;
	if (condition["name/surname2"] !== undefined && !matches(condition["name/surname2"], nameComponents("surname2"))) return false;
	if (condition.nickname !== undefined) {
		const values: string[] = [];
		if (isObject(card.nicknames)) for (const entry of Object.values(card.nicknames)) if (isObject(entry) && typeof entry.name === "string") values.push(entry.name);
		if (!matches(condition.nickname, values)) return false;
	}
	if (condition.organization !== undefined) {
		const values: string[] = [];
		if (isObject(card.organizations)) for (const entry of Object.values(card.organizations)) if (isObject(entry) && typeof entry.name === "string") values.push(entry.name);
		if (!matches(condition.organization, values)) return false;
	}
	if (condition.email !== undefined) {
		const values: string[] = [];
		if (isObject(card.emails)) for (const entry of Object.values(card.emails)) if (isObject(entry)) {
			if (typeof entry.address === "string") values.push(entry.address);
			if (typeof entry.label === "string") values.push(entry.label);
		}
		if (!matches(condition.email, values)) return false;
	}
	if (condition.phone !== undefined) {
		const values: string[] = [];
		if (isObject(card.phones)) for (const entry of Object.values(card.phones)) if (isObject(entry)) {
			if (typeof entry.number === "string") values.push(entry.number);
			if (typeof entry.label === "string") values.push(entry.label);
		}
		if (!matches(condition.phone, values)) return false;
	}
	if (condition.onlineService !== undefined) {
		const values: string[] = [];
		if (isObject(card.onlineServices)) for (const entry of Object.values(card.onlineServices)) if (isObject(entry)) {
			for (const key of ["service", "uri", "user", "label"]) if (typeof entry[key] === "string") values.push(entry[key] as string);
		}
		if (!matches(condition.onlineService, values)) return false;
	}
	if (condition.address !== undefined) {
		const values: string[] = [];
		if (isObject(card.addresses)) for (const entry of Object.values(card.addresses)) if (isObject(entry)) {
			if (typeof entry.full === "string") values.push(entry.full);
			if (Array.isArray(entry.components)) for (const component of entry.components) if (isObject(component) && typeof component.value === "string") values.push(component.value);
		}
		if (!matches(condition.address, values)) return false;
	}
	if (condition.note !== undefined) {
		const values: string[] = [];
		if (isObject(card.notes)) for (const entry of Object.values(card.notes)) if (isObject(entry) && typeof entry.note === "string") values.push(entry.note);
		if (!matches(condition.note, values)) return false;
	}
	return true;
}

function filterMatches(filter: FilterNode | null, card: Record<string, unknown>, meta: MetaRow, userId: string): boolean {
	if (!filter) return true;
	if (filter.kind === "operator") {
		if (filter.operator === "AND") return filter.conditions.every((child) => filterMatches(child, card, meta, userId));
		if (filter.operator === "OR") return filter.conditions.some((child) => filterMatches(child, card, meta, userId));
		return !filterMatches(filter.conditions[0], card, meta, userId);
	}
	return conditionMatches(filter.condition, card, meta, userId);
}

function nameSortValue(card: Record<string, unknown>, kind: string): string {
	const name = isObject(card.name) ? card.name : {};
	if (!Array.isArray(name.components)) return "";
	for (const component of name.components) {
		if (isObject(component) && component.kind === kind && typeof component.value === "string") return component.value;
	}
	return "";
}

function compareText(left: string, right: string, collation: string): number {
	const a = collation === "i;ascii-casemap" ? left.replace(/[A-Z]/g, (char) => char.toLowerCase()) : left.toLowerCase();
	const b = collation === "i;ascii-casemap" ? right.replace(/[A-Z]/g, (char) => char.toLowerCase()) : right.toLowerCase();
	return a < b ? -1 : a > b ? 1 : 0;
}

function chunkRows(metas: MetaRow[]): MetaRow[][] {
	const chunks: MetaRow[][] = [];
	let current: MetaRow[] = [];
	let bytes = 0;
	for (const meta of metas) {
		if (current.length && (current.length >= 90 || bytes + meta.size > 4 * 1024 * 1024)) {
			chunks.push(current);
			current = [];
			bytes = 0;
		}
		current.push(meta);
		bytes += meta.size;
	}
	if (current.length) chunks.push(current);
	return chunks;
}

async function loadRows(ctx: JmapAreaContext, needsBody: boolean): Promise<{ metas: MetaRow[]; cards: Map<string, Record<string, unknown>> }> {
	const db = getDb(ctx.env);
	const cid = collectionFor(ctx.userId);
	let rows: MetaRow[];
	try {
		rows = await db
			.select({ id: davCards.id, uid: davCards.uid, fn: davCards.fn, emails: davCards.emails, size: davCards.size, createdAt: davCards.createdAt, updatedAt: davCards.updatedAt })
			.from(davCards)
			.where(and(eq(davCards.userId, ctx.userId), eq(davCards.collectionId, cid)));
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
		return { metas: [], cards: new Map() };
	}
	if (rows.length > CONTACTS_LIMITS.maxCards) rows = rows.slice(0, CONTACTS_LIMITS.maxCards);
	const cards = new Map<string, Record<string, unknown>>();
	if (!needsBody) return { metas: rows, cards };
	for (const chunk of chunkRows(rows)) {
		const ids = chunk.map((row) => row.id);
		const loaded = await db
			.select({ id: davCards.id, body: davCards.body })
			.from(davCards)
			.where(and(eq(davCards.userId, ctx.userId), eq(davCards.collectionId, cid), inArray(davCards.id, ids)));
		for (const row of loaded) cards.set(row.id, decodeCard(row.body).card);
	}
	return { metas: rows, cards };
}

export async function contactCardQuery(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	await seedOnRead(ctx);
	const parsedFilter = parseFilter(args.filter);
	if (!parsedFilter.ok) return parsedFilter.error;
	const parsedSort = parseSort(args.sort);
	if (!parsedSort.ok) return parsedSort.error;
	let limit: number = CONTACTS_LIMITS.maxQueryLimit;
	let limitClamped = false;
	if (args.limit !== undefined && args.limit !== null) {
		if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 0) return { type: "invalidArguments", description: "limit must be a non-negative integer" };
		if (args.limit > CONTACTS_LIMITS.maxQueryLimit) limitClamped = true;
		limit = Math.min(args.limit, CONTACTS_LIMITS.maxQueryLimit);
	}
	let position = 0;
	if (args.position !== undefined && args.position !== null) {
		if (typeof args.position !== "number" || !Number.isInteger(args.position)) return { type: "invalidArguments", description: "position must be an integer" };
		position = args.position;
	}
	const anchor = args.anchor;
	if (anchor !== undefined && anchor !== null && typeof anchor !== "string") return { type: "invalidArguments", description: "anchor must be an id" };
	let anchorOffset = 0;
	if (args.anchorOffset !== undefined && args.anchorOffset !== null) {
		if (typeof args.anchorOffset !== "number" || !Number.isInteger(args.anchorOffset)) return { type: "invalidArguments", description: "anchorOffset must be an integer" };
		anchorOffset = args.anchorOffset;
	}
	if (args.calculateTotal !== undefined && args.calculateTotal !== null && typeof args.calculateTotal !== "boolean") return { type: "invalidArguments", description: "calculateTotal must be a boolean" };
	const calculateTotal = args.calculateTotal === true;

	const needsBody = filterNeedsBody(parsedFilter.filter) || parsedSort.needsBody;
	const { metas, cards } = await loadRows(ctx, needsBody);
	const cardOf = (meta: MetaRow): Record<string, unknown> => cards.get(meta.id) ?? {};
	const matched = metas.filter((meta) => filterMatches(parsedFilter.filter, cardOf(meta), meta, ctx.userId));
	const comparators = parsedSort.comparators;
	matched.sort((left, right) => {
		for (const comparator of comparators) {
			let comparison: number;
			if (comparator.property === "created") comparison = new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime();
			else if (comparator.property === "updated") comparison = new Date(left.updatedAt).getTime() - new Date(right.updatedAt).getTime();
			else {
				const kind = comparator.property === "name/given" ? "given" : comparator.property === "name/surname" ? "surname" : "surname2";
				comparison = compareText(nameSortValue(cardOf(left), kind), nameSortValue(cardOf(right), kind), comparator.collation);
			}
			if (comparison !== 0) return comparator.isAscending ? comparison : -comparison;
		}
		return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
	});
	const total = matched.length;
	if (typeof anchor === "string") {
		const index = matched.findIndex((meta) => meta.id === anchor);
		if (index < 0) return { type: "anchorNotFound", description: "Anchor not found" };
		position = Math.max(index + anchorOffset, 0);
	} else if (position < 0) {
		position = Math.max(total + position, 0);
	}
	const page = matched.slice(position, position + limit).map((meta) => meta.id);
	const state = await contactsStateToken(ctx);
	const response: Record<string, unknown> = {
		accountId: ctx.accountId,
		queryState: state,
		canCalculateChanges: false,
		position: position > total ? total : position,
		ids: page,
	};
	if (calculateTotal) response.total = total;
	if (limitClamped) response.limit = CONTACTS_LIMITS.maxQueryLimit;
	return response;
}

export async function contactCardQueryChanges(): Promise<JmapMethodResult> {
	return { type: "cannotCalculateChanges" };
}
