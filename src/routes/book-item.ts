import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { requireUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { recordActivity } from "@mailflare/plugin-sdk/host/lib/activity/record";
import { deleteAvatarImages } from "@mailflare/plugin-sdk/host/lib/avatar-images";
import { getPersonalIdentityForAddress, syncPersonalIdentity } from "@mailflare/plugin-sdk/host/lib/profile/sync";
import { mirrorContactDeleted, mirrorContactSaved } from "../dav/contact-hooks";
import { addressesSeenInMailbox, saveManualContact } from "./utils";
import {
	cardDetailFromRow,
	contactDetail,
	delegateContactDetail,
	deleteCardPerson,
	deleteCollectedContact,
	loadCardRow,
	loadContactByPersonId,
	loadContactRow,
	saveCardFields,
	saveContactFields,
} from "./book/store";
import type { ContactFields } from "./book/card-fields";

type Params = { params: Promise<{ id?: string | string[] }> };
type IdBody = { mailboxId?: string; fields?: ContactFields; expectedVersion?: string | null; force?: boolean };

async function idOf(context: Params): Promise<string> {
	const { id } = await context.params;
	return Array.isArray(id) ? (id[0] ?? "") : (id ?? "");
}

const isContactId = (id: string) => id.startsWith("contact_") || id.startsWith("contact:");

async function getHandler(request: Request, context: Params) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	if (!mailboxId) return NextResponse.json({ error: "Mailbox is required" }, { status: 400 });
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canRead) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	const id = await idOf(context);
	const ownerId = access.mailbox.userId;

	if (isContactId(id)) {
		const contact = await loadContactByPersonId(env, ownerId, id);
		if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		if (!access.isOwner) {
			const seen = await addressesSeenInMailbox(db, access.mailbox.id, [contact.email], user.id);
			if (!seen.has(contact.email.toLowerCase())) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
			return NextResponse.json(delegateContactDetail(contact, access.canManage));
		}
		if (contact.davCardId) {
			const card = await loadCardRow(env, ownerId, contact.davCardId);
			if (card) return NextResponse.json(await cardDetailFromRow(env, ownerId, card, { mailboxId, viewerUserId: user.id, withMails: true }));
		}
		return NextResponse.json(await contactDetail(env, ownerId, contact, { mailboxId, viewerUserId: user.id, withMails: true }));
	}
	if (!access.isOwner) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
	const row = await loadCardRow(env, ownerId, id);
	if (!row) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
	return NextResponse.json(await cardDetailFromRow(env, ownerId, row, { mailboxId, viewerUserId: user.id, withMails: true }));
}

async function putHandler(request: Request, context: Params) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = await readJsonObject<IdBody>(request);
	if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
	if (!body.mailboxId || !body.fields || typeof body.fields !== "object" || Array.isArray(body.fields)) {
		return NextResponse.json({ error: "Mailbox and contact fields are required" }, { status: 400 });
	}
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, body.mailboxId);
	if (!access?.canManage) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	const id = await idOf(context);
	const ownerId = access.mailbox.userId;
	if (!access.isOwner) {
		if (!isContactId(id)) return NextResponse.json({ error: "Only the account owner can change this contact" }, { status: 403 });
		const contact = await loadContactByPersonId(env, ownerId, id);
		if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		const seen = await addressesSeenInMailbox(db, access.mailbox.id, [contact.email], user.id);
		if (!seen.has(contact.email.toLowerCase())) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		if (Object.keys(body.fields).some((key) => key !== "name")) return NextResponse.json({ error: "Only the account owner can change this contact" }, { status: 403 });
		const displayName = body.fields.name?.full?.trim() ?? "";
		if (!displayName || displayName.length > 100) return NextResponse.json({ error: "A valid contact name is required" }, { status: 400 });
		const account = await getPersonalIdentityForAddress(db, ownerId, contact.email);
		if (account) {
			if (account.userId !== user.id) return NextResponse.json({ error: "Only the account owner can change this contact" }, { status: 403 });
			await syncPersonalIdentity(db, { userId: account.userId, name: displayName, avatarKey: account.avatarKey });
		}
		const saved = await saveManualContact(db, { userId: ownerId, email: contact.email, displayName });
		if (saved) await mirrorContactSaved(env, ownerId, saved);
		const row = saved ? (await loadContactRow(env, ownerId, saved.id)) ?? saved : null;
		if (!row) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		const detail = delegateContactDetail(row, true);
		return NextResponse.json({ ok: true, id: detail.id, detail });
	}

	if (isContactId(id)) {
		const contact = await loadContactByPersonId(env, ownerId, id);
		if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		if (contact.davCardId) {
			const card = await loadCardRow(env, ownerId, contact.davCardId);
			if (card) {
				const saved = await saveCardFields(env, ownerId, card.id, body.fields, { expectedVersion: body.expectedVersion, force: body.force === true });
				if (!saved.ok) return NextResponse.json({ error: saved.error, ...(saved.conflict ? { conflict: true, current: saved.current } : {}), ...(saved.properties ? { properties: saved.properties } : {}) }, { status: saved.status });
				return NextResponse.json({ ok: true, id: saved.detail.id, detail: saved.detail });
			}
		}
		const saved = await saveContactFields(env, ownerId, contact, body.fields);
		if (!saved.ok) return NextResponse.json({ error: saved.error, ...(saved.properties ? { properties: saved.properties } : {}) }, { status: saved.status });
		return NextResponse.json({ ok: true, id: saved.detail.id, detail: saved.detail });
	}
	const saved = await saveCardFields(env, ownerId, id, body.fields, { expectedVersion: body.expectedVersion, force: body.force === true });
	if (!saved.ok) return NextResponse.json({ error: saved.error, ...(saved.conflict ? { conflict: true, current: saved.current } : {}), ...(saved.properties ? { properties: saved.properties } : {}) }, { status: saved.status });
	return NextResponse.json({ ok: true, id: saved.detail.id, detail: saved.detail });
}

async function deleteHandler(request: Request, context: Params) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	if (!mailboxId) return NextResponse.json({ error: "Mailbox is required" }, { status: 400 });
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canManage) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	const id = await idOf(context);
	const ownerId = access.mailbox.userId;
	const alsoFromMail = url.searchParams.get("alsoFromMail") === "1";

	if (isContactId(id)) {
		const contact = await loadContactByPersonId(env, ownerId, id);
		if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		if (!access.isOwner) {
			const seen = await addressesSeenInMailbox(db, access.mailbox.id, [contact.email], user.id);
			if (!seen.has(contact.email.toLowerCase())) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		}
		const account = await getPersonalIdentityForAddress(db, ownerId, contact.email);
		if (account) {
			if (account.userId !== user.id) return NextResponse.json({ error: "Only the account owner can change this contact" }, { status: 403 });
			if (account.avatarKey) await deleteAvatarImages(env.BUCKET, account.avatarKey);
		}
		const existing = await loadContactRow(env, ownerId, contact.id);
		if (existing && !(await mirrorContactDeleted(env, ownerId, existing))) {
			return NextResponse.json({ error: "The address book could not be updated. Try again." }, { status: 409 });
		}
		await deleteCollectedContact(env, ownerId, contact);
		await recordActivity(env, { type: "contacts.deleted", actorUserId: user.id, metadata: { kind: "web" }, request });
		return NextResponse.json({ ok: true });
	}
	if (!access.isOwner) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
	const row = await loadCardRow(env, ownerId, id);
	if (!row) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
	const result = await deleteCardPerson(env, ownerId, row, alsoFromMail);
	if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
	await recordActivity(env, { type: "contacts.deleted", actorUserId: user.id, metadata: { kind: "web" }, request });
	return NextResponse.json({ ok: true });
}

export const GET = appGate("app-contacts", getHandler);
export const PUT = appGate("app-contacts", putHandler);
export const DELETE = appGate("app-contacts", deleteHandler);
