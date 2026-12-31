import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { requireUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { normalizeEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";
import { addressesSeenInMailbox } from "./utils";
import { cardEmails, cardPrimaryEmail } from "./book/card-fields";
import { decodeCard } from "../jmap/card-decode";
import { loadCardRow, loadContactByPersonId, setPersonBlocked } from "./book/store";

type Params = { params: Promise<{ id?: string | string[] }> };
const isContactId = (id: string) => id.startsWith("contact_") || id.startsWith("contact:");

async function postHandler(request: Request, context: Params) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = await readJsonObject<{ mailboxId?: string; blocked?: boolean }>(request);
	if (!body?.mailboxId || typeof body.blocked !== "boolean") return NextResponse.json({ error: "Mailbox and block state are required" }, { status: 400 });
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, body.mailboxId);
	if (!access?.canManage) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	const { id: rawId } = await context.params;
	const id = Array.isArray(rawId) ? (rawId[0] ?? "") : (rawId ?? "");
	const ownerId = access.mailbox.userId;

	if (isContactId(id)) {
		const contact = await loadContactByPersonId(env, ownerId, id);
		if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		if (!access.isOwner) {
			const seen = await addressesSeenInMailbox(db, access.mailbox.id, [contact.email], user.id);
			if (!seen.has(contact.email.toLowerCase())) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		}
		const emails = await setPersonBlocked(env, { userId: ownerId, mailboxId: access.mailbox.id, domainId: access.mailbox.domainId, emails: [contact.email], blocked: body.blocked, allMailboxes: access.isOwner });
		if (!emails.length) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
		return NextResponse.json({ ok: true, blocked: body.blocked });
	}

	if (!access.isOwner) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
	const row = await loadCardRow(env, ownerId, id);
	if (!row) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
	let emails: string[] = [];
	try {
		emails = cardEmails(decodeCard(row.body).card as Record<string, unknown>);
	} catch {
		emails = [];
	}
	if (!emails.length) emails = [cardPrimaryEmail(decodeCard(row.body).card as Record<string, unknown>)].filter(Boolean);
	if (!emails.length) return NextResponse.json({ error: "The contact has no address to block" }, { status: 400 });
	const affected = await setPersonBlocked(env, { userId: ownerId, mailboxId: access.mailbox.id, domainId: access.mailbox.domainId, emails, blocked: body.blocked, cardId: row.id, allMailboxes: access.isOwner });
	return NextResponse.json({ ok: true, blocked: body.blocked, addresses: affected.length });
}

export const POST = appGate("app-contacts", postHandler);
