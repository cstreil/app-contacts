import { and, eq } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { contacts, davCards, davCollections } from "@mailflare/plugin-sdk/host/db/schema";
import { MAX_CARD_BYTES, MAX_PUT_BODY, staleGuard } from "@mailflare/plugin-sdk/host/lib/dav/writes";
import { addressBookCollectionId, etagSeqs } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { avatarPreviewKeyFor, deleteAvatarImages } from "@mailflare/plugin-sdk/host/lib/avatar-images";
import { contactAvatarKeyFor } from "@mailflare/plugin-sdk/host/lib/contacts/avatar";
import { decodeContactPhoto } from "@mailflare/plugin-sdk/host/lib/contacts/vcard";
import { isMissingTableError, isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { decodeCard } from "../jmap/card-decode";
import { encodeCardUpdate } from "../jmap/card-encode";
import { decodeDataUri, encodeBase64, isObject } from "../jmap/codec-utils";
import { parseCard } from "./card-parse";
import { cardUsage } from "./card-store";
import { mirrorContactSaved } from "./contact-hooks";
import { setAvatarUploaded } from "./contact-state";

const wholeSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000);

export function photoDataUri(body: string): string | null {
	try {
		const card = decodeCard(body).card;
		if (!isObject(card.media)) return null;
		for (const entry of Object.values(card.media)) {
			if (isObject(entry) && entry.kind === "photo" && typeof entry.uri === "string" && /^data:/i.test(entry.uri)) return entry.uri;
		}
		return null;
	} catch {
		return null;
	}
}

export function avatarDataUri(bytes: Uint8Array, mime: string): string {
	return `data:${mime.toLowerCase()};base64,${encodeBase64(bytes)}`;
}

/** Whether an image of this many bytes fits into a card body with the data URI and JSON overhead. */
export function photoFitsCard(byteLength: number): boolean {
	return Math.ceil(byteLength / 3) * 4 + 4096 <= MAX_PUT_BODY;
}

export async function readAvatar(env: CloudflareEnv, key: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
	if (!env.BUCKET) return null;
	const object = await env.BUCKET.get(key);
	if (!object) return null;
	const bytes = new Uint8Array(await object.arrayBuffer());
	if (!bytes.byteLength) return null;
	const mime = (object.httpMetadata?.contentType ?? "").split(";")[0].trim().toLowerCase();
	const decoded = decodeContactPhoto({ kind: "inline", base64: encodeBase64(bytes) });
	if (!decoded) return null;
	return { bytes, mime: mime || decoded.mime };
}

/** Sets or removes the PHOTO of a card body with the codec (all other lines stay byte for byte). */
export function cardBodyWithPhoto(body: string, dataUri: string | null, mime: string | null): string | null {
	const decoded = decodeCard(body);
	const card = JSON.parse(JSON.stringify(decoded.card)) as Record<string, unknown>;
	const media: Record<string, unknown> = isObject(card.media) ? { ...card.media } : {};
	const photoKeys = Object.keys(media).filter((key) => isObject(media[key]) && media[key].kind === "photo");
	if (dataUri === null) {
		if (!photoKeys.length) return null;
		for (const key of photoKeys) delete media[key];
		if (Object.keys(media).length) card.media = media;
		else delete card.media;
	} else {
		const firstKey = photoKeys[0] ?? uniqueMediaKey(media);
		for (const key of photoKeys.slice(1)) delete media[key];
		const previous = photoKeys[0] && isObject(media[firstKey]) ? (media[firstKey] as Record<string, unknown>) : {};
		media[firstKey] = { ...previous, kind: "photo", uri: dataUri, mediaType: mime ?? previous.mediaType ?? "image/jpeg" };
		delete (media[firstKey] as Record<string, unknown>).blobId;
		card.media = media;
	}
	const next = encodeCardUpdate(decoded, card);
	return next === body ? null : next;
}

function uniqueMediaKey(media: Record<string, unknown>): string {
	for (let index = 1; index < 100_000; index++) {
		const key = `media${index}`;
		if (!(key in media)) return key;
	}
	return "media";
}

async function hasBook(env: CloudflareEnv, userId: string): Promise<boolean> {
	try {
		const [row] = await getDb(env).select({ id: davCollections.id }).from(davCollections).where(eq(davCollections.id, addressBookCollectionId(userId))).limit(1);
		return !!row;
	} catch (error) {
		if (isMissingTableError(error)) return false;
		throw error;
	}
}

export async function applyPhotoToCard(env: CloudflareEnv, userId: string, cardId: string, dataUri: string | null, mime: string | null): Promise<"done" | "same" | "missing" | "tooLarge" | "skipped"> {
	const db = getDb(env);
	const cid = addressBookCollectionId(userId);
	for (let attempt = 0; attempt < 3; attempt++) {
		const [row] = await db.select().from(davCards).where(and(eq(davCards.id, cardId), eq(davCards.userId, userId), eq(davCards.collectionId, cid))).limit(1);
		if (!row) return "missing";
		const oldUri = photoDataUri(row.body);
		if (oldUri === dataUri) return "same";
		if (dataUri === null && oldUri === null) return "same";
		const body = cardBodyWithPhoto(row.body, dataUri, mime);
		if (body === null) return "same";
		const size = new TextEncoder().encode(body).byteLength;
		if (size > MAX_PUT_BODY) return "tooLarge";
		if (size > row.size) {
			const usage = await cardUsage(env, userId);
			if (usage.bytes - row.size + size > MAX_CARD_BYTES) return "tooLarge";
		}
		const parsed = parseCard(body);
		if ("error" in parsed) return "skipped";
		const seq = (await etagSeqs(env, cid, [cardId])).get(cardId) ?? null;
		const now = wholeSecond();
		try {
			await db.batch([
				...staleGuard(db, davCards, cid, cardId, userId, { seq, updatedAt: row.updatedAt }),
				db.update(davCards).set({ body, size, updatedAt: now }).where(and(eq(davCards.id, cardId), eq(davCards.userId, userId))),
			] as never);
			return "done";
		} catch (error) {
			if (!isUniqueConstraintError(error)) throw error;
		}
	}
	return "skipped";
}

/** Writes the contact's web avatar into its linked card's PHOTO (creating the card when an address book exists). */
export async function mirrorAvatarToCard(env: CloudflareEnv, userId: string, email: string): Promise<"done" | "same" | "missing" | "tooLarge" | "skipped"> {
	if (!env.BUCKET) return "skipped";
	try {
		if (!(await hasBook(env, userId))) return "missing";
		const db = getDb(env);
		const selectContact = () =>
			db
				.select({ id: contacts.id, email: contacts.email, displayName: contacts.displayName, davCardId: contacts.davCardId, avatarKey: contacts.avatarKey })
				.from(contacts)
				.where(and(eq(contacts.userId, userId), eq(contacts.email, email)))
				.limit(1);
		let [contact] = await selectContact();
		if (!contact) return "missing";
		if (contact.avatarKey) await setAvatarUploaded(env, contact.id, true);
		if (!contact.davCardId) {
			await mirrorContactSaved(env, userId, contact);
			[contact] = await selectContact();
		}
		if (!contact?.davCardId || !contact.avatarKey) return "missing";
		const avatar = await readAvatar(env, contact.avatarKey);
		if (!avatar) return "skipped";
		if (!photoFitsCard(avatar.bytes.byteLength)) return "tooLarge";
		const uri = avatarDataUri(avatar.bytes, avatar.mime);
		const result = await applyPhotoToCard(env, userId, contact.davCardId, uri, avatar.mime);
		if (result === "done") {
			const rows = await linkedContacts(env, userId, contact.davCardId);
			await syncPhotoForContacts(env, userId, rows, null, uri);
		}
		return result;
	} catch (error) {
		if (isMissingTableError(error)) return "skipped";
		console.warn("Could not mirror a contact avatar into its card", error);
		return "skipped";
	}
}

/** Removes the PHOTO from the linked card after the web avatar was removed. */
export async function mirrorAvatarDeletedToCard(env: CloudflareEnv, userId: string, email: string): Promise<boolean> {
	try {
		const db = getDb(env);
		const [contact] = await db
			.select({ id: contacts.id, davCardId: contacts.davCardId })
			.from(contacts)
			.where(and(eq(contacts.userId, userId), eq(contacts.email, email)))
			.limit(1);
		if (!contact) return false;
		await setAvatarUploaded(env, contact.id, false);
		if (!contact.davCardId) return false;
		const [card] = await db.select({ body: davCards.body }).from(davCards).where(and(eq(davCards.id, contact.davCardId), eq(davCards.userId, userId))).limit(1);
		const oldUri = card ? photoDataUri(card.body) : null;
		const result = await applyPhotoToCard(env, userId, contact.davCardId, null, null);
		if (result === "done") {
			const rows = await linkedContacts(env, userId, contact.davCardId);
			await syncPhotoForContacts(env, userId, rows, oldUri, null);
		}
		return result === "done";
	} catch (error) {
		if (isMissingTableError(error)) return false;
		console.warn("Could not remove a card photo after deleting an avatar", error);
		return false;
	}
}

type LinkedContact = { id: string; email: string; avatarKey: string | null };

async function linkedContacts(env: CloudflareEnv, userId: string, cardId: string): Promise<LinkedContact[]> {
	const db = getDb(env);
	return db
		.select({ id: contacts.id, email: contacts.email, avatarKey: contacts.avatarKey })
		.from(contacts)
		.where(and(eq(contacts.userId, userId), eq(contacts.davCardId, cardId)));
}

export async function loadLinkedContacts(env: CloudflareEnv, userId: string, cardId: string): Promise<LinkedContact[]> {
	return linkedContacts(env, userId, cardId);
}

async function sameBytes(env: CloudflareEnv, key: string, bytes: Uint8Array): Promise<boolean> {
	if (!env.BUCKET) return false;
	const existing = await env.BUCKET.get(key);
	if (!existing) return false;
	const current = new Uint8Array(await existing.arrayBuffer());
	if (current.byteLength !== bytes.byteLength) return false;
	for (let index = 0; index < bytes.byteLength; index++) if (current[index] !== bytes[index]) return false;
	return true;
}

async function storeContactAvatar(env: CloudflareEnv, key: string, bytes: Uint8Array, mime: string): Promise<void> {
	if (!env.BUCKET) return;
	const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
	await env.BUCKET.put(key, body, { httpMetadata: { contentType: mime } });
	await env.BUCKET.put(avatarPreviewKeyFor(key), body, { httpMetadata: { contentType: mime } });
}

/** Makes the web avatars of contacts linked to a card match a changed card PHOTO (newest change wins). */
export async function syncCardPhotoToContacts(env: CloudflareEnv, userId: string, cardId: string, oldBody: string | null, newBody: string | null): Promise<void> {
	const oldUri = oldBody ? photoDataUri(oldBody) : null;
	const newUri = newBody ? photoDataUri(newBody) : null;
	if (oldUri === newUri) return;
	const rows = await linkedContacts(env, userId, cardId);
	await syncPhotoForContacts(env, userId, rows, oldUri, newUri);
}

/** Makes the web avatars of these contacts match a card PHOTO change (used before a card delete unlinks them). */
export async function syncPhotoForContacts(env: CloudflareEnv, userId: string, rows: LinkedContact[], oldUri: string | null, newUri: string | null): Promise<void> {
	if (oldUri === newUri || !env.BUCKET) return;
	const db = getDb(env);
	if (newUri) {
		const decoded = decodeDataUri(newUri, 1_048_576);
		if (!decoded) return;
		for (const row of rows) {
			const key = contactAvatarKeyFor(userId, row.email);
			const same = await sameBytes(env, key, decoded.bytes);
			if (!same) await storeContactAvatar(env, key, decoded.bytes, decoded.mime);
			if (row.avatarKey !== key) await db.update(contacts).set({ avatarKey: key }).where(eq(contacts.id, row.id));
			await setAvatarUploaded(env, row.id, true);
		}
		return;
	}
	const oldBytes = oldUri ? decodeDataUri(oldUri, 1_048_576) : null;
	for (const row of rows) {
		if (row.avatarKey && (!oldBytes || (await sameBytes(env, row.avatarKey, oldBytes.bytes)))) {
			await deleteAvatarImages(env.BUCKET, row.avatarKey);
			await db.update(contacts).set({ avatarKey: null }).where(eq(contacts.id, row.id));
			await setAvatarUploaded(env, row.id, false);
		}
	}
}

export { mirrorContactSaved };
