import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { contactDetails, contacts, davCards, davCollections, messages, routingRules } from "@mailflare/plugin-sdk/host/db/schema";
import { addressBookCollectionId, etagSeqs } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { MAX_CARD_BYTES, MAX_PUT_BODY, staleGuard } from "@mailflare/plugin-sdk/host/lib/dav/writes";
import { isMissingColumnError, isMissingTableError, isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { draftsVisibleTo } from "@mailflare/plugin-sdk/host/lib/email/draft-access";
import { addressListIncludes, normalizeEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";
import { deleteAvatarImages } from "@mailflare/plugin-sdk/host/lib/avatar-images";
import { parseStoredDetails } from "@mailflare/plugin-sdk/host/lib/contacts/details-utils";
import { blockContact } from "@mailflare/plugin-sdk/host/lib/contacts/service";
import { importGravatarAvatar } from "@mailflare/plugin-sdk/host/lib/contacts/gravatar";
import { contactPersonId } from "./ids";
import { decodeContactPhoto } from "@mailflare/plugin-sdk/host/lib/contacts/vcard";
import { encodeBase64 } from "../../jmap/codec-utils";
import { loadContactStates } from "../../dav/contact-state";
import type { ContactDetailsData } from "@mailflare/plugin-sdk/host/lib/contacts/details-types";
import { decodeCard } from "../../jmap/card-decode";
import { encodeCardUpdate, encodeNewCard } from "../../jmap/card-encode";
import { validateCard } from "../../jmap/validate-card";
import { parseCard } from "../../dav/card-parse";
import { buildOwnerPeople, comparePeople, filterAndPagePeople } from "./list-logic";
export { buildOwnerPeople, comparePeople, filterAndPagePeople };
import { cardUsage, MAX_CARDS } from "../../dav/card-store";
import { mirrorCardStatements, ownAddresses, unlinkCardStatement } from "../../dav/contact-mirror";
import {
	applyFieldsToCard,
	cardDisplayName,
	cardEmails,
	cardPrimaryEmail,
	scrubCardForClient,
	synthesizeCardFromContact,
	type ContactFields,
} from "./card-fields";

export type ContactRow = typeof contacts.$inferSelect;
export type CardRow = typeof davCards.$inferSelect;

const wholeSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000);
const isObj = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const iso = (value: Date | string | number | null | undefined) => (value ? new Date(value).toISOString() : null);

function parseEmailsJson(value: string): string[] {
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string").map((item) => item.trim().toLowerCase()).filter(Boolean) : [];
	} catch {
		return [];
	}
}

/** Ensures the user's address book row exists without starting the seeding of older contacts. */
export async function ensureAddressBookRow(env: CloudflareEnv, userId: string): Promise<void> {
	const db = getDb(env);
	const id = addressBookCollectionId(userId);
	const [row] = await db.select({ id: davCollections.id }).from(davCollections).where(eq(davCollections.id, id)).limit(1);
	if (row) return;
	await db.insert(davCollections).values({ id, userId, kind: "addressbook", deadProps: "{}" }).onConflictDoNothing();
}

/** The opaque version token of a card: its newest DAV change sequence, with the row's update time as fallback. */
export async function cardVersion(env: CloudflareEnv, userId: string, row: CardRow): Promise<string> {
	let seq: number | undefined;
	try {
		seq = (await etagSeqs(env, addressBookCollectionId(userId), [row.id])).get(row.id);
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	return `${seq ?? 0}:${new Date(row.updatedAt).getTime()}`;
}

export type { PersonListItem } from "./list-logic";
import type { PersonListItem } from "./list-logic";

export type PersonListResult = {
	people: PersonListItem[];
	total: number;
	offset: number;
	limit: number;
	scope: "mine" | "all";
	counts: { mine: number; all: number };
	delegate: boolean;
};

export type ListOptions = { userId: string; q: string; scope: "mine" | "all"; offset: number; limit: number; mailboxId: string; ownerOnly: boolean; viewerUserId: string };

export async function loadOwnerMeta(env: CloudflareEnv, userId: string): Promise<{ cards: { id: string; fn: string; emails: string[]; updatedAt: Date }[]; contacts: ContactRow[] }> {
	const db = getDb(env);
	let cards: { id: string; fn: string; emails: string[]; updatedAt: Date }[] = [];
	try {
		const rows = await db
			.select({ id: davCards.id, fn: davCards.fn, emails: davCards.emails, updatedAt: davCards.updatedAt })
			.from(davCards)
			.where(and(eq(davCards.userId, userId), eq(davCards.collectionId, addressBookCollectionId(userId))))
			.orderBy(asc(davCards.name))
			.limit(MAX_CARDS);
		cards = rows.map((row) => ({ id: row.id, fn: row.fn, emails: parseEmailsJson(row.emails), updatedAt: row.updatedAt }));
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
	}
	let contactRows: ContactRow[] = [];
	try {
		contactRows = await db.select().from(contacts).where(eq(contacts.userId, userId));
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
	}
	return { cards, contacts: contactRows };
}

export async function loadLastMails(env: CloudflareEnv, mailboxId: string, emails: string[], viewerUserId: string): Promise<{ id: string; subject: string | null; fromAddr: string; createdAt: string | null; direction: string }[]> {
	const normalized = [...new Set(emails.map(normalizeEmailAddress).filter(Boolean))].slice(0, 8);
	if (!normalized.length) return [];
	const db = getDb(env);
	const conditions = normalized.flatMap((email) => [
		sql`lower(${messages.fromAddr}) = ${email}`,
		sql`instr(lower(${messages.toAddr}), ${email}) > 0`,
		sql`instr(lower(${messages.ccAddr}), ${email}) > 0`,
	]);
	let rows: { id: string; subject: string | null; fromAddr: string; createdAt: Date; direction: string; toAddr: string; ccAddr: string | null }[] = [];
	try {
		rows = await db
			.select({ id: messages.id, subject: messages.subject, fromAddr: messages.fromAddr, createdAt: messages.createdAt, direction: messages.direction, toAddr: messages.toAddr, ccAddr: messages.ccAddr })
			.from(messages)
			.where(and(eq(messages.mailboxId, mailboxId), draftsVisibleTo(viewerUserId), or(...conditions)!))
			.orderBy(desc(messages.createdAt))
			.limit(24);
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
		return [];
	}
	return rows
		.filter((row) => normalized.some((email) => row.fromAddr === email || addressListIncludes(row.toAddr, email) || addressListIncludes(row.ccAddr, email)))
		.slice(0, 5)
		.map((row) => ({ id: row.id, subject: row.subject, fromAddr: row.fromAddr, createdAt: iso(row.createdAt), direction: row.direction }));
}

export async function getContactDetailsFor(env: CloudflareEnv, userId: string, contactId: string): Promise<ContactDetailsData | null> {
	try {
		const [row] = await getDb(env).select({ details: contactDetails.details }).from(contactDetails).where(eq(contactDetails.contactId, contactId)).limit(1);
		const details = parseStoredDetails(row?.details);
		return Object.keys(details).length ? details : null;
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
		return null;
	}
}

export type CardDetail = {
	id: string;
	kind: "card" | "contact";
	hasCard: boolean;
	delegate: boolean;
	name: string;
	emails: string[];
	primaryEmail: string;
	blocked: boolean;
	hasAvatar: boolean;
	photoUri: string | null;
	version: string | null;
	updatedAt: string | null;
	contactId: string | null;
	contact?: { id: string; email: string; displayName: string | null; source: string | null; blocked: boolean; hasAvatar: boolean; lastSeenAt: string | null } | null;
	card: Record<string, unknown> | null;
	related?: Record<string, { id: string; name: string }>;
	canManage: boolean;
	lastMails?: { id: string; subject: string | null; fromAddr: string; createdAt: string | null; direction: string }[];
};

async function resolveRelatedCards(env: CloudflareEnv, userId: string, card: Record<string, unknown>): Promise<Record<string, { id: string; name: string }>> {
	if (!isObj(card.relatedTo)) return {};
	const uids = Object.keys(card.relatedTo).slice(0, 50);
	if (!uids.length) return {};
	try {
		const rows = await getDb(env)
			.select({ id: davCards.id, uid: davCards.uid, fn: davCards.fn, emails: davCards.emails })
			.from(davCards)
			.where(and(eq(davCards.userId, userId), eq(davCards.collectionId, addressBookCollectionId(userId)), inArray(davCards.uid, uids)));
		const related: Record<string, { id: string; name: string }> = {};
		for (const row of rows) related[row.uid] = { id: row.id, name: row.fn.trim() || parseEmailsJson(row.emails)[0] || row.id };
		return related;
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error)) return {};
		throw error;
	}
}

export async function cardDetailFromRow(env: CloudflareEnv, userId: string, row: CardRow, options: { mailboxId?: string; viewerUserId?: string; contactRows?: ContactRow[]; withMails?: boolean; canManage?: boolean } = {}): Promise<CardDetail> {
	const decoded = decodeCard(row.body);
	const card = decoded.card as Record<string, unknown>;
	const linked = options.contactRows ?? await getDb(env).select().from(contacts).where(and(eq(contacts.userId, userId), eq(contacts.davCardId, row.id)));
	const emails = cardEmails(card);
	const primaryEmail = cardPrimaryEmail(card);
	const primary = linked.find((contact) => contact.email.toLowerCase() === primaryEmail.toLowerCase()) ?? linked[0] ?? null;
	const scrubbed = scrubCardForClient(card);
	const related = await resolveRelatedCards(env, userId, card);
	const detail: CardDetail = {
		id: row.id,
		kind: "card",
		hasCard: true,
		delegate: false,
		canManage: options.canManage ?? true,
		name: cardDisplayName(card, row.fn || row.id),
		emails,
		primaryEmail,
		blocked: linked.some((contact) => contact.blocked),
		hasAvatar: linked.some((contact) => !!contact.avatarKey),
		photoUri: scrubbed.photoUri,
		version: await cardVersion(env, userId, row),
		updatedAt: iso(row.updatedAt),
		contactId: primary ? contactPersonId(primary.id) : null,
		contact: primary ? { id: contactPersonId(primary.id), email: primary.email, displayName: primary.displayName, source: primary.source, blocked: primary.blocked, hasAvatar: !!primary.avatarKey, lastSeenAt: iso(primary.lastSeenAt) } : null,
		card: scrubbed.card,
		related,
	};
	if (options.withMails && options.mailboxId) detail.lastMails = await loadLastMails(env, options.mailboxId, emails, options.viewerUserId ?? userId);
	return detail;
}

export async function contactDetail(env: CloudflareEnv, userId: string, contact: ContactRow, options: { mailboxId?: string; viewerUserId?: string; withMails?: boolean; canManage?: boolean } = {}): Promise<CardDetail> {
	const details = await getContactDetailsFor(env, userId, contact.id);
	const card = synthesizeCardFromContact(contact, details) as Record<string, unknown>;
	const scrubbed = scrubCardForClient(card);
	const email = contact.email.trim();
	const opaqueId = contactPersonId(contact.id);
	const detail: CardDetail = {
		id: opaqueId,
		kind: "contact",
		hasCard: false,
		delegate: false,
		canManage: options.canManage ?? true,
		name: contact.displayName?.trim() || email,
		emails: [email],
		primaryEmail: email,
		blocked: contact.blocked,
		hasAvatar: !!contact.avatarKey,
		photoUri: scrubbed.photoUri,
		version: null,
		updatedAt: null,
		contactId: opaqueId,
		contact: { id: opaqueId, email: contact.email, displayName: contact.displayName, source: contact.source, blocked: contact.blocked, hasAvatar: !!contact.avatarKey, lastSeenAt: iso(contact.lastSeenAt) },
		card: scrubbed.card,
	};
	if (options.withMails && options.mailboxId) detail.lastMails = await loadLastMails(env, options.mailboxId, [email], options.viewerUserId ?? userId);
	return detail;
}

export async function loadCardRow(env: CloudflareEnv, userId: string, cardId: string): Promise<CardRow | null> {
	const [row] = await getDb(env)
		.select()
		.from(davCards)
		.where(and(eq(davCards.id, cardId), eq(davCards.userId, userId), eq(davCards.collectionId, addressBookCollectionId(userId))))
		.limit(1);
	return row ?? null;
}

export async function loadContactRow(env: CloudflareEnv, userId: string, contactId: string): Promise<ContactRow | null> {
	const [row] = await getDb(env).select().from(contacts).where(and(eq(contacts.id, contactId), eq(contacts.userId, userId))).limit(1);
	return row ?? null;
}

/** Resolves an opaque collected-contact id (and the old `contact:<contactId>` link). */
export async function loadContactByPersonId(env: CloudflareEnv, userId: string, id: string): Promise<ContactRow | null> {
	if (id.startsWith("contact:")) return loadContactRow(env, userId, id.slice("contact:".length));
	if (!id.startsWith("contact_")) return null;
	const rows = await getDb(env).select().from(contacts).where(eq(contacts.userId, userId));
	return rows.find((row) => contactPersonId(row.id) === id) ?? null;
}

/** The person view of a collected contact for a shared-mailbox delegate: no card details, only what the old API showed. */
export function delegateContactDetail(contact: ContactRow, canManage: boolean): CardDetail {
	const email = contact.email.trim();
	const opaqueId = contactPersonId(contact.id);
	return {
		id: opaqueId,
		kind: "contact",
		hasCard: false,
		delegate: true,
		canManage,
		name: contact.displayName?.trim() || email,
		emails: [email],
		primaryEmail: email,
		blocked: contact.blocked,
		hasAvatar: !!contact.avatarKey,
		photoUri: null,
		version: null,
		updatedAt: null,
		contactId: opaqueId,
		contact: {
			id: opaqueId,
			email,
			displayName: contact.displayName,
			source: contact.source,
			blocked: contact.blocked,
			hasAvatar: !!contact.avatarKey,
			lastSeenAt: contact.lastSeenAt ? new Date(contact.lastSeenAt).toISOString() : null,
		},
		card: null,
	};
}

/** Finds a card of this user holding one of these addresses (used to avoid duplicate cards). */
export async function findCardByEmails(env: CloudflareEnv, userId: string, emailsInput: string[]): Promise<{ id: string; name: string; emails: string[] } | null> {
	const wanted = [...new Set(emailsInput.map((email) => normalizeEmailAddress(email) || email.trim().toLowerCase()).filter(Boolean))];
	if (!wanted.length) return null;
	try {
		const rows = await getDb(env)
			.select({ id: davCards.id, fn: davCards.fn, emails: davCards.emails })
			.from(davCards)
			.where(and(eq(davCards.userId, userId), eq(davCards.collectionId, addressBookCollectionId(userId))))
			.orderBy(asc(davCards.name));
		for (const row of rows) {
			const cardEmails = parseEmailsJson(row.emails);
			if (wanted.some((email) => cardEmails.includes(email))) return { id: row.id, name: row.fn.trim() || wanted[0], emails: cardEmails };
		}
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
	}
	return null;
}

async function linkContactToCard(env: CloudflareEnv, userId: string, cardId: string, contactId: string): Promise<void> {
	const db = getDb(env);
	await db
		.update(contacts)
		.set({ davCardId: cardId, source: "manual" })
		.where(and(eq(contacts.userId, userId), eq(contacts.id, contactId), or(isNull(contacts.davCardId), eq(contacts.davCardId, cardId))));
}

/** Links contacts that already exist for these addresses to the card (also the owner's own address and units-only cards). */
async function linkExistingContactsToCard(env: CloudflareEnv, userId: string, cardId: string, emails: string[]): Promise<void> {
	const normalized = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
	if (!normalized.length) return;
	const db = getDb(env);
	await db
		.update(contacts)
		.set({ davCardId: cardId, source: "manual" })
		.where(and(eq(contacts.userId, userId), inArray(contacts.email, normalized), or(isNull(contacts.davCardId), eq(contacts.davCardId, cardId))));
}

/** After a card body changes: checks size/quota, validates the vCard, writes it with a stale guard and mirrors contacts. */
async function persistCardBody(env: CloudflareEnv, userId: string, row: CardRow, body: string, seq: number | null): Promise<"done" | "stale" | "tooLarge" | "invalid"> {
	const db = getDb(env);
	const parsed = parseCard(body);
	if ("error" in parsed) return "invalid";
	const size = new TextEncoder().encode(body).byteLength;
	if (size > MAX_PUT_BODY) return "tooLarge";
	if (size > row.size) {
		const usage = await cardUsage(env, userId);
		if (usage.bytes - row.size + size > MAX_CARD_BYTES) return "tooLarge";
	}
	const now = wholeSecond();
	const cid = addressBookCollectionId(userId);
	const own = parsed.group || !parsed.emails.length ? new Set<string>() : await ownAddresses(env, userId, parsed.emails);
	try {
		await db.batch([
			...staleGuard(db, davCards, cid, row.id, userId, { seq, updatedAt: row.updatedAt }),
			db.update(davCards).set({ body, fn: parsed.fn, emails: JSON.stringify(parsed.emails), size, updatedAt: now }).where(and(eq(davCards.id, row.id), eq(davCards.userId, userId))),
			...mirrorCardStatements(db, userId, { id: row.id, fn: parsed.fn, emails: parsed.emails, group: parsed.group, own }),
		] as never);
	} catch (error) {
		if (isUniqueConstraintError(error)) return "stale";
		throw error;
	}
	await linkExistingContactsToCard(env, userId, row.id, parsed.emails).catch(() => undefined);
	return "done";
}

export async function saveCardFields(env: CloudflareEnv, userId: string, cardId: string, fields: ContactFields, options: { expectedVersion?: string | null; force?: boolean }): Promise<{ ok: true; detail: CardDetail } | { ok: false; status: number; error: string; conflict?: true; current?: CardDetail; properties?: string[] }> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const row = await loadCardRow(env, userId, cardId);
		if (!row) return { ok: false, status: 404, error: "Contact not found" };
		const version = await cardVersion(env, userId, row);
		if (!options.force && options.expectedVersion !== version) {
			return { ok: false, status: 409, error: "conflict", conflict: true, current: await cardDetailFromRow(env, userId, row, { withMails: false }) };
		}
		let decoded: ReturnType<typeof decodeCard>;
		try {
			decoded = decodeCard(row.body);
		} catch {
			return { ok: false, status: 422, error: "The contact card could not be read" };
		}
		const nextCard = applyFieldsToCard(decoded.card as Record<string, unknown>, fields);
		nextCard.uid = row.uid;
		const bad = validateCard(nextCard);
		if (bad.length) return { ok: false, status: 400, error: "Invalid contact fields", properties: bad };
		const body = encodeCardUpdate(decoded, nextCard);
		if (body === row.body) return { ok: true, detail: await cardDetailFromRow(env, userId, row, { withMails: false }) };
		let seq: number | null = null;
		try {
			seq = (await etagSeqs(env, addressBookCollectionId(userId), [row.id])).get(row.id) ?? null;
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
		}
		const result = await persistCardBody(env, userId, row, body, seq);
		if (result === "stale") {
			if (!options.force) {
				const fresh = await loadCardRow(env, userId, cardId);
				if (fresh) return { ok: false, status: 409, error: "conflict", conflict: true, current: await cardDetailFromRow(env, userId, fresh, { withMails: false }) };
			}
			continue;
		}
		if (result === "tooLarge") return { ok: false, status: 413, error: "The contact card is too large" };
		if (result === "invalid") return { ok: false, status: 400, error: "Invalid contact fields" };
		const fresh = await loadCardRow(env, userId, cardId);
		return { ok: true, detail: fresh ? await cardDetailFromRow(env, userId, fresh, { withMails: false }) : await cardDetailFromRow(env, userId, { ...row, updatedAt: wholeSecond() }, { withMails: false }) };
	}
	const fresh = await loadCardRow(env, userId, cardId);
	if (!fresh) return { ok: false, status: 404, error: "Contact not found" };
	return { ok: false, status: 409, error: "conflict", conflict: true, current: await cardDetailFromRow(env, userId, fresh, { withMails: false }) };
}

async function uploadedPhoto(env: CloudflareEnv, userId: string, contactId: string): Promise<{ uri: string; mime: string } | null> {
	if (!env.BUCKET) return null;
	const state = (await loadContactStates(env, [contactId])).get(contactId);
	if (!state?.avatarUploaded) return null;
	const [row] = await getDb(env).select({ avatarKey: contacts.avatarKey }).from(contacts).where(and(eq(contacts.userId, userId), eq(contacts.id, contactId))).limit(1);
	if (!row?.avatarKey) return null;
	const object = await env.BUCKET.get(row.avatarKey);
	if (!object) return null;
	const bytes = new Uint8Array(await object.arrayBuffer());
	const decoded = decodeContactPhoto({ kind: "inline", base64: encodeBase64(bytes) });
	if (!decoded) return null;
	return { uri: `data:${decoded.mime};base64,${encodeBase64(bytes)}`, mime: decoded.mime };
}

/** Creates a new ContactCard from a JSContact card and mirrors its contacts. Also embeds a person-uploaded avatar as PHOTO. */
export async function createCardFromBase(
	env: CloudflareEnv,
	userId: string,
	input: Record<string, unknown>,
	options: { contactId?: string; uid?: string } = {},
): Promise<{ ok: true; detail: CardDetail } | { ok: false; status: number; error: string; properties?: string[]; duplicate?: true; existing?: { id: string; name: string } }> {
	const db = getDb(env);
	await ensureAddressBookRow(env, userId);
	const next = JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
	const photo = options.contactId ? await uploadedPhoto(env, userId, options.contactId) : null;
	if (photo && (!isObj(next.media) || !Object.values(next.media).some((entry) => isObj(entry) && entry.kind === "photo"))) {
		next.media = { ...(isObj(next.media) ? next.media : {}), media1: { kind: "photo", uri: photo.uri, mediaType: photo.mime } };
	}
	const uid = options.uid ?? `urn:uuid:${crypto.randomUUID()}`;
	next.uid = uid;
	const bad = validateCard(next);
	if (bad.length) return { ok: false, status: 400, error: "Invalid contact fields", properties: bad };
	const body = encodeNewCard(next, uid);
	const parsed = parseCard(body);
	if ("error" in parsed) return { ok: false, status: 400, error: "Invalid contact fields" };
	const size = new TextEncoder().encode(body).byteLength;
	if (size > MAX_PUT_BODY) return { ok: false, status: 413, error: "The contact card is too large" };
	const usage = await cardUsage(env, userId);
	if (usage.count >= MAX_CARDS || usage.bytes + size > MAX_CARD_BYTES) return { ok: false, status: 507, error: "The address book is full" };
	const id = newId("card");
	const now = wholeSecond();
	const cid = addressBookCollectionId(userId);
	const own = parsed.group || !parsed.emails.length ? new Set<string>() : await ownAddresses(env, userId, parsed.emails);
	try {
		await db.batch([
			db.insert(davCards).values({ id, userId, collectionId: cid, name: `${id}.vcf`, uid, body, version: parsed.version, fn: parsed.fn, emails: JSON.stringify(parsed.emails), size, createdAt: now, updatedAt: now }),
			...mirrorCardStatements(db, userId, { id, fn: parsed.fn, emails: parsed.emails, group: parsed.group, own }),
		] as never);
	} catch (error) {
		if (isUniqueConstraintError(error) && options.uid) {
			// Two promotes raced for the same address: reuse the card the other one made.
			const [existing] = await db
				.select()
				.from(davCards)
				.where(and(eq(davCards.userId, userId), eq(davCards.collectionId, cid), eq(davCards.uid, options.uid)))
				.limit(1);
			if (existing) {
				if (options.contactId) await linkContactToCard(env, userId, existing.id, options.contactId);
				return { ok: true, detail: await cardDetailFromRow(env, userId, existing, { withMails: false }) };
			}
		}
		if (isMissingTableError(error)) return { ok: false, status: 409, error: "The address book is not available yet" };
		throw error;
	}
	if (options.contactId) await linkContactToCard(env, userId, id, options.contactId);
	await linkExistingContactsToCard(env, userId, id, parsed.emails).catch(() => undefined);
	const row = await loadCardRow(env, userId, id);
	return { ok: true, detail: await cardDetailFromRow(env, userId, row!, { withMails: false }) };
}

export async function createCardFromFields(
	env: CloudflareEnv,
	userId: string,
	fields: ContactFields,
): Promise<{ ok: true; detail: CardDetail } | { ok: false; status: number; error: string; properties?: string[]; duplicate?: true; existing?: { id: string; name: string } }> {
	let next = applyFieldsToCard({}, fields);
	const primaryEmail = cardEmails(next)[0] ?? "";
	if (!isObj(next.name) || (!(typeof next.name.full === "string" && next.name.full.trim()) && !Array.isArray(next.name.components))) {
		if (!primaryEmail) return { ok: false, status: 400, error: "A name or email address is required" };
		next = { ...next, name: { full: primaryEmail } };
	}
	const duplicate = await findCardByEmails(env, userId, cardEmails(next));
	if (duplicate) return { ok: false, status: 409, error: "duplicate", duplicate: true, existing: { id: duplicate.id, name: duplicate.name } };
	const result = await createCardFromBase(env, userId, next);
	if (result.ok && primaryEmail && env.BUCKET) {
		// New contacts get a Gravatar like on main, stored only as the contact's web avatar (never written into the card).
		const avatarKey = await importGravatarAvatar(env, userId, primaryEmail);
		if (avatarKey) {
			const db = getDb(env);
			const [contact] = await db.select({ id: contacts.id, avatarKey: contacts.avatarKey }).from(contacts).where(and(eq(contacts.userId, userId), eq(contacts.email, primaryEmail.toLowerCase()))).limit(1);
			if (contact && !contact.avatarKey) {
				await db.update(contacts).set({ avatarKey }).where(eq(contacts.id, contact.id));
				result.detail.hasAvatar = true;
			}
		}
	}
	return result;
}

export async function saveContactFields(env: CloudflareEnv, userId: string, contact: ContactRow, fields: ContactFields): Promise<{ ok: true; detail: CardDetail } | { ok: false; status: number; error: string; properties?: string[] }> {
	const details = await getContactDetailsFor(env, userId, contact.id);
	const base = synthesizeCardFromContact(contact, details);
	const next = applyFieldsToCard(base, fields);
	const primaryEmail = cardEmails(next)[0] ?? "";
	if (!isObj(next.name) || (!(typeof next.name.full === "string" && next.name.full.trim()) && !Array.isArray(next.name.components))) {
		if (!primaryEmail) return { ok: false, status: 400, error: "A name or email address is required" };
		next.name = { full: primaryEmail };
	}
	return createCardFromBase(env, userId, next, { contactId: contact.id });
}

async function promoteUid(contact: ContactRow): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contact.email.trim().toLowerCase()));
	const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `mf-promote-${hex.slice(0, 32)}`;
}

export async function promoteContact(env: CloudflareEnv, userId: string, contact: ContactRow): Promise<{ ok: true; detail: CardDetail } | { ok: false; status: number; error: string }> {
	if (contact.davCardId) {
		const linked = await loadCardRow(env, userId, contact.davCardId);
		if (linked) return { ok: true, detail: await cardDetailFromRow(env, userId, linked, { withMails: false }) };
	}
	const existing = await findCardByEmails(env, userId, [contact.email]);
	if (existing) {
		await linkContactToCard(env, userId, existing.id, contact.id);
		const row = await loadCardRow(env, userId, existing.id);
		if (row) return { ok: true, detail: await cardDetailFromRow(env, userId, row, { withMails: false }) };
	}
	const details = await getContactDetailsFor(env, userId, contact.id);
	const base = synthesizeCardFromContact(contact, details);
	const result = await createCardFromBase(env, userId, base, { contactId: contact.id, uid: await promoteUid(contact) });
	if (!result.ok) return { ok: false, status: result.status, error: result.error };
	return { ok: true, detail: result.detail };
}

/** Blocks or unblocks every address of a person. Returns the affected addresses. */
export async function setPersonBlocked(env: CloudflareEnv, input: { userId: string; mailboxId: string; domainId: string; emails: string[]; blocked: boolean; cardId?: string; allMailboxes?: boolean }): Promise<string[]> {
	const db = getDb(env);
	const emails = [...new Set(input.emails.map((email) => normalizeEmailAddress(email) || email.trim().toLowerCase()).filter(Boolean))];
	for (const email of emails) {
		if (input.blocked) {
			await blockContact(env, { userId: input.userId, mailboxId: input.mailboxId, domainId: input.domainId, address: email });
		} else {
			await db.update(contacts).set({ blocked: false }).where(and(eq(contacts.userId, input.userId), eq(contacts.email, email)));
			if (input.allMailboxes) {
				const rules = await db
					.select({ id: routingRules.id })
					.from(routingRules)
					.where(and(eq(routingRules.userId, input.userId), sql`${routingRules.id} LIKE ${"block:%"}`));
				const suffix = `:${email}`;
				for (const rule of rules) {
					if (!rule.id.startsWith("block:") || !rule.id.endsWith(suffix)) continue;
					await db.delete(routingRules).where(and(eq(routingRules.userId, input.userId), eq(routingRules.id, rule.id)));
				}
			} else {
				await db.delete(routingRules).where(and(eq(routingRules.id, `block:${input.mailboxId}:${email}`), eq(routingRules.userId, input.userId)));
			}
		}
	}
	if (input.cardId) {
		await linkExistingContactsToCard(env, input.userId, input.cardId, emails).catch(() => undefined);
	}
	return emails;
}

export async function deleteCardPerson(env: CloudflareEnv, userId: string, row: CardRow, alsoFromMail: boolean): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
	const db = getDb(env);
	const emails = parseEmailsJson(row.emails);
	const linked = await db.select().from(contacts).where(and(eq(contacts.userId, userId), eq(contacts.davCardId, row.id)));
	const emailMatches = emails.length ? await db.select().from(contacts).where(and(eq(contacts.userId, userId), inArray(contacts.email, emails))) : [];
	const removed = new Map([...linked, ...emailMatches].map((contact) => [contact.id, contact]));
	try {
		const statements: unknown[] = [db.delete(davCards).where(and(eq(davCards.id, row.id), eq(davCards.userId, userId)))];
		if (alsoFromMail) {
			const conditions = [eq(contacts.davCardId, row.id), ...(emails.length ? [inArray(contacts.email, emails)] : [])];
			statements.push(db.delete(contacts).where(and(eq(contacts.userId, userId), or(...conditions)!)));
		} else {
			statements.push(unlinkCardStatement(db, userId, row.id));
		}
		await db.batch(statements as never);
	} catch (error) {
		if (isUniqueConstraintError(error)) return { ok: false, status: 409, error: "The contact was changed in the meantime. Try again." };
		throw error;
	}
	if (alsoFromMail) {
		for (const contact of removed.values()) if (contact.avatarKey) await deleteAvatarImages(env.BUCKET, contact.avatarKey).catch(() => undefined);
	}
	return { ok: true };
}

export async function deleteCollectedContact(env: CloudflareEnv, userId: string, contact: ContactRow): Promise<void> {
	const db = getDb(env);
	if (contact.avatarKey) await deleteAvatarImages(env.BUCKET, contact.avatarKey).catch(() => undefined);
	await db.delete(contacts).where(and(eq(contacts.userId, userId), eq(contacts.id, contact.id)));
}

