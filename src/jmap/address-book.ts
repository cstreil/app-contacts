import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { davCards, davCollections } from "@mailflare/plugin-sdk/host/db/schema";
import { isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { areaChangesSince, readAreaState } from "@mailflare/plugin-sdk/host/lib/jmap/changes";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { ensureSeeded } from "../dav/contact-seed";
import { contactsStateToken } from "./state";
import { CONTACTS_LIMITS } from "./types";

export const addressBookCollectionId = (userId: string) => `card:${userId}`;
export const addressBookId = (userId: string) => `card-${userId}`;
const RIGHTS = { mayRead: true, mayWrite: true, mayShare: false, mayDelete: false };

type BookRow = { displayName: string | null; description: string | null; sortOrder: number | null };

const wholeSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000);

export async function seedOnRead(ctx: JmapAreaContext): Promise<void> {
	const run = async () => {
		for (let step = 0; step < 4; step++) await ensureSeeded(ctx.env, ctx.userId);
	};
	if (!ctx.memo) {
		await run();
		return;
	}
	const key = "contacts:seeded";
	if (!ctx.memo[key]) ctx.memo[key] = run();
	await (ctx.memo[key] as Promise<void>);
}

/** Makes sure the address book row exists without starting the seeding of existing contacts. */
export async function ensureAddressBook(ctx: JmapAreaContext): Promise<void> {
	const db = getDb(ctx.env);
	const id = addressBookCollectionId(ctx.userId);
	const [row] = await db.select({ id: davCollections.id }).from(davCollections).where(eq(davCollections.id, id)).limit(1);
	if (row) return;
	await db
		.insert(davCollections)
		.values({ id, userId: ctx.userId, kind: "addressbook", deadProps: "{}" })
		.onConflictDoNothing();
}

async function loadBook(ctx: JmapAreaContext): Promise<BookRow | undefined> {
	try {
		const [row] = await getDb(ctx.env)
			.select({ displayName: davCollections.displayName, description: davCollections.description, sortOrder: davCollections.sortOrder })
			.from(davCollections)
			.where(eq(davCollections.id, addressBookCollectionId(ctx.userId)))
			.limit(1);
		return row;
	} catch (error) {
		if (isMissingTableError(error)) return undefined;
		throw error;
	}
}

function bookObject(ctx: JmapAreaContext, row: BookRow | undefined): Record<string, unknown> {
	return {
		id: addressBookId(ctx.userId),
		name: row?.displayName || "Contacts",
		description: row?.description ?? null,
		sortOrder: row?.sortOrder ?? 0,
		isDefault: true,
		isSubscribed: true,
		shareWith: null,
		myRights: { ...RIGHTS },
	};
}

function parseMaxChanges(value: unknown): number | "invalid" {
	if (value === undefined || value === null) return CONTACTS_LIMITS.maxChanges;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return "invalid";
	return Math.min(value, CONTACTS_LIMITS.maxChangesMax);
}

export async function addressBookGet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	await seedOnRead(ctx);
	const ids = args.ids;
	if (ids !== undefined && ids !== null && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) return { type: "invalidArguments", description: "ids must be an array of ids or null" };
	const row = await loadBook(ctx);
	const book = bookObject(ctx, row);
	const state = await contactsStateToken(ctx);
	if (ids === null || ids === undefined) return { accountId: ctx.accountId, state, list: [book], notFound: [] };
	const requested = [...new Set(ids as string[])];
	const found = requested.includes(book.id as string);
	return {
		accountId: ctx.accountId,
		state,
		list: found ? [book] : [],
		notFound: requested.filter((id) => id !== book.id),
	};
}

export async function addressBookChanges(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	await seedOnRead(ctx);
	if (typeof args.sinceState !== "string") return { type: "invalidArguments", description: "sinceState must be a string" };
	const maxChanges = parseMaxChanges(args.maxChanges);
	if (maxChanges === "invalid") return { type: "invalidArguments", description: "maxChanges must be a positive integer" };
	const result = await areaChangesSince(ctx.env, "contacts", ctx.userId, args.sinceState, maxChanges, { kind: "collection" });
	if (result === "cannotCalculateChanges") return { type: "cannotCalculateChanges" };
	const id = addressBookId(ctx.userId);
	const mapId = (ids: string[]) => ids.filter((key) => key === addressBookCollectionId(ctx.userId)).map(() => id);
	return {
		accountId: ctx.accountId,
		oldState: args.sinceState,
		newState: result.newState,
		hasMoreChanges: result.hasMoreChanges,
		created: mapId(result.created),
		updated: mapId(result.updated),
		destroyed: mapId(result.destroyed),
	};
}

type BookPatch = { name?: string; description?: string | null; sortOrder?: number };
type PatchApply = { ok: true; patch: BookPatch } | { ok: false; error: Record<string, unknown> };

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function patchPath(key: string): string[] | null {
	const raw = key.startsWith("/") ? key.slice(1) : key;
	if (!raw) return null;
	const tokens = raw.split("/");
	if (tokens.some((token) => token === "" || token === "-" || /~(?![01])/.test(token))) return null;
	return tokens.map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/** Validates and applies an RFC 8620 PatchObject to an AddressBook, returning the writable fields or the SetError. */
function applyBookPatch(current: Record<string, unknown>, patchArg: unknown): PatchApply | { ok: false; error: Record<string, unknown> } {
	if (!isObject(patchArg)) return { ok: false, error: { type: "invalidPatch", description: "The update must be an object" } };
	const patches: { tokens: string[]; value: unknown; key: string }[] = [];
	for (const [key, value] of Object.entries(patchArg)) {
		const tokens = patchPath(key);
		if (!tokens) return { ok: false, error: { type: "invalidPatch", description: `Invalid patch path ${key}` } };
		patches.push({ tokens, value, key });
	}
	for (const a of patches) {
		for (const b of patches) {
			if (a === b) continue;
			if (a.tokens.length < b.tokens.length && a.tokens.every((token, index) => token === b.tokens[index])) {
				return { ok: false, error: { type: "invalidPatch", description: `Patch paths ${a.key} and ${b.key} overlap` } };
			}
		}
	}
	const copy = JSON.parse(JSON.stringify(current)) as Record<string, unknown>;
	for (const { tokens, value } of patches) {
		let target: unknown = copy;
		for (let i = 0; i < tokens.length - 1; i++) {
			if (Array.isArray(target) || !isObject(target)) return { ok: false, error: { type: "invalidPatch", description: "Patch path references a non-object" } };
			if (!Object.hasOwn(target, tokens[i])) return { ok: false, error: { type: "invalidPatch", description: "Patch path parent does not exist" } };
			target = target[tokens[i]];
		}
		if (Array.isArray(target) || !isObject(target)) return { ok: false, error: { type: "invalidPatch", description: "Patch path references a non-object" } };
		const last = tokens[tokens.length - 1];
		if (value === null) delete target[last];
		else target[last] = value;
	}
	const bad: string[] = [];
	const forbidden: string[] = [];
	for (const key of Object.keys(copy)) {
		if (!["id", "name", "description", "sortOrder", "isDefault", "isSubscribed", "shareWith", "myRights"].includes(key)) bad.push(key);
	}
	if (copy.id !== current.id) bad.push("id");
	if (copy.isDefault !== true) bad.push("isDefault");
	if (copy.isSubscribed !== true) bad.push("isSubscribed");
	if (copy.shareWith !== null) forbidden.push("shareWith");
	if (JSON.stringify(copy.myRights) !== JSON.stringify(RIGHTS)) bad.push("myRights");
	const name = copy.name;
	if (typeof name !== "string") bad.push("name");
	else if (name.length === 0 || new TextEncoder().encode(name).byteLength > CONTACTS_LIMITS.maxAddressBookName) bad.push("name");
	const description = copy.description;
	if (description !== null && typeof description !== "string") bad.push("description");
	const sortOrder = copy.sortOrder;
	if (typeof sortOrder !== "number" || !Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder >= 2 ** 31) bad.push("sortOrder");
	if (forbidden.length) return { ok: false, error: { type: "forbidden", properties: forbidden, description: "Address book sharing is not supported" } };
	if (bad.length) return { ok: false, error: { type: "invalidProperties", properties: [...new Set(bad)], description: "Invalid address book properties" } };
	return { ok: true, patch: { name: name as string, description: description as string | null, sortOrder: sortOrder as number } };
}

export async function addressBookSet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	const stateBefore = await readAreaState(ctx.env, "contacts", ctx.userId);
	if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== stateBefore.state) return { type: "stateMismatch", description: "Address book state changed" };
	if (args.onDestroyRemoveContents !== undefined && typeof args.onDestroyRemoveContents !== "boolean") return { type: "invalidArguments", description: "onDestroyRemoveContents must be a boolean" };
	if (args.onSuccessSetIsDefault !== undefined && args.onSuccessSetIsDefault !== null && typeof args.onSuccessSetIsDefault !== "string") return { type: "invalidArguments", description: "onSuccessSetIsDefault must be an id or null" };
	const create = args.create;
	const update = args.update;
	const destroy = args.destroy;
	if (create !== undefined && create !== null && !isObject(create)) return { type: "invalidArguments", description: "create must be an object" };
	if (update !== undefined && update !== null && !isObject(update)) return { type: "invalidArguments", description: "update must be an object" };
	if (destroy !== undefined && destroy !== null && (!Array.isArray(destroy) || destroy.some((id) => typeof id !== "string"))) return { type: "invalidArguments", description: "destroy must be an array of ids" };
	const createdMap = isObject(create) ? create : {};
	const updateMap = isObject(update) ? update : {};
	const destroyIds = Array.isArray(destroy) ? [...new Set(destroy as string[])] : [];
	const total = Object.keys(createdMap).length + Object.keys(updateMap).length + destroyIds.length;
	if (total > CONTACTS_LIMITS.maxObjectsInSet) return { type: "requestTooLarge" };

	const id = addressBookId(ctx.userId);
	const collectionId = addressBookCollectionId(ctx.userId);
	const notCreated: Record<string, unknown> = {};
	const notUpdated: Record<string, unknown> = {};
	const notDestroyed: Record<string, unknown> = {};
	const updated: Record<string, unknown> = {};
	const destroyed: string[] = [];
	for (const creationId of Object.keys(createdMap)) {
		notCreated[creationId] = { type: "forbidden", description: "This account may not create address books" };
	}
	// Ensure the row exists before an update, so a book that was never read can still be named.
	if (Object.keys(updateMap).length) {
		try {
			await ensureAddressBook(ctx);
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
	}
	const row = await loadBook(ctx);
	const current = bookObject(ctx, row);
	for (const [targetId, patch] of Object.entries(updateMap)) {
		if (targetId !== id) {
			notUpdated[targetId] = { type: "notFound", description: "Address book not found" };
			continue;
		}
		const result = applyBookPatch(current, patch);
		if (!result.ok) {
			notUpdated[targetId] = result.error;
			continue;
		}
		const next = result.patch;
		const currentName = current.name as string;
		const currentDescription = current.description as string | null;
		const currentSort = current.sortOrder as number;
		if (next.name === currentName && (next.description ?? null) === currentDescription && (next.sortOrder ?? 0) === currentSort) {
			updated[targetId] = null;
			continue;
		}
		try {
			await getDb(ctx.env)
				.update(davCollections)
				.set({ displayName: next.name, description: next.description ?? null, sortOrder: next.sortOrder ?? 0, updatedAt: wholeSecond() })
				.where(and(eq(davCollections.id, collectionId), eq(davCollections.userId, ctx.userId)));
			updated[targetId] = null;
		} catch (error) {
			if (isMissingTableError(error)) {
				notUpdated[targetId] = { type: "serverFail", description: "Address book storage is not available yet" };
				continue;
			}
			throw error;
		}
	}
	for (const targetId of destroyIds) {
		if (targetId !== id) {
			notDestroyed[targetId] = { type: "notFound", description: "Address book not found" };
			continue;
		}
		let cards = 0;
		try {
			const [count] = await getDb(ctx.env)
				.select({ count: sql<number>`count(*)` })
				.from(davCards)
				.where(and(eq(davCards.userId, ctx.userId), eq(davCards.collectionId, collectionId)));
			cards = Number(count?.count ?? 0);
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
		notDestroyed[targetId] = cards > 0 && args.onDestroyRemoveContents !== true
			? { type: "addressBookHasContents", description: "The address book still has cards" }
			: { type: "forbidden", description: "This account may not delete its address book" };
	}
	const stateAfter = await readAreaState(ctx.env, "contacts", ctx.userId);
	const response: Record<string, unknown> = { accountId: ctx.accountId, oldState: stateBefore.state, newState: stateAfter.state };
	if (Object.keys(createdMap).length) response.notCreated = notCreated;
	if (Object.keys(updated).length) response.updated = updated;
	if (Object.keys(notUpdated).length) response.notUpdated = notUpdated;
	if (destroyed.length) response.destroyed = destroyed;
	if (Object.keys(notDestroyed).length) response.notDestroyed = notDestroyed;
	return response;
}
