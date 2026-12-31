import { and, eq } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { davCards } from "@mailflare/plugin-sdk/host/db/schema";
import { addressBookCollectionId as collectionFor, etagSeqs } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { MAX_CARD_BYTES, MAX_PUT_BODY, staleGuard } from "@mailflare/plugin-sdk/host/lib/dav/writes";
import { isMissingTableError, isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { readAreaState } from "@mailflare/plugin-sdk/host/lib/jmap/changes";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { cloneJson, deepEqual } from "./codec-lines";
import { decodeCard } from "./card-decode";
import { encodeCardUpdate, encodeNewCard } from "./card-encode";
import { canonicalizeMedia } from "./media-blob";
import { validateCard } from "./validate-card";
import { addressBookId, ensureAddressBook } from "./address-book";
import { CONTACTS_LIMITS } from "./types";
import { parseCard } from "../dav/card-parse";
import { cardUsage, MAX_CARDS } from "../dav/card-store";
import { mirrorCardStatements, ownAddresses, unlinkCardStatement } from "../dav/contact-mirror";
import { syncCardPhotoToContacts } from "../dav/contact-photo";
import type { CardMeta } from "../dav/card-store";

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const wholeSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000);
const utcSeconds = (value: unknown): string => {
	const date = value instanceof Date ? value : new Date(typeof value === "number" && value < 1e12 ? value * 1000 : String(value));
	return new Date(Math.floor(date.getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z");
};
const SERVER_KEYS = ["@type", "version", "id", "addressBookIds", "created", "updated"];

function invalidProperties(properties: string[], description = "Invalid contact card properties"): Record<string, unknown> {
	return { type: "invalidProperties", properties: [...new Set(properties)], description };
}

function patchPathTokens(key: string): string[] | null {
	const raw = key.startsWith("/") ? key.slice(1) : key;
	if (!raw) return null;
	const tokens = raw.split("/");
	if (tokens.some((token) => token === "" || token === "-" || /~(?![01])/.test(token))) return null;
	return tokens.map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

type PatchItem = { tokens: string[]; value: unknown; key: string };

function validatePatchStructure(patch: Record<string, unknown>): { ok: true; items: PatchItem[] } | { ok: false; description: string } {
	const items: PatchItem[] = [];
	for (const [key, value] of Object.entries(patch)) {
		const tokens = patchPathTokens(key);
		if (!tokens) return { ok: false, description: `Invalid patch path: ${key}` };
		items.push({ tokens, value, key });
	}
	for (const a of items) {
		for (const b of items) {
			if (a === b) continue;
			if (a.tokens.length === b.tokens.length && a.tokens.every((token, index) => token === b.tokens[index])) return { ok: false, description: `Duplicate patch path: ${a.key}` };
			if (a.tokens.length < b.tokens.length && a.tokens.every((token, index) => token === b.tokens[index])) {
				return { ok: false, description: `Patch paths ${a.key} and ${b.key} overlap` };
			}
		}
	}
	return { ok: true, items };
}

function applyPatchToCard(current: Record<string, unknown>, items: PatchItem[]): { ok: true; card: Record<string, unknown> } | { ok: false; description: string } {
	const card = cloneJson(current);
	for (const { tokens, value } of items) {
		let target: unknown = card;
		for (let index = 0; index < tokens.length - 1; index++) {
			if (Array.isArray(target)) return { ok: false, description: "Patch paths must not reference inside an array" };
			if (!isObject(target) || !Object.hasOwn(target, tokens[index])) return { ok: false, description: "Patch path parent does not exist" };
			target = target[tokens[index]];
		}
		if (Array.isArray(target)) return { ok: false, description: "Patch paths must not reference inside an array" };
		if (!isObject(target)) return { ok: false, description: "Patch path parent is not an object" };
		const last = tokens[tokens.length - 1];
		if (value === null) delete target[last];
		else target[last] = cloneJson(value);
	}
	return { ok: true, card };
}

function serverFieldsOf(row: typeof davCards.$inferSelect, bookId: string) {
	return {
		id: row.id,
		"@type": "Card",
		version: "1.0",
		uid: row.uid,
		addressBookIds: { [bookId]: true },
		created: utcSeconds(row.createdAt),
		updated: utcSeconds(row.updatedAt),
	};
}

type StoredCard = { row: typeof davCards.$inferSelect; decoded: ReturnType<typeof decodeCard>; seq: number | null };

async function loadStored(ctx: JmapAreaContext, id: string): Promise<StoredCard | null> {
	const db = getDb(ctx.env);
	const cid = collectionFor(ctx.userId);
	const [row] = await db
		.select()
		.from(davCards)
		.where(and(eq(davCards.id, id), eq(davCards.userId, ctx.userId), eq(davCards.collectionId, cid)))
		.limit(1);
	if (!row) return null;
	const seq = (await etagSeqs(ctx.env, cid, [id])).get(id) ?? null;
	return { row, decoded: decodeCard(row.body), seq };
}

async function uidTaken(ctx: JmapAreaContext, uid: string, exceptId?: string): Promise<boolean> {
	const db = getDb(ctx.env);
	const rows = await db
		.select({ id: davCards.id })
		.from(davCards)
		.where(and(eq(davCards.userId, ctx.userId), eq(davCards.collectionId, collectionFor(ctx.userId)), eq(davCards.uid, uid)))
		.limit(2);
	return rows.some((row) => row.id !== exceptId);
}

async function createOne(ctx: JmapAreaContext, creationId: string, input: unknown, usage: { count: number; bytes: number }): Promise<{ ok: true; id: string; result: Record<string, unknown> } | { ok: false; error: Record<string, unknown> }> {
	if (!isObject(input)) return { ok: false, error: invalidProperties([], "A created card must be an object") };
	const bookId = addressBookId(ctx.userId);
	if (input["@type"] !== undefined && input["@type"] !== "Card") return { ok: false, error: invalidProperties(["@type"]) };
	if (input.version !== undefined && input.version !== "1.0") return { ok: false, error: invalidProperties(["version"]) };
	if (input.id !== undefined && input.id !== null) return { ok: false, error: invalidProperties(["id"]) };
	if (input.created !== undefined && input.created !== null) return { ok: false, error: invalidProperties(["created"]) };
	if (input.updated !== undefined && input.updated !== null) return { ok: false, error: invalidProperties(["updated"]) };
	if (input.addressBookIds !== undefined) {
		if (!isObject(input.addressBookIds) || Object.keys(input.addressBookIds).length !== 1 || input.addressBookIds[bookId] !== true) return { ok: false, error: invalidProperties(["addressBookIds"]) };
	}
	const uid = input.uid === undefined ? `urn:uuid:${crypto.randomUUID()}` : input.uid;
	if (typeof uid !== "string" || uid.length === 0) return { ok: false, error: invalidProperties(["uid"]) };
	const card: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		if (["id", "addressBookIds", "created", "updated", "@type", "version"].includes(key)) continue;
		card[key] = cloneJson(value);
	}
	card.uid = uid;
	const id = newId("card");
	const canonical = await canonicalizeMedia(ctx, card, id, null);
	if (!canonical.ok) return { ok: false, error: invalidProperties(["media"], canonical.description) };
	const finalCard = canonical.card;
	const bad = validateCard(finalCard);
	if (bad.length) return { ok: false, error: invalidProperties(bad) };
	let taken: boolean;
	try {
		taken = await uidTaken(ctx, uid);
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
		taken = false;
	}
	if (taken) return { ok: false, error: invalidProperties(["uid"], "Another contact card already has this uid") };
	const body = encodeNewCard(finalCard, uid);
	const size = new TextEncoder().encode(body).byteLength;
	if (size > MAX_PUT_BODY) return { ok: false, error: { type: "tooLarge", description: "The card is larger than 1 MiB" } };
	if (usage.count >= MAX_CARDS || usage.bytes + size > MAX_CARD_BYTES) return { ok: false, error: { type: "overQuota", description: "The address book is full" } };
	const parsed = parseCard(body);
	if ("error" in parsed) return { ok: false, error: invalidProperties([], "The card could not be encoded") };
	const db = getDb(ctx.env);
	const cid = collectionFor(ctx.userId);
	const now = wholeSecond();
	const own = parsed.group || !parsed.emails.length ? new Set<string>() : await ownAddresses(ctx.env, ctx.userId, parsed.emails);
	try {
		await db.batch([
			db.insert(davCards).values({
				id, userId: ctx.userId, collectionId: cid, name: `${id}.vcf`, uid, body, version: parsed.version, fn: parsed.fn,
				emails: JSON.stringify(parsed.emails), size, createdAt: now, updatedAt: now,
			}),
			...mirrorCardStatements(db, ctx.userId, { id, fn: parsed.fn, emails: parsed.emails, group: parsed.group, own }),
		] as never);
	} catch (error) {
		if (isUniqueConstraintError(error)) return { ok: false, error: invalidProperties(["uid"], "Another contact card already has this uid") };
		throw error;
	}
	usage.count += 1;
	usage.bytes += size;
	ctx.createdIds[creationId] = id;
	await syncCardPhotoToContacts(ctx.env, ctx.userId, id, null, body);
	const created = utcSeconds(now);
	return {
		ok: true,
		id,
		result: { id, uid, addressBookIds: { [bookId]: true }, created, updated: created, version: "1.0" },
	};
}

async function updateOne(ctx: JmapAreaContext, id: string, patch: unknown, usage: { count: number; bytes: number }): Promise<{ ok: true; result: Record<string, unknown> | null } | { ok: false; error: Record<string, unknown> }> {
	if (!isObject(patch)) return { ok: false, error: { type: "invalidPatch", description: "The update must be a patch object" } };
	const stored = await loadStored(ctx, id);
	if (!stored) return { ok: false, error: { type: "notFound", description: "Contact card not found" } };
	const structure = validatePatchStructure(patch);
	if (!structure.ok) return { ok: false, error: { type: "invalidPatch", description: structure.description } };
	const bookId = addressBookId(ctx.userId);
	const current: Record<string, unknown> = { ...cloneJson(stored.decoded.card), ...serverFieldsOf(stored.row, bookId) };
	const applied = applyPatchToCard(current, structure.items);
	if (!applied.ok) return { ok: false, error: { type: "invalidPatch", description: applied.description } };
	const patched = applied.card;
	const badServer: string[] = [];
	if (!deepEqual(patched.id, stored.row.id)) badServer.push("id");
	if (patched["@type"] !== "Card") badServer.push("@type");
	if (patched.version !== "1.0") badServer.push("version");
	if (!deepEqual(patched.addressBookIds, { [bookId]: true })) badServer.push("addressBookIds");
	if (patched.created !== utcSeconds(stored.row.createdAt)) badServer.push("created");
	if (patched.updated !== utcSeconds(stored.row.updatedAt)) badServer.push("updated");
	if (patched.uid !== stored.row.uid) badServer.push("uid");
	if (badServer.length) return { ok: false, error: invalidProperties(badServer) };
	const card: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(patched)) {
		if (SERVER_KEYS.includes(key)) continue;
		card[key] = value;
	}
	const canonical = await canonicalizeMedia(ctx, card, id, stored.decoded.card);
	if (!canonical.ok) return { ok: false, error: invalidProperties(["media"], canonical.description) };
	const finalCard = canonical.card;
	const bad = validateCard(finalCard);
	if (bad.length) return { ok: false, error: invalidProperties(bad) };
	const oldRest: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(stored.decoded.card)) {
		if (SERVER_KEYS.includes(key)) continue;
		oldRest[key] = value;
	}
	if (deepEqual(oldRest, finalCard)) return { ok: true, result: null };
	const body = encodeCardUpdate(stored.decoded, finalCard);
	const size = new TextEncoder().encode(body).byteLength;
	if (size > MAX_PUT_BODY) return { ok: false, error: { type: "tooLarge", description: "The card is larger than 1 MiB" } };
	if (size > stored.row.size && usage.bytes - stored.row.size + size > MAX_CARD_BYTES) return { ok: false, error: { type: "overQuota", description: "The address book is full" } };
	const parsed = parseCard(body);
	if ("error" in parsed) return { ok: false, error: invalidProperties([], "The card could not be encoded") };
	const db = getDb(ctx.env);
	const cid = collectionFor(ctx.userId);
	const now = wholeSecond();
	const own = parsed.group || !parsed.emails.length ? new Set<string>() : await ownAddresses(ctx.env, ctx.userId, parsed.emails);
	try {
		await db.batch([
			...staleGuard(db, davCards, cid, id, ctx.userId, { seq: stored.seq, updatedAt: stored.row.updatedAt }),
			db.update(davCards).set({ body, fn: parsed.fn, emails: JSON.stringify(parsed.emails), size, updatedAt: now }).where(and(eq(davCards.id, id), eq(davCards.userId, ctx.userId))),
			...mirrorCardStatements(db, ctx.userId, { id, fn: parsed.fn, emails: parsed.emails, group: parsed.group, own }),
		] as never);
	} catch (error) {
		if (isUniqueConstraintError(error)) return { ok: false, error: invalidProperties([], "The card changed since it was read; refetch and retry") };
		throw error;
	}
	usage.bytes = usage.bytes - stored.row.size + size;
	await syncCardPhotoToContacts(ctx.env, ctx.userId, id, stored.row.body, body);
	const oldUpdated = utcSeconds(stored.row.updatedAt);
	const newUpdated = utcSeconds(now);
	return { ok: true, result: newUpdated !== oldUpdated ? { updated: newUpdated } : null };
}

async function destroyOne(ctx: JmapAreaContext, id: string, updatedInCall: Set<string>): Promise<{ ok: true } | { ok: false; error: Record<string, unknown> }> {
	const stored = await loadStored(ctx, id);
	if (!stored) return { ok: false, error: { type: "notFound", description: "Contact card not found" } };
	if (updatedInCall.has(id)) return { ok: false, error: { type: "willDestroy", description: "The card is also updated in this set call" } };
	const db = getDb(ctx.env);
	const cid = collectionFor(ctx.userId);
	try {
		await db.batch([
			...staleGuard(db, davCards, cid, id, ctx.userId, { seq: stored.seq, updatedAt: stored.row.updatedAt }),
			db.delete(davCards).where(and(eq(davCards.id, id), eq(davCards.userId, ctx.userId))),
			unlinkCardStatement(db, ctx.userId, id),
		] as never);
	} catch (error) {
		if (isUniqueConstraintError(error)) return { ok: false, error: invalidProperties([], "The card changed since it was read; refetch and retry") };
		throw error;
	}
	return { ok: true };
}

export async function contactCardSet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	const createArg = args.create;
	const updateArg = args.update;
	const destroyArg = args.destroy;
	if (createArg !== undefined && createArg !== null && !isObject(createArg)) return { type: "invalidArguments", description: "create must be an object" };
	if (updateArg !== undefined && updateArg !== null && !isObject(updateArg)) return { type: "invalidArguments", description: "update must be an object" };
	if (destroyArg !== undefined && destroyArg !== null && (!Array.isArray(destroyArg) || destroyArg.some((id) => typeof id !== "string"))) return { type: "invalidArguments", description: "destroy must be an array of ids" };
	const createMap = isObject(createArg) ? createArg : {};
	const updateMap = isObject(updateArg) ? updateArg : {};
	const destroyIds = Array.isArray(destroyArg) ? [...new Set(destroyArg as string[])] : [];
	const total = Object.keys(createMap).length + Object.keys(updateMap).length + destroyIds.length;
	if (total > CONTACTS_LIMITS.maxObjectsInSet) return { type: "requestTooLarge" };
	const stateBefore = await readAreaState(ctx.env, "contacts", ctx.userId);
	if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== stateBefore.state) return { type: "stateMismatch", description: "Contact changes happened since the state was read" };
	if (Object.keys(createMap).length) {
		try {
			await ensureAddressBook(ctx);
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
	}

	const created: Record<string, Record<string, unknown>> = {};
	const updated: Record<string, Record<string, unknown> | null> = {};
	const destroyed: string[] = [];
	const notCreated: Record<string, Record<string, unknown>> = {};
	const notUpdated: Record<string, Record<string, unknown>> = {};
	const notDestroyed: Record<string, Record<string, unknown>> = {};
	let usage: { count: number; bytes: number } | null = null;
	const getUsage = async () => {
		if (!usage) usage = await cardUsage(ctx.env, ctx.userId);
		return usage;
	};

	const hasWrites = Object.keys(createMap).length > 0 || Object.keys(updateMap).length > 0 || destroyIds.length > 0;
	if (hasWrites) {
		try {
			await getUsage();
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
			usage = { count: 0, bytes: 0 };
		}
	}
	for (const [creationId, input] of Object.entries(createMap)) {
		const result = await createOne(ctx, creationId, input, await getUsage());
		if (result.ok) created[creationId] = result.result;
		else notCreated[creationId] = result.error;
	}
	const updatedInCall = new Set<string>();
	for (const [id, patch] of Object.entries(updateMap)) {
		const result = await updateOne(ctx, id, patch, await getUsage());
		if (result.ok) {
			updated[id] = result.result;
			updatedInCall.add(id);
		} else notUpdated[id] = result.error;
	}
	for (const id of destroyIds) {
		const result = await destroyOne(ctx, id, updatedInCall);
		if (result.ok) destroyed.push(id);
		else notDestroyed[id] = result.error;
	}
	const stateAfter = await readAreaState(ctx.env, "contacts", ctx.userId);
	const response: Record<string, unknown> = { accountId: ctx.accountId, oldState: stateBefore.state, newState: stateAfter.state };
	if (Object.keys(created).length) response.created = created;
	if (Object.keys(updated).length) response.updated = updated;
	if (destroyed.length) response.destroyed = destroyed;
	if (Object.keys(notCreated).length) response.notCreated = notCreated;
	if (Object.keys(notUpdated).length) response.notUpdated = notUpdated;
	if (Object.keys(notDestroyed).length) response.notDestroyed = notDestroyed;
	return response;
}

export async function contactCardCopy(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (typeof args.fromAccountId !== "string" || !args.fromAccountId) return { type: "invalidArguments", description: "fromAccountId is required" };
	if (args.fromAccountId === ctx.accountId) return { type: "invalidArguments", description: "ContactCard/copy needs two different accounts" };
	void ctx;
	return { type: "fromAccountNotFound", description: "Unknown source account" };
}

export type { CardMeta };
