import { and, asc, eq, exists, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { contactCardState, contactDetails, contacts, davCards, davCollections } from "@mailflare/plugin-sdk/host/db/schema";
import { containsLike } from "@mailflare/plugin-sdk/host/db/sql";
import { isMissingColumnError, isMissingTableError, isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { isDavAddress } from "@mailflare/plugin-sdk/host/lib/dav/address";
import { parseStoredDetails } from "@mailflare/plugin-sdk/host/lib/contacts/details-utils";
import { addressBookCollectionId } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { getDavSwitches } from "@mailflare/plugin-sdk/host/lib/dav/settings";
import { MAX_CARD_BYTES } from "@mailflare/plugin-sdk/host/lib/dav/writes";
import type { ContactDetailsData } from "@mailflare/plugin-sdk/host/lib/contacts/details-types";
import { buildPlainContactCard } from "./contact-card-builder";
import { mergeDetailsIntoCard } from "./contact-card-merge";
import { applyPhotoToCard, avatarDataUri, loadLinkedContacts, photoDataUri, photoFitsCard, readAvatar, syncPhotoForContacts } from "./contact-photo";
import { blockContacts, loadContactStates, unblockContacts } from "./contact-state";
import { ownAddresses } from "./contact-mirror";
import { parseCard } from "./card-parse";
import { cardUsage, MAX_CARDS } from "./card-store";
import { buildCard } from "./card-edit";

/**
 * Seeding and post-seed import sync. The first run of a new address book copies manual and imported contacts created
 * before `seed_started_at` into cards, in steps of SEED_CHUNK, using `seed_cursor`; contacts whose card was deleted or
 * whose address was removed from a card are blocked and never recreated automatically. After seeding finished, cron
 * only looks for unblocked imported contacts still without a card; manual contacts are carded by the web hooks and
 * explicit imports by `syncImportedContactsToCards`. Only avatars marked as person uploads are written into cards.
 */

export const SEED_CHUNK = 24;
const ROWS_PER_INSERT = 8;
const LINK_CHUNK = 30;
const KNOWN_SEEDED_MAX = 10_000;

const knownSeeded = new Set<string>();
export const clearSeedingCache = () => knownSeeded.clear();

const hex = async (value: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const wholeSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000);

type Book = { seededAt: Date | null; seedStartedAt: Date | null; seedCursor: string | null };
const bookColumns = { seededAt: davCollections.seededAt, seedStartedAt: davCollections.seedStartedAt, seedCursor: davCollections.seedCursor };

async function loadBook(env: CloudflareEnv, userId: string): Promise<Book> {
	const db = getDb(env);
	const id = addressBookCollectionId(userId);
	const read = async () => (await db.select(bookColumns).from(davCollections).where(eq(davCollections.id, id)).limit(1))[0];
	let row = await read();
	if (!row) {
		await db.insert(davCollections).values({ id, userId, kind: "addressbook", seedStartedAt: wholeSecond() }).onConflictDoNothing();
		row = await read();
	}
	if (row && !row.seededAt && !row.seedStartedAt) {
		await db.update(davCollections).set({ seedStartedAt: wholeSecond() }).where(and(eq(davCollections.id, id), isNull(davCollections.seedStartedAt)));
		row = await read();
	}
	if (!row) throw new Error("The address book row is missing");
	return row;
}

const touchUnseeded = (env: CloudflareEnv, userId: string) => getDb(env).update(davCollections).set({ updatedAt: wholeSecond() }).where(and(eq(davCollections.id, addressBookCollectionId(userId)), isNull(davCollections.seededAt)));
const touchAny = (env: CloudflareEnv, userId: string) => getDb(env).update(davCollections).set({ updatedAt: wholeSecond() }).where(eq(davCollections.id, addressBookCollectionId(userId)));

type ContactRow = { id: string; email: string; displayName: string | null; source: string; avatarKey: string | null };
type Group = {
	contactIds: string[];
	emails: string[];
	name: string | null;
	details: ContactDetailsData | null;
	avatarKey: string | null;
	idKey: string;
	imported: boolean;
};

async function groupsFor(env: CloudflareEnv, userId: string, rows: ContactRow[]): Promise<Group[]> {
	const detailsById = new Map<string, string>();
	if (rows.length) {
		try {
			const ids = rows.map((row) => row.id);
			for (let i = 0; i < ids.length; i += 90) {
				const part = ids.slice(i, i + 90);
				const found = await getDb(env).select({ contactId: contactDetails.contactId, details: contactDetails.details }).from(contactDetails).where(inArray(contactDetails.contactId, part));
				for (const row of found) detailsById.set(row.contactId, row.details);
			}
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
	}
	const states = await loadContactStates(env, rows.map((row) => row.id));
	const groups: Group[] = [];
	const bySignature = new Map<string, Group>();
	for (const row of rows) {
		const raw = detailsById.get(row.id);
		const details = raw ? parseStoredDetails(raw) : null;
		const normalizedDetails = details && Object.keys(details).length ? details : null;
		const detailEmails = normalizedDetails?.emails?.length ? normalizedDetails.emails : [row.email];
		const signature = detailEmails.map((email) => email.trim().toLowerCase()).sort().join(",");
		const idKey = (await hex(row.id)).slice(0, 32);
		let group = bySignature.get(signature);
		if (!group) {
			group = {
				contactIds: [],
				emails: [],
				name: row.displayName,
				details: normalizedDetails,
				avatarKey: states.get(row.id)?.avatarUploaded ? row.avatarKey : null,
				idKey,
				imported: row.source === "import",
			};
			bySignature.set(signature, group);
			groups.push(group);
		}
		group.contactIds.push(row.id);
		if (row.source === "import") group.imported = true;
		if (!group.name && row.displayName) group.name = row.displayName;
		if (!group.details && normalizedDetails) group.details = normalizedDetails;
		if (!group.avatarKey && states.get(row.id)?.avatarUploaded && row.avatarKey) group.avatarKey = row.avatarKey;
		for (const email of [row.email, ...(normalizedDetails?.emails ?? [])]) {
			const lower = email.trim().toLowerCase();
			if (isDavAddress(lower) && !group.emails.includes(lower)) group.emails.push(lower);
		}
	}
	for (const group of groups) group.emails = group.emails.slice(0, 20);
	return groups;
}

type ExistingCards = { byEmail: Map<string, string>; byUid: Map<string, string> };

async function findExistingCards(env: CloudflareEnv, userId: string, groups: Group[]): Promise<ExistingCards> {
	const db = getDb(env);
	const collectionId = addressBookCollectionId(userId);
	const allEmails = [...new Set(groups.flatMap((group) => group.emails))];
	const uids = groups.map((group) => `mf-${group.idKey}`);
	const found: { id: string; uid: string; emails: string }[] = [];
	const readCards = async (conditions: unknown[]) => {
		const rows = await db.select({ id: davCards.id, uid: davCards.uid, emails: davCards.emails }).from(davCards).where(and(eq(davCards.userId, userId), eq(davCards.collectionId, collectionId), or(...(conditions as never[]))!));
		found.push(...rows);
	};
	if (allEmails.length + uids.length <= 60) {
		const conditions = [...(uids.length ? [inArray(davCards.uid, uids)] : []), ...allEmails.map((email) => containsLike(davCards.emails, JSON.stringify(email)))];
		if (conditions.length) await readCards(conditions);
	} else {
		for (let index = 0; index < uids.length; index += 40) await readCards([inArray(davCards.uid, uids.slice(index, index + 40))]);
		for (let index = 0; index < allEmails.length; index += 40) await readCards(allEmails.slice(index, index + 40).map((email) => containsLike(davCards.emails, JSON.stringify(email))));
	}
	const byEmail = new Map<string, string>();
	const byUid = new Map<string, string>();
	for (const card of found) {
		byUid.set(card.uid, card.id);
		for (const email of JSON.parse(card.emails) as string[]) byEmail.set(email, card.id);
	}
	return { byEmail, byUid };
}

async function avatarForGroup(env: CloudflareEnv, group: Group): Promise<{ uri: string; mime: string } | null> {
	if (!group.avatarKey || !env.BUCKET) return null;
	const read = await readAvatar(env, group.avatarKey);
	if (!read || !photoFitsCard(read.bytes.byteLength)) return null;
	return { uri: avatarDataUri(read.bytes, read.mime), mime: read.mime };
}

function cardBodyFor(env: CloudflareEnv, group: Group, groupEmails: string[], uid: string, avatar: { uri: string; mime: string } | null): string {
	if (group.details || avatar) {
		return buildPlainContactCard({ uid, name: group.name, emails: groupEmails, details: group.details, avatar });
	}
	return buildCard({ uid, name: group.name, email: groupEmails[0] });
}

function groupMaxId(group: Group): string {
	return group.contactIds.reduce((max, id) => (id > max ? id : max), "");
}

type BuiltCard = { group: Group; row: typeof davCards.$inferInsert; cardId: string };
type MergeTask = { cardId: string; group: Group };

async function applyMergeTasks(env: CloudflareEnv, userId: string, tasks: MergeTask[]): Promise<boolean> {
	let changed = false;
	for (const task of tasks) {
		const result = await mergeDetailsIntoCard(env, userId, task.cardId, { emails: task.group.emails, details: task.group.details });
		if (result === "done") changed = true;
	}
	return changed;
}

/** One initial-seeding step over contacts created before seed_started_at, in chunks of SEED_CHUNK. */
async function seedChunk(env: CloudflareEnv, userId: string, book: Book): Promise<"more" | "done"> {
	const db = getDb(env);
	const collectionId = addressBookCollectionId(userId);
	const now = wholeSecond();
	const bookUpdate = (cursor: string | null, done: boolean) =>
		db.update(davCollections).set({ seedCursor: cursor, updatedAt: now, ...(done ? { seededAt: now } : {}) }).where(and(eq(davCollections.id, collectionId), isNull(davCollections.seededAt)));

	const rows = (await db
		.select({ id: contacts.id, email: contacts.email, displayName: contacts.displayName, source: contacts.source, avatarKey: contacts.avatarKey })
		.from(contacts)
		.where(and(eq(contacts.userId, userId), inArray(contacts.source, ["manual", "import"]), isNull(contacts.davCardId), lte(contacts.createdAt, book.seedStartedAt ?? wholeSecond()), book.seedCursor ? gt(contacts.id, book.seedCursor) : undefined))
		.orderBy(asc(contacts.id))
		.limit(SEED_CHUNK)) as ContactRow[];
	if (!rows.length) {
		await bookUpdate(book.seedCursor, true);
		return "done";
	}

	const states = await loadContactStates(env, rows.map((row) => row.id));
	const activeRows = rows.filter((row) => !states.get(row.id)?.cardBlocked);
	const groups = (await groupsFor(env, userId, activeRows)).sort((a, b) => groupMaxId(a).localeCompare(groupMaxId(b)));
	const allEmails = [...new Set(groups.flatMap((group) => group.emails))];
	const own = allEmails.length ? await ownAddresses(env, userId, allEmails) : new Set<string>();
	const existing = groups.length ? await findExistingCards(env, userId, groups) : { byEmail: new Map(), byUid: new Map() };
	const usage = groups.length ? await cardUsage(env, userId) : { count: 0, bytes: 0 };

	const built: BuiltCard[] = [];
	const links: { contactIds: string[]; cardId: string }[] = [];
	const mergeTasks: MergeTask[] = [];
	const blocked: string[] = [];
	let bytes = usage.bytes;
	let through: string | null = book.seedCursor;
	let paused = false;

	for (const group of groups) {
		const groupEmails = group.emails.filter((email) => !own.has(email));
		if (!groupEmails.length) {
			blocked.push(...group.contactIds);
			through = groupMaxId(group);
			continue;
		}
		const existingCard = groupEmails.map((email) => existing.byEmail.get(email)).find(Boolean);
		if (existingCard) {
			if (group.imported) {
				links.push({ contactIds: group.contactIds, cardId: existingCard });
				if (group.details) mergeTasks.push({ cardId: existingCard, group });
			} else {
				blocked.push(...group.contactIds);
			}
			through = groupMaxId(group);
			continue;
		}
		const uid = `mf-${group.idKey}`;
		if (existing.byUid.has(uid)) {
			blocked.push(...group.contactIds);
			through = groupMaxId(group);
			continue;
		}
		const avatar = await avatarForGroup(env, group);
		const body = cardBodyFor(env, group, groupEmails, uid, avatar);
		const parsed = parseCard(body);
		const size = new TextEncoder().encode(body).byteLength;
		if (!("error" in parsed) && usage.count + built.length < MAX_CARDS && bytes + size <= MAX_CARD_BYTES) {
			bytes += size;
			const cardId = `card_${group.idKey}`;
			built.push({ group, cardId, row: { id: cardId, userId, collectionId, name: `${uid}.vcf`, uid, body, version: parsed.version, fn: parsed.fn, emails: JSON.stringify(parsed.emails), size, createdAt: now, updatedAt: now } });
			links.push({ contactIds: group.contactIds, cardId });
			through = groupMaxId(group);
		} else if (!("error" in parsed) && (usage.count + built.length >= MAX_CARDS || bytes + size > MAX_CARD_BYTES)) {
			paused = true;
			break;
		} else {
			blocked.push(...group.contactIds);
			through = groupMaxId(group);
		}
	}
	if (!paused) through = rows.at(-1)?.id ?? through;
	if (paused) console.warn("The address book is full; seeding continues when there is room");
	const done = !paused && rows.length < SEED_CHUNK;
	const statements: unknown[] = [];
	for (let i = 0; i < built.length; i += ROWS_PER_INSERT) statements.push(db.insert(davCards).values(built.slice(i, i + ROWS_PER_INSERT).map((card) => card.row)));
	const linkRows = links.flatMap((link) => link.contactIds.map((contactId) => ({ contactId, cardId: link.cardId })));
	for (let i = 0; i < linkRows.length; i += LINK_CHUNK) {
		const part = linkRows.slice(i, i + LINK_CHUNK);
		statements.push(
			db
				.update(contacts)
				.set({ davCardId: sql`case ${contacts.id} ${sql.join(part.map((link) => sql`when ${link.contactId} then ${link.cardId}`), sql` `)} end` })
				.where(and(eq(contacts.userId, userId), isNull(contacts.davCardId), inArray(contacts.id, part.map((link) => link.contactId)))),
		);
	}
	statements.push(bookUpdate(through, done));
	try {
		await db.batch(statements as never);
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			await touchUnseeded(env, userId);
			return "more";
		}
		throw error;
	}
	if (blocked.length) await blockContacts(env, blocked);
	if (mergeTasks.length) await applyMergeTasks(env, userId, mergeTasks);
	return done ? "done" : "more";
}

type PendingOptions = { emails?: string[] | null; importOnly?: boolean; maxChunks?: number };
type PendingResult = { result: "more" | "done"; changed: boolean };
type GroupResult = { changed: boolean; paused: boolean };

async function processGroups(env: CloudflareEnv, userId: string, groups: Group[], explicit: boolean): Promise<GroupResult> {
	const db = getDb(env);
	const collectionId = addressBookCollectionId(userId);
	let changed = false;
	const allEmails = [...new Set(groups.flatMap((group) => group.emails))];
	const own = allEmails.length ? await ownAddresses(env, userId, allEmails) : new Set<string>();
	const existing = await findExistingCards(env, userId, groups);
	const usage = await cardUsage(env, userId);
	const now = wholeSecond();
	const built: BuiltCard[] = [];
	const links: { contactIds: string[]; cardId: string }[] = [];
	const mergeTasks: MergeTask[] = [];
	const blocked: string[] = [];
	let bytes = usage.bytes;
	let paused = false;
	for (const group of groups) {
		const groupEmails = group.emails.filter((email) => !own.has(email));
		if (!groupEmails.length) {
			blocked.push(...group.contactIds);
			continue;
		}
		const existingCard = groupEmails.map((email) => existing.byEmail.get(email)).find(Boolean);
		if (existingCard) {
			if (group.imported || explicit) {
				links.push({ contactIds: group.contactIds, cardId: existingCard });
				mergeTasks.push({ cardId: existingCard, group });
			} else {
				blocked.push(...group.contactIds);
			}
			continue;
		}
		const uid = `mf-${group.idKey}`;
		if (existing.byUid.has(uid)) {
			blocked.push(...group.contactIds);
			continue;
		}
		const avatar = await avatarForGroup(env, group);
		const body = cardBodyFor(env, group, groupEmails, uid, avatar);
		const parsed = parseCard(body);
		const size = new TextEncoder().encode(body).byteLength;
		if (!("error" in parsed) && usage.count + built.length < MAX_CARDS && bytes + size <= MAX_CARD_BYTES) {
			bytes += size;
			const cardId = `card_${group.idKey}`;
			built.push({ group, cardId, row: { id: cardId, userId, collectionId, name: `${uid}.vcf`, uid, body, version: parsed.version, fn: parsed.fn, emails: JSON.stringify(parsed.emails), size, createdAt: now, updatedAt: now } });
			links.push({ contactIds: group.contactIds, cardId });
		} else if (!("error" in parsed)) {
			paused = true;
			break;
		} else {
			blocked.push(...group.contactIds);
		}
	}
	const statements: unknown[] = [];
	for (let i = 0; i < built.length; i += ROWS_PER_INSERT) statements.push(db.insert(davCards).values(built.slice(i, i + ROWS_PER_INSERT).map((card) => card.row)));
	const linkRows = links.flatMap((link) => link.contactIds.map((contactId) => ({ contactId, cardId: link.cardId })));
	for (let i = 0; i < linkRows.length; i += LINK_CHUNK) {
		const part = linkRows.slice(i, i + LINK_CHUNK);
		statements.push(
			db
				.update(contacts)
				.set({ davCardId: sql`case ${contacts.id} ${sql.join(part.map((link) => sql`when ${link.contactId} then ${link.cardId}`), sql` `)} end` })
				.where(and(eq(contacts.userId, userId), isNull(contacts.davCardId), inArray(contacts.id, part.map((link) => link.contactId)))),
		);
	}
	if (statements.length) {
		try {
			await db.batch(statements as never);
			changed = true;
		} catch (error) {
			if (!isUniqueConstraintError(error)) throw error;
		}
	}
	if (blocked.length) {
		await blockContacts(env, blocked);
		changed = true;
	}
	if (mergeTasks.length) {
		try {
			const merged = await applyMergeTasks(env, userId, mergeTasks);
			if (merged) changed = true;
		} catch (error) {
			if (isMissingTableError(error)) changed = true;
			else throw error;
		}
	}
	return { changed, paused };
}

/** Processes uncarded manual/import contacts after seeding (or explicit imports), bounded by maxChunks. */
async function processPendingContacts(env: CloudflareEnv, userId: string, options: PendingOptions = {}): Promise<PendingResult> {
	const db = getDb(env);
	const emailList = options.emails && options.emails.length ? [...new Set(options.emails.map((email) => email.trim().toLowerCase()))] : null;
	const maxChunks = options.maxChunks ?? Number.POSITIVE_INFINITY;
	let cursor: string | null = null;
	let changed = false;

	const readRows = async (withState: boolean, conditions: unknown[], limit: number): Promise<ContactRow[]> => {
		const base = db
			.select({ id: contacts.id, email: contacts.email, displayName: contacts.displayName, source: contacts.source, avatarKey: contacts.avatarKey })
			.from(contacts);
		const query = withState ? base.leftJoin(contactCardState, eq(contactCardState.contactId, contacts.id)) : base;
		const blockedCondition = withState ? or(isNull(contactCardState.cardBlocked), eq(contactCardState.cardBlocked, false)) : undefined;
		return (await query.where(and(...(conditions as never[]), blockedCondition)).orderBy(asc(contacts.id)).limit(limit)) as ContactRow[];
	};
	const queryRows = async (withState: boolean, conditions: unknown[], limit: number): Promise<ContactRow[]> => {
		try {
			return await readRows(withState, conditions, limit);
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
			if (!emailList) return [];
			return readRows(false, conditions, limit);
		}
	};

	if (emailList) {
		const seen = new Set<string>();
		const matched: ContactRow[] = [];
		for (let i = 0; i < emailList.length; i += 80) {
			const part = emailList.slice(i, i + 80);
			const rows = await queryRows(true, [eq(contacts.userId, userId), isNull(contacts.davCardId), inArray(contacts.email, part)], 80);
			for (const row of rows) {
				if (seen.has(row.id)) continue;
				seen.add(row.id);
				matched.push(row);
			}
		}
		if (!matched.length) return { result: "done", changed };
		const states = await loadContactStates(env, matched.map((row) => row.id));
		const activeRows = matched.filter((row) => !states.get(row.id)?.cardBlocked);
		if (!activeRows.length) return { result: "done", changed };
		const groups = (await groupsFor(env, userId, activeRows)).sort((a, b) => groupMaxId(a).localeCompare(groupMaxId(b)));
		let batch: Group[] = [];
		let contactsInBatch = 0;
		const flush = async () => {
			if (!batch.length) return;
			const result = await processGroups(env, userId, batch, true);
			changed = changed || result.changed;
			batch = [];
			contactsInBatch = 0;
			if (result.paused) throw Object.assign(new Error("The address book is full"), { quotaPaused: true });
		};
		try {
			for (const group of groups) {
				if (batch.length && contactsInBatch + group.contactIds.length > 150) await flush();
				batch.push(group);
				contactsInBatch += group.contactIds.length;
			}
			await flush();
		} catch (error) {
			if (!(error instanceof Error && "quotaPaused" in error)) throw error;
		}
		return { result: "done", changed };
	}

	let chunks = 0;
	while (chunks < maxChunks) {
		chunks++;
		const conditions = [
			eq(contacts.userId, userId),
			inArray(contacts.source, ["manual", "import"]),
			isNull(contacts.davCardId),
			cursor ? gt(contacts.id, cursor) : undefined,
			options.importOnly ? eq(contacts.source, "import") : undefined,
		];
		const rows = await queryRows(true, conditions, SEED_CHUNK);
		if (!rows.length) return { result: "done", changed };
		cursor = rows.at(-1)?.id ?? cursor;
		const states = await loadContactStates(env, rows.map((row) => row.id));
		const activeRows = rows.filter((row) => !states.get(row.id)?.cardBlocked);
		if (activeRows.length) {
			const groups = (await groupsFor(env, userId, activeRows)).sort((a, b) => groupMaxId(a).localeCompare(groupMaxId(b)));
			if (groups.length) {
				const result = await processGroups(env, userId, groups, false);
				changed = changed || result.changed;
			}
		}
		if (rows.length < SEED_CHUNK) return { result: "done", changed };
	}
	return { result: "more", changed };
}

/** One-time backfill for person-uploaded avatars whose linked card still has no PHOTO. */
async function backfillUploadedAvatars(env: CloudflareEnv, userId: string): Promise<boolean> {
	if (!env.BUCKET) return false;
	let changed = false;
	try {
		const db = getDb(env);
		let cursor: string | null = null;
		for (;;) {
			const rows = await db
				.select({ contactId: contacts.id, davCardId: contacts.davCardId, avatarKey: contacts.avatarKey })
				.from(contacts)
				.innerJoin(contactCardState, eq(contactCardState.contactId, contacts.id))
				.where(and(
					eq(contacts.userId, userId),
					eq(contactCardState.avatarUploaded, true),
					sql`${contacts.avatarKey} is not null`,
					sql`${contacts.davCardId} is not null`,
					cursor ? gt(contacts.id, cursor) : undefined,
				))
				.orderBy(asc(contacts.id))
				.limit(SEED_CHUNK);
			if (!rows.length) break;
			cursor = rows.at(-1)?.contactId ?? cursor;
			for (const row of rows) {
				if (!row.davCardId || !row.avatarKey) continue;
				const [card] = await db.select({ body: davCards.body }).from(davCards).where(and(eq(davCards.id, row.davCardId), eq(davCards.userId, userId))).limit(1);
				if (!card || photoDataUri(card.body)) continue;
				const avatar = await readAvatar(env, row.avatarKey);
				if (!avatar || !photoFitsCard(avatar.bytes.byteLength)) continue;
				const uri = avatarDataUri(avatar.bytes, avatar.mime);
				const applied = await applyPhotoToCard(env, userId, row.davCardId, uri, avatar.mime);
				if (applied === "done") {
					changed = true;
					const linked = await loadLinkedContacts(env, userId, row.davCardId);
					await syncPhotoForContacts(env, userId, linked, null, uri);
				}
			}
			if (rows.length < SEED_CHUNK) break;
		}
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	return changed;
}

export async function seedStep(env: CloudflareEnv, userId: string, book?: Book): Promise<"more" | "done"> {
	const current = book?.seedStartedAt ? book : await loadBook(env, userId);
	if (current.seededAt) {
		const pending = await processPendingContacts(env, userId, { importOnly: true, maxChunks: 1 });
		const photos = await backfillUploadedAvatars(env, userId);
		if (pending.result === "done" && !photos) {
			if (knownSeeded.size >= KNOWN_SEEDED_MAX) knownSeeded.clear();
			knownSeeded.add(userId);
		}
		return pending.result;
	}
	const result = await seedChunk(env, userId, current);
	if (result === "done") {
		if (knownSeeded.size >= KNOWN_SEEDED_MAX) knownSeeded.clear();
		knownSeeded.add(userId);
	}
	return result;
}

export async function ensureSeeded(env: CloudflareEnv, userId: string): Promise<void> {
	if (knownSeeded.has(userId)) return;
	try {
		const book = await loadBook(env, userId);
		if (book.seededAt) {
			const result = await seedStep(env, userId, book);
			if (result === "done" && !knownSeeded.has(userId)) knownSeeded.add(userId);
			return;
		}
		await seedStep(env, userId, book);
	} catch (error) {
		if (!isMissingColumnError(error) && !isMissingTableError(error)) console.warn("Could not seed the address book", error);
	}
}

async function linkedDetailsMerge(env: CloudflareEnv, userId: string, emails: string[]): Promise<number> {
	if (!emails.length) return 0;
	const db = getDb(env);
	const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()))];
	const rows: { id: string; email: string; davCardId: string | null; source: string }[] = [];
	try {
		for (let i = 0; i < wanted.length; i += 90) {
			const part = wanted.slice(i, i + 90);
			const found = await db
				.select({ id: contacts.id, email: contacts.email, davCardId: contacts.davCardId, source: contacts.source })
				.from(contacts)
				.where(and(eq(contacts.userId, userId), inArray(sql`lower(${contacts.email})`, part)));
			rows.push(...found);
		}
	} catch (error) {
		if (isMissingTableError(error)) return 0;
		throw error;
	}
	if (!rows.length) return 0;
	await unblockContacts(env, rows.map((row) => row.id));
	const detailsById = new Map<string, string>();
	try {
		for (let i = 0; i < rows.length; i += 90) {
			const ids = rows.slice(i, i + 90).map((row) => row.id);
			const found = await db.select({ contactId: contactDetails.contactId, details: contactDetails.details }).from(contactDetails).where(inArray(contactDetails.contactId, ids));
			for (const row of found) detailsById.set(row.contactId, row.details);
		}
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	let changed = 0;
	for (const row of rows) {
		if (!row.davCardId) continue;
		const raw = detailsById.get(row.id);
		const details = raw ? parseStoredDetails(raw) : null;
		const emailList = [...new Set([row.email, ...(details?.emails ?? [])])];
		const result = await mergeDetailsIntoCard(env, userId, row.davCardId, { emails: emailList, details: details && Object.keys(details).length ? details : null });
		if (result === "done") changed++;
	}
	return changed;
}

/**
 * Makes cards for contacts just imported by hand and merges their details into existing cards. Explicit imports clear
 * the automatic-card block for their addresses. Bounded by the import request size; keyset cursor over pending rows.
 */
export async function syncImportedContactsToCards(env: CloudflareEnv, userId: string, emails?: string[]): Promise<number> {
	try {
		const db = getDb(env);
		const id = addressBookCollectionId(userId);
		const [book] = await db.select({ id: davCollections.id }).from(davCollections).where(eq(davCollections.id, id)).limit(1);
		if (!book) await db.insert(davCollections).values({ id, userId, kind: "addressbook", seedStartedAt: wholeSecond() }).onConflictDoNothing();
		const list = (emails ?? []).map((email) => email.trim().toLowerCase()).filter(Boolean);
		let steps = 0;
		if (list.length) {
			steps += await linkedDetailsMerge(env, userId, list);
			const pending = await processPendingContacts(env, userId, { emails: list, maxChunks: 100 });
			steps += pending.changed ? 1 : 0;
		} else {
			const pending = await processPendingContacts(env, userId, { importOnly: true, maxChunks: 100 });
			steps += pending.changed ? 1 : 0;
		}
		return steps;
	} catch (error) {
		if (isMissingColumnError(error) || isMissingTableError(error)) return 0;
		throw error;
	}
}

export async function runContactSeeding(env: CloudflareEnv): Promise<number> {
	try {
		if (!(await getDavSwitches(env)).contacts) return 0;
		const db = getDb(env);
		const bookQuery = (withState: boolean) => {
			const base = db.select({ one: sql`1` }).from(contacts);
			const source = withState ? base.leftJoin(contactCardState, eq(contactCardState.contactId, contacts.id)) : base;
			const pendingQuery = source.where(
				withState
					? and(
							eq(contacts.userId, davCollections.userId),
							eq(contacts.source, "import"),
							isNull(contacts.davCardId),
							or(isNull(contactCardState.cardBlocked), eq(contactCardState.cardBlocked, false)),
						)
					: and(eq(contacts.userId, davCollections.userId), eq(contacts.source, "import"), isNull(contacts.davCardId)),
			);
			return db
				.select({ userId: davCollections.userId, ...bookColumns })
				.from(davCollections)
				.where(and(eq(davCollections.kind, "addressbook"), or(isNull(davCollections.seededAt), exists(pendingQuery))!))
				.orderBy(asc(davCollections.updatedAt))
				.limit(1);
		};
		let pending: { userId: string; seededAt: Date | null; seedStartedAt: Date | null; seedCursor: string | null } | undefined;
		try {
			[pending] = await bookQuery(true);
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
			[pending] = await bookQuery(false);
		}
		if (!pending) return 0;
		if (pending.seededAt) {
			try {
				const result = await processPendingContacts(env, pending.userId, { importOnly: true, maxChunks: 1 });
				return result.changed ? 1 : 0;
			} finally {
				await touchAny(env, pending.userId).catch(() => undefined);
			}
		}
		try {
			await seedStep(env, pending.userId, pending);
		} catch (error) {
			await touchUnseeded(env, pending.userId).catch(() => undefined);
			throw error;
		}
		return 1;
	} catch (error) {
		if (isMissingColumnError(error) || isMissingTableError(error)) return 0;
		throw error;
	}
}

export { photoDataUri };
