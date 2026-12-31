import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { requireUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { recordActivity } from "@mailflare/plugin-sdk/host/lib/activity/record";
import { contacts } from "@mailflare/plugin-sdk/host/db/schema";
import { importGravatarAvatar } from "@mailflare/plugin-sdk/host/lib/contacts/gravatar";
import { normalizeEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";
import { parseAddress } from "@mailflare/plugin-sdk/host/lib/utils";
import { mirrorContactSaved } from "../dav/contact-hooks";
import { addressesSeenInMailbox, CONTACTS_LIST_MAX_LIMIT, getContactByEmail, listContacts, saveManualContact } from "./utils";
import { buildOwnerPeople, createCardFromFields, delegateContactDetail, filterAndPagePeople, loadContactRow, loadOwnerMeta, type PersonListItem } from "./book/store";
import { contactPersonId } from "./book/ids";
import type { ContactFields } from "./book/card-fields";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

function parseOffset(value: string | null): number {
	const parsed = Number(value ?? "0");
	return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function parseLimit(value: string | null): number {
	const parsed = Number(value ?? String(DEFAULT_LIMIT));
	if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_LIMIT;
	return Math.min(parsed, MAX_LIMIT);
}

async function getHandler(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	if (!mailboxId) return NextResponse.json({ error: "Mailbox is required" }, { status: 400 });
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canRead) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	const q = (url.searchParams.get("q") ?? "").trim();
	const scope = url.searchParams.get("scope") === "all" ? "all" : "mine";
	const offset = parseOffset(url.searchParams.get("offset"));
	const limit = parseLimit(url.searchParams.get("limit"));
	const ownerId = access.mailbox.userId;

	if (!access.isOwner) {
		const rows = await listContacts(db, { userId: ownerId, query: q, limit: CONTACTS_LIST_MAX_LIMIT });
		const seen = await addressesSeenInMailbox(db, access.mailbox.id, rows.map((contact) => contact.email), user.id);
		const people: PersonListItem[] = rows
			.filter((contact) => seen.has(contact.email))
			.map((contact) => ({
				id: contactPersonId(contact.id),
				kind: "contact",
				name: contact.displayName?.trim() || contact.email,
				primaryEmail: contact.email,
				emails: [contact.email],
				hasCard: false,
				blocked: contact.blocked,
				hasAvatar: !!contact.avatarKey,
				source: contact.source,
				lastSeenAt: contact.lastSeenAt ? new Date(contact.lastSeenAt).toISOString() : null,
			}));
		const total = people.length;
		return NextResponse.json({
			people: scope === "mine" ? [] : people.slice(offset, offset + limit),
			total: scope === "mine" ? 0 : total,
			offset,
			limit,
			scope,
			counts: { mine: 0, all: total },
			delegate: true,
			canManage: access.canManage,
		});
	}

	const meta = await loadOwnerMeta(env, ownerId);
	const people = buildOwnerPeople(meta.cards, meta.contacts);
	const page = filterAndPagePeople(people, q, scope, offset, limit);
	return NextResponse.json({ people: page.rows, total: page.total, counts: page.counts, offset, limit, scope, delegate: false, canManage: access.canManage });
}

async function postHandler(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = await readJsonObject<{ mailboxId?: string; fields?: ContactFields }>(request);
	if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
	if (!body.mailboxId || !body.fields || typeof body.fields !== "object" || Array.isArray(body.fields)) {
		return NextResponse.json({ error: "Mailbox and contact fields are required" }, { status: 400 });
	}
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, body.mailboxId);
	if (!access?.canManage) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	const ownerId = access.mailbox.userId;
	if (!access.isOwner) {
		// A delegate with manage rights keeps what the old Contacts page allowed: add a seen address as a contact.
		const rawEmails = Array.isArray(body.fields.emails) ? body.fields.emails.filter((value) => typeof value === "string" && value.trim()) : [];
		const email = normalizeEmailAddress(rawEmails[0] ?? "");
		if (rawEmails.length !== 1 || !parseAddress(email)) return NextResponse.json({ error: "A valid contact is required" }, { status: 400 });
		const displayName = body.fields.name?.full?.trim() || null;
		if (displayName && displayName.length > 100) return NextResponse.json({ error: "A valid contact is required" }, { status: 400 });
		const seen = await addressesSeenInMailbox(db, access.mailbox.id, [email], user.id);
		if (!seen.has(email)) return NextResponse.json({ error: "Only the account owner can change this contact" }, { status: 403 });
		const existing = await getContactByEmail(db, ownerId, email);
		const saved = await saveManualContact(db, { userId: ownerId, email, displayName });
		if (saved) await mirrorContactSaved(env, ownerId, saved);
		if (!existing && saved && env.BUCKET) {
			const avatarKey = await importGravatarAvatar(env, ownerId, email);
			if (avatarKey) {
				await db.update(contacts).set({ avatarKey }).where(eq(contacts.id, saved.id));
				saved.avatarKey = avatarKey;
			}
		}
		await recordActivity(env, { type: "contacts.created", actorUserId: user.id, metadata: { kind: "web" }, request });
		if (!saved) return NextResponse.json({ error: "A valid contact is required" }, { status: 400 });
		const row = (await loadContactRow(env, ownerId, saved.id)) ?? saved;
		const detail = delegateContactDetail(row, true);
		return NextResponse.json({ ok: true, id: detail.id, detail });
	}
	const result = await createCardFromFields(env, ownerId, body.fields);
	if (!result.ok) {
		return NextResponse.json({ error: result.error, ...(result.properties ? { properties: result.properties } : {}), ...(result.duplicate ? { duplicate: true, existing: result.existing } : {}) }, { status: result.status });
	}
	await recordActivity(env, { type: "contacts.created", actorUserId: user.id, metadata: { kind: "web" }, request });
	return NextResponse.json({ ok: true, id: result.detail.id, detail: result.detail });
}

export const GET = appGate("app-contacts", getHandler);
export const POST = appGate("app-contacts", postHandler);
