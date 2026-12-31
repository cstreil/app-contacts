import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { requireUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { recordActivity } from "@mailflare/plugin-sdk/host/lib/activity/record";
import { loadContactByPersonId, promoteContact } from "./book/store";

type Params = { params: Promise<{ id?: string | string[] }> };

async function postHandler(request: Request, context: Params) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = await readJsonObject<{ mailboxId?: string }>(request);
	if (!body?.mailboxId) return NextResponse.json({ error: "Mailbox is required" }, { status: 400 });
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, body.mailboxId);
	if (!access?.canManage) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	if (!access.isOwner) return NextResponse.json({ error: "Only the account owner can change this contact" }, { status: 403 });
	const { id: rawId } = await context.params;
	const id = Array.isArray(rawId) ? (rawId[0] ?? "") : (rawId ?? "");
	if (!id.startsWith("contact_") && !id.startsWith("contact:")) return NextResponse.json({ error: "Only collected contacts can be added" }, { status: 400 });
	const contact = await loadContactByPersonId(env, access.mailbox.userId, id);
	if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
	const result = await promoteContact(env, access.mailbox.userId, contact);
	if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
	await recordActivity(env, { type: "contacts.created", actorUserId: user.id, metadata: { kind: "web" }, request });
	return NextResponse.json({ ok: true, id: result.detail.id, detail: result.detail });
}

export const POST = appGate("app-contacts", postHandler);
