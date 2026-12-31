import { inArray } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { contactCardState } from "@mailflare/plugin-sdk/host/db/schema";
import { isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";

/** Per-contact card state: automatic seeding/import is blocked after a deletion; avatars are marked as person uploads. */
export type ContactCardState = { cardBlocked: boolean; avatarUploaded: boolean };

const chunks = <T>(items: T[], size: number): T[][] => {
	const out: T[][] = [];
	for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
	return out;
};

/** States of these contact ids; unknown contacts default to not blocked and not uploaded. Missing table means empty. */
export async function loadContactStates(env: CloudflareEnv, contactIds: string[]): Promise<Map<string, ContactCardState>> {
	const ids = [...new Set(contactIds)];
	const out = new Map<string, ContactCardState>(ids.map((id) => [id, { cardBlocked: false, avatarUploaded: false }]));
	if (!ids.length) return out;
	try {
		const db = getDb(env);
		for (const part of chunks(ids, 90)) {
			const rows = await db.select().from(contactCardState).where(inArray(contactCardState.contactId, part));
			for (const row of rows) out.set(row.contactId, { cardBlocked: !!row.cardBlocked, avatarUploaded: !!row.avatarUploaded });
		}
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	return out;
}

async function safeWrite<T>(run: () => Promise<T>, fallback: T): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (isMissingTableError(error)) return fallback;
		throw error;
	}
}

/** Marks or clears the person-uploaded avatar flag for one contact, keeping the blocked flag. */
export async function setAvatarUploaded(env: CloudflareEnv, contactId: string, uploaded: boolean): Promise<void> {
	await safeWrite(
		() =>
			getDb(env)
				.insert(contactCardState)
				.values({ contactId, cardBlocked: false, avatarUploaded: uploaded })
				.onConflictDoUpdate({ target: contactCardState.contactId, set: { avatarUploaded: uploaded } }),
		undefined,
	);
}

/** Clears the automatic-card block for contacts imported or explicitly restored by hand. */
export async function unblockContacts(env: CloudflareEnv, contactIds: string[]): Promise<void> {
	const ids = [...new Set(contactIds)];
	if (!ids.length) return;
	await safeWrite(async () => {
		const db = getDb(env);
		for (const part of chunks(ids, 80)) await db.update(contactCardState).set({ cardBlocked: false }).where(inArray(contactCardState.contactId, part));
	}, undefined);
}

/** Marks contacts that must not be turned into cards automatically (own address, invalid address, taken uid). */
export async function blockContacts(env: CloudflareEnv, contactIds: string[]): Promise<void> {
	const ids = [...new Set(contactIds)];
	if (!ids.length) return;
	await safeWrite(async () => {
		const db = getDb(env);
		for (const part of chunks(ids, 20)) {
			await db
				.insert(contactCardState)
				.values(part.map((contactId) => ({ contactId, cardBlocked: true, avatarUploaded: false })))
				.onConflictDoUpdate({ target: contactCardState.contactId, set: { cardBlocked: true } });
		}
	}, undefined);
}
