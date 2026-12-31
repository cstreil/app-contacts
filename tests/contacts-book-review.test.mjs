import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadApp } from "../../../tests/helpers/real-db.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (relative) => readFileSync(join(here, relative), "utf8");

const { app, newDatabase } = await loadApp("contacts-book-review", `
	export * as book from "./extensions/plugin-app-contacts/src/routes/book.ts";
	export * as bookItem from "./extensions/plugin-app-contacts/src/routes/book-item.ts";
	export * as bookPromote from "./extensions/plugin-app-contacts/src/routes/book-promote.ts";
	export * as bookBlock from "./extensions/plugin-app-contacts/src/routes/book-block.ts";
	export { createSession } from "./src/lib/auth/session.ts";
	export { letterOf } from "./extensions/plugin-app-contacts/src/routes/book/list-logic.ts";
`);

const LONG_EMAIL = "very.long.contact.address.that.exceeds.the.old.sqlite.like.byte.limit.1234567890@example.test";
const card = (uid, name, emails, extra = "") => [
	"BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `EMAIL:${emails[0]}`,
	...(emails.length > 1 ? [`EMAIL:${emails[1]}`] : []), ...(extra ? [extra] : []), "END:VCARD", "",
].join("\r\n");
const ALICE_BODY = card("uid-alice", "Alice Example", ["alice@x.test", "alice+work@x.test"], "TEL;TYPE=CELL:+1 555 0100");
const BOB_BODY = card("uid-bob", "Bob Card", ["bob@x.test"]);
const CAROL_BODY = card("uid-carol", "Carol Card", ["carol@x.test"]);
const LONG_BODY = card("uid-long", "Long Address", [LONG_EMAIL]);
const FRIEND_BODY = card("uid-friend", "Friend Person", ["friend@x.test"]);
const RELATED_BODY = card("uid-related", "Related Person", ["related@x.test"], "RELATED;TYPE=colleague:uid-friend");
const EDGE_BODY = [
	"BEGIN:VCARD", "VERSION:3.0", "UID:uid-edge", "FN:Dr. Ana Silva Costa Jr.",
	"N:Silva;Ana;Maria;Dr.;PhD;Costa;Jr.", "EMAIL:edge@x.test", "BDAY:1985", "ORG:Acme;Unit", "X-EDGE:keep me", "END:VCARD", "",
].join("\r\n");
const TIMESTAMP_BODY = [
	"BEGIN:VCARD", "VERSION:3.0", "UID:uid-ts", "FN:Time Person", "N:Person;Time;;;", "EMAIL:time@x.test",
	"BDAY:19850607T120000Z", "END:VCARD", "",
].join("\r\n");
const escapeSql = (value) => value.replace(/'/g, "''");
const cardSeed = (id, uid, name, body, emailsJson, updatedAt = 100) =>
	`('${id}', 'admin', 'card:admin', '${id}.vcf', '${uid}', '${escapeSql(body)}', '3.0', '${escapeSql(name)}', '${emailsJson}', ${Buffer.byteLength(body)}, 100, ${updatedAt})`;

async function fixture(t, options = {}) {
	const seed = `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
			('admin', 'admin@example.com', 'hash', 'Admin', 'admin', 1),
			('delegate', 'delegate@example.com', 'hash', 'Delegate', 'user', 1),
			('viewer', 'viewer@example.com', 'hash', 'Viewer', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'admin', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('mb-admin', 'admin', 'domain-1', 'admin', 'personal', 1),
			('mb-team', 'admin', 'domain-1', 'team', 'shared', 1);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES
			('acc-delegate', 'mb-team', 'delegate', 'full_access', 1),
			('acc-viewer', 'mb-team', 'viewer', 'read_only', 1);
		INSERT INTO license_settings (id, instance_id, plan, state, features, updated_at) VALUES ('default', 'contacts-book-review-test', 'team', 'active', '[]', 1);
		INSERT INTO dav_collections (id, user_id, kind, dead_props, created_at, updated_at) VALUES ('card:admin', 'admin', 'addressbook', '{}', 1, 1);
		INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES
			${cardSeed("card_alice", "uid-alice", "Alice Example", ALICE_BODY, '["alice@x.test","alice+work@x.test"]')},
			${cardSeed("card_bob", "uid-bob", "Bob Card", BOB_BODY, '["bob@x.test"]')},
			${cardSeed("card_long", "uid-long", "Long Address", LONG_BODY, '["very.long.contact.address.that.exceeds.the.old.sqlite.like.byte.limit.1234567890@example.test"]')},
			${cardSeed("card_friend", "uid-friend", "Friend Person", FRIEND_BODY, '["friend@x.test"]')},
			${cardSeed("card_related", "uid-related", "Related Person", RELATED_BODY, '["related@x.test"]')},
			${cardSeed("card_edge", "uid-edge", "Dr. Ana Silva Costa Jr.", EDGE_BODY, '["edge@x.test"]')},
			${cardSeed("card_ts", "uid-ts", "Time Person", TIMESTAMP_BODY, '["time@x.test"]')};
		INSERT INTO contacts (id, user_id, email, display_name, source, blocked, remote_content_allowed, dav_card_id, last_seen_at, created_at) VALUES
			('admin:alice@x.test', 'admin', 'alice@x.test', 'Alice Example', 'manual', 0, 0, 'card_alice', 500, 1),
			('admin:alice+work@x.test', 'admin', 'alice+work@x.test', 'Alice Example', 'manual', 0, 0, 'card_alice', NULL, 1),
			('admin:bob@x.test', 'admin', 'bob@x.test', 'Bob Collected', 'inbound', 0, 0, NULL, 600, 1),
			('admin:carol@x.test', 'admin', 'carol@x.test', 'Carol Collected', 'inbound', 0, 0, NULL, 700, 1),
			('admin:admin@example.com', 'admin', 'admin@example.com', 'Admin', 'manual', 0, 0, NULL, 800, 1),
			('admin:newteam@x.test', 'admin', 'newteam@x.test', NULL, 'inbound', 0, 0, NULL, 900, 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, cc_addr, subject, status, created_at) VALUES
			('mail-long-to', 'admin', 'mb-admin', 'inbound', 'other@x.test', '${LONG_EMAIL}', NULL, 'Long address mail', 'received', 200),
			('mail-team-new', 'admin', 'mb-team', 'inbound', 'newteam@x.test', 'team@example.com', NULL, 'Team new', 'received', 201),
			('mail-team-alice', 'admin', 'mb-team', 'inbound', 'alice@x.test', 'team@example.com', NULL, 'Team alice', 'received', 202),
			('mail-team-admin', 'admin', 'mb-team', 'inbound', 'admin@example.com', 'team@example.com', NULL, 'Team admin', 'received', 203);
	`;
	const db = await newDatabase(t, seed);
	globalThis.__mailflareNodeEnv = db.env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	if (options.bucket) db.env.BUCKET = options.bucket;
	const tokens = {};
	for (const id of ["admin", "delegate", "viewer"]) tokens[id] = await app.createSession(db.env, id);
	async function call(handler, actor, input) {
		const headers = { Authorization: `Bearer ${tokens[actor]}`, ...(input.body ? { "Content-Type": "application/json" } : {}) };
		return handler(new Request(`https://mail.test${input.path}`, { method: input.method ?? "GET", headers, body: input.body ? JSON.stringify(input.body) : undefined }), { params: Promise.resolve(input.params ?? {}) });
	}
	return { ...db, call };
}

test("long addresses match recent mail without the old 50-byte LIKE limit and remain searchable", async (t) => {
	const { call } = await fixture(t);
	const detail = await (await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/card_long?mailboxId=mb-admin", params: { id: "card_long" } })).json();
	assert.equal(detail.primaryEmail, LONG_EMAIL);
	assert.deepEqual(detail.lastMails.map((mail) => mail.subject), ["Long address mail"]);
	const search = await (await call(app.book.GET, "admin", { path: `/api/contacts/book?mailboxId=mb-admin&scope=mine&q=${encodeURIComponent("1234567890")}` })).json();
	assert.deepEqual(search.people.map((person) => person.id), ["card_long"]);
});

test("creating, promoting and double-clicking never make duplicate cards; own address stays one card", async (t) => {
	const { call, sqlite } = await fixture(t);
	const duplicate = await call(app.book.POST, "admin", {
		method: "POST", path: "/api/contacts/book",
		body: { mailboxId: "mb-admin", fields: { name: { full: "Alice Copy" }, emails: ["alice@x.test"] } },
	});
	assert.equal(duplicate.status, 409);
	const duplicateBody = await duplicate.json();
	assert.equal(duplicateBody.duplicate, true);
	assert.deepEqual(duplicateBody.existing, { id: "card_alice", name: "Alice Example" });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 7);

	// bob already has a card, though his contact row was never linked: the list shows one person and promoting reuses that card.
	const all = await (await call(app.book.GET, "admin", { path: "/api/contacts/book?mailboxId=mb-admin&scope=all" })).json();
	assert.equal(all.people.filter((person) => person.primaryEmail === "bob@x.test").length, 1);
	const bobLegacyId = "contact:admin:bob@x.test";
	const promotedBob = await call(app.bookPromote.POST, "admin", { method: "POST", path: `/api/contacts/book/${bobLegacyId}/promote`, params: { id: bobLegacyId }, body: { mailboxId: "mb-admin" } });
	assert.equal(promotedBob.status, 200, await promotedBob.clone().text());
	const promotedBobBody = await promotedBob.json();
	assert.equal(promotedBobBody.id, "card_bob");
	assert.equal(sqlite.prepare("SELECT dav_card_id FROM contacts WHERE id = 'admin:bob@x.test'").get().dav_card_id, "card_bob");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_cards WHERE emails LIKE '%bob@x.test%'").get().n, 1);

	// Two promotes of the same collected contact at once reuse the deterministic UID instead of duplicating.
	const carol = all.people.find((person) => person.primaryEmail === "carol@x.test");
	const [first, second] = await Promise.all([
		call(app.bookPromote.POST, "admin", { method: "POST", path: `/api/contacts/book/${carol.id}/promote`, params: { id: carol.id }, body: { mailboxId: "mb-admin" } }),
		call(app.bookPromote.POST, "admin", { method: "POST", path: `/api/contacts/book/${carol.id}/promote`, params: { id: carol.id }, body: { mailboxId: "mb-admin" } }),
	]);
	assert.equal(first.status, 200, await first.clone().text());
	assert.equal(second.status, 200, await second.clone().text());
	const firstBody = await first.json();
	const secondBody = await second.json();
	assert.equal(firstBody.id, secondBody.id);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_cards WHERE emails LIKE '%carol@x.test%'").get().n, 1);

	// The owner's own address is an ordinary contact before promotion; afterwards it is exactly one card too.
	const own = all.people.find((person) => person.primaryEmail === "admin@example.com");
	const ownFirst = await (await call(app.bookPromote.POST, "admin", { method: "POST", path: `/api/contacts/book/${own.id}/promote`, params: { id: own.id }, body: { mailboxId: "mb-admin" } })).json();
	const ownSecond = await (await call(app.bookPromote.POST, "admin", { method: "POST", path: `/api/contacts/book/${own.id}/promote`, params: { id: own.id }, body: { mailboxId: "mb-admin" } })).json();
	assert.equal(ownFirst.id, ownSecond.id);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_cards WHERE emails LIKE '%admin@example.com%'").get().n, 1);
	assert.equal(sqlite.prepare("SELECT dav_card_id FROM contacts WHERE id = 'admin:admin@example.com'").get().dav_card_id, ownFirst.id);
	const duplicateOwn = await call(app.book.POST, "admin", {
		method: "POST", path: "/api/contacts/book",
		body: { mailboxId: "mb-admin", fields: { name: { full: "Admin Copy" }, emails: ["admin@example.com"] } },
	});
	assert.equal(duplicateOwn.status, 409);
	assert.equal((await duplicateOwn.json()).existing.id, ownFirst.id);
});

test("blocking blocks every address of a person, shows the state and can be undone", async (t) => {
	const { call, sqlite } = await fixture(t);
	const blocked = await call(app.bookBlock.POST, "admin", {
		method: "POST", path: "/api/contacts/book/card_alice/block", params: { id: "card_alice" }, body: { mailboxId: "mb-admin", blocked: true },
	});
	assert.equal(blocked.status, 200, await blocked.clone().text());
	assert.equal(sqlite.prepare("SELECT blocked FROM contacts WHERE id = 'admin:alice@x.test'").get().blocked, 1);
	assert.equal(sqlite.prepare("SELECT blocked FROM contacts WHERE id = 'admin:alice+work@x.test'").get().blocked, 1);
	const rules = sqlite.prepare("SELECT id FROM routing_rules WHERE id LIKE 'block:mb-admin:alice%' ORDER BY id").all().map((row) => row.id);
	assert.deepEqual(rules, ["block:mb-admin:alice+work@x.test", "block:mb-admin:alice@x.test"]);
	const detail = await (await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" } })).json();
	assert.equal(detail.blocked, true);
	const list = await (await call(app.book.GET, "admin", { path: "/api/contacts/book?mailboxId=mb-admin&scope=mine" })).json();
	assert.equal(list.people.find((person) => person.id === "card_alice").blocked, true);
	// Blocked in both mailboxes; unblocking in the shared mailbox must remove the rules in every mailbox of the owner.
	const sharedBlocked = await call(app.bookBlock.POST, "admin", {
		method: "POST", path: "/api/contacts/book/card_alice/block", params: { id: "card_alice" }, body: { mailboxId: "mb-team", blocked: true },
	});
	assert.equal(sharedBlocked.status, 200, await sharedBlocked.clone().text());
	const aliceRules = () => sqlite.prepare("SELECT id FROM routing_rules WHERE user_id = 'admin' AND id LIKE 'block:%'").all().map((row) => row.id).filter((id) => id.endsWith(":alice@x.test") || id.endsWith(":alice+work@x.test"));
	assert.equal(aliceRules().length, 4);
	const unblocked = await call(app.bookBlock.POST, "admin", {
		method: "POST", path: "/api/contacts/book/card_alice/block", params: { id: "card_alice" }, body: { mailboxId: "mb-team", blocked: false },
	});
	assert.equal(unblocked.status, 200);
	assert.equal(sqlite.prepare("SELECT blocked FROM contacts WHERE id = 'admin:alice@x.test'").get().blocked, 0);
	assert.equal(sqlite.prepare("SELECT blocked FROM contacts WHERE id = 'admin:alice+work@x.test'").get().blocked, 0);
	assert.deepEqual(aliceRules(), [], "unblocking in one mailbox removes the block rules in all owner mailboxes");
	const detailAfter = await (await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" } })).json();
	assert.equal(detailAfter.blocked, false);
});

test("delegates with manage rights get back what main allowed; read-only delegates see no refused actions", async (t) => {
	const { call, sqlite } = await fixture(t);
	const delegateList = await (await call(app.book.GET, "delegate", { path: "/api/contacts/book?mailboxId=mb-team&scope=all" })).json();
	assert.equal(delegateList.canManage, true);
	const alice = delegateList.people.find((person) => person.primaryEmail === "alice@x.test");
	assert.match(alice.id, /^contact_/);
	const delegateDetail = await (await call(app.bookItem.GET, "delegate", { path: `/api/contacts/book/${alice.id}?mailboxId=mb-team`, params: { id: alice.id } })).json();
	assert.equal(delegateDetail.canManage, true);
	assert.equal(delegateDetail.delegate, true);
	assert.equal(delegateDetail.card, null);

	const created = await call(app.book.POST, "delegate", {
		method: "POST", path: "/api/contacts/book", body: { mailboxId: "mb-team", fields: { name: { full: "New Team Person" }, emails: ["newteam@x.test"] } },
	});
	assert.equal(created.status, 200, await created.clone().text());
	const createdBody = await created.json();
	assert.equal(createdBody.detail.delegate, true);
	assert.equal(createdBody.detail.canManage, true);
	assert.equal(createdBody.detail.card, null);
	assert.equal(sqlite.prepare("SELECT display_name FROM contacts WHERE id = 'admin:newteam@x.test'").get().display_name, "New Team Person");
	const renamed = await call(app.bookItem.PUT, "delegate", {
		method: "PUT", path: `/api/contacts/book/${createdBody.id}?mailboxId=mb-team`, params: { id: createdBody.id },
		body: { mailboxId: "mb-team", fields: { name: { full: "Renamed Team Person" } } },
	});
	assert.equal(renamed.status, 200, await renamed.clone().text());
	assert.equal((await renamed.json()).detail.name, "Renamed Team Person");
	assert.equal(sqlite.prepare("SELECT display_name FROM contacts WHERE id = 'admin:newteam@x.test'").get().display_name, "Renamed Team Person");
	const accountRename = await call(app.bookItem.PUT, "delegate", {
		method: "PUT", path: "/api/contacts/book/contact:admin:admin@example.com?mailboxId=mb-team", params: { id: "contact:admin:admin@example.com" },
		body: { mailboxId: "mb-team", fields: { name: { full: "Hacked Admin" } } },
	});
	assert.equal(accountRename.status, 403, "a delegate cannot rename the owner's account address");
	assert.equal(sqlite.prepare("SELECT display_name FROM contacts WHERE id = 'admin:admin@example.com'").get().display_name, "Admin");
	const unseen = await call(app.book.POST, "delegate", {
		method: "POST", path: "/api/contacts/book", body: { mailboxId: "mb-team", fields: { name: { full: "Nope" }, emails: ["stranger@x.test"] } },
	});
	assert.equal(unseen.status, 403);
	const delegateBlock = await call(app.bookBlock.POST, "delegate", {
		method: "POST", path: `/api/contacts/book/${alice.id}/block`, params: { id: alice.id }, body: { mailboxId: "mb-team", blocked: true },
	});
	assert.equal(delegateBlock.status, 200, await delegateBlock.clone().text());
	const delegateCardBlock = await call(app.bookBlock.POST, "delegate", {
		method: "POST", path: "/api/contacts/book/card_alice/block", params: { id: "card_alice" }, body: { mailboxId: "mb-team", blocked: true },
	});
	assert.equal(delegateCardBlock.status, 404);

	const viewerList = await (await call(app.book.GET, "viewer", { path: "/api/contacts/book?mailboxId=mb-team&scope=all" })).json();
	assert.equal(viewerList.delegate, true);
	assert.equal(viewerList.canManage, false);
	const viewerDetail = await (await call(app.bookItem.GET, "viewer", { path: `/api/contacts/book/${alice.id}?mailboxId=mb-team`, params: { id: alice.id } })).json();
	assert.equal(viewerDetail.canManage, false);
	const viewerCreate = await call(app.book.POST, "viewer", {
		method: "POST", path: "/api/contacts/book", body: { mailboxId: "mb-team", fields: { name: { full: "No" }, emails: ["newteam@x.test"] } },
	});
	assert.equal(viewerCreate.status, 404);
	const viewerDelete = await call(app.bookItem.DELETE, "viewer", { method: "DELETE", path: `/api/contacts/book/${alice.id}?mailboxId=mb-team`, params: { id: alice.id } });
	assert.equal(viewerDelete.status, 404);
	const viewerBlock = await call(app.bookBlock.POST, "viewer", {
		method: "POST", path: `/api/contacts/book/${alice.id}/block`, params: { id: alice.id }, body: { mailboxId: "mb-team", blocked: true },
	});
	assert.equal(viewerBlock.status, 404);
	const viewerPut = await call(app.bookItem.PUT, "viewer", {
		method: "PUT", path: `/api/contacts/book/${alice.id}?mailboxId=mb-team`, params: { id: alice.id }, body: { mailboxId: "mb-team", fields: { name: { full: "No" } } },
	});
	assert.equal(viewerPut.status, 404);
});

test("new contacts import a Gravatar only as the web avatar and never write it into the card", async (t) => {
	const store = new Map();
	const bucket = {
		async put(key, value, options = {}) {
			const bytes = value instanceof ArrayBuffer ? new Uint8Array(value.slice(0)) : typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
			store.set(key, { bytes, type: options.httpMetadata?.contentType ?? "application/octet-stream" });
		},
		async get(key) {
			const object = store.get(key);
			return object ? { arrayBuffer: async () => object.bytes.slice().buffer } : null;
		},
		async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key); },
	};
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		if (String(input).includes("gravatar.com")) {
			const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
			return new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Content-Length": String(bytes.length) } });
		}
		return originalFetch(input, init);
	};
	t.after(() => { globalThis.fetch = originalFetch; });
	const { call, sqlite } = await fixture(t, { bucket });
	const created = await call(app.book.POST, "admin", {
		method: "POST", path: "/api/contacts/book",
		body: { mailboxId: "mb-admin", fields: { name: { full: "Grav Person" }, emails: ["grav@example.test"] } },
	});
	assert.equal(created.status, 200, await created.clone().text());
	const createdBody = await created.json();
	assert.equal(createdBody.detail.hasAvatar, true);
	assert.ok(store.size > 0, "web avatar object stored");
	const contact = sqlite.prepare("SELECT avatar_key FROM contacts WHERE id = 'admin:grav@example.test'").get();
	assert.ok(contact.avatar_key, "avatar stored on the contact row");
	assert.ok(store.has(contact.avatar_key));
	const body = sqlite.prepare("SELECT body FROM dav_cards WHERE id = ?").get(createdBody.id).body;
	assert.ok(!body.includes("PHOTO"), "Gravatar is never put into the card");
	assert.ok(!body.includes("grav@example.test") || !body.includes("base64"), "card has no avatar bytes");
});

test("server card detail resolves related people and keeps last seen for collected contacts", async (t) => {
	const { call } = await fixture(t);
	const related = await (await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/card_related?mailboxId=mb-admin", params: { id: "card_related" } })).json();
	assert.deepEqual(related.related, { "uid-friend": { id: "card_friend", name: "Friend Person" } });
	const all = await (await call(app.book.GET, "admin", { path: "/api/contacts/book?mailboxId=mb-admin&scope=all" })).json();
	const collected = all.people.find((person) => person.primaryEmail === "carol@x.test");
	assert.match(collected.id, /^contact_/);
	assert.equal(collected.lastSeenAt, new Date(700 * 1000).toISOString());
	const detail = await (await call(app.bookItem.GET, "admin", { path: `/api/contacts/book/${collected.id}?mailboxId=mb-admin`, params: { id: collected.id } })).json();
	assert.equal(detail.contact.lastSeenAt, new Date(700 * 1000).toISOString());
});

test("contact letters fold umlauts under their base letter", () => {
	assert.equal(app.letterOf("Äpfel"), "A");
	assert.equal(app.letterOf("Öl"), "O");
	assert.equal(app.letterOf("Über"), "U");
	assert.equal(app.letterOf("Zoe"), "Z");
	assert.equal(app.letterOf("3M"), "#");
	assert.equal(app.letterOf("Łukasz"), "Ł");
});

test("partial or timestamp birthdays, units-only organizations and extra name components survive a real save", async (t) => {
	const { call, sqlite } = await fixture(t);
	const edge = await (await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/card_edge?mailboxId=mb-admin", params: { id: "card_edge" } })).json();
	const edgeSave = await call(app.bookItem.PUT, "admin", {
		method: "PUT", path: "/api/contacts/book/card_edge?mailboxId=mb-admin", params: { id: "card_edge" },
		body: { mailboxId: "mb-admin", expectedVersion: edge.version, fields: { note: "Only the note changes" } },
	});
	assert.equal(edgeSave.status, 200, await edgeSave.clone().text());
	let body = sqlite.prepare("SELECT body FROM dav_cards WHERE id = 'card_edge'").get().body;
	assert.ok(body.includes("BDAY:1985"), body);
	assert.ok(body.includes("ORG:Acme;Unit"), body);
	assert.ok(body.includes("X-EDGE:keep me"), body);
	assert.ok(body.includes("N:Silva;Ana;Maria;Dr.;PhD;Costa;Jr."), body);
	const renamed = await call(app.bookItem.PUT, "admin", {
		method: "PUT", path: "/api/contacts/book/card_edge?mailboxId=mb-admin", params: { id: "card_edge" },
		body: { mailboxId: "mb-admin", expectedVersion: (await edgeSave.json()).detail.version, fields: {
			name: { full: "Dr. Anna Silva Costa Jr.", given: "Anna", family: "Silva", additional: "Maria", prefix: "Dr.", suffix: "PhD" },
		} },
	});
	assert.equal(renamed.status, 200, await renamed.clone().text());
	const renamedDetail = await renamed.json();
	const components = renamedDetail.detail.card.name.components.map((part) => [part.kind, part.value]);
	assert.ok(components.some(([kind, value]) => kind === "surname2" && value === "Costa"), JSON.stringify(components));
	assert.ok(components.some(([kind, value]) => kind === "generation" && value === "Jr."), JSON.stringify(components));
	body = sqlite.prepare("SELECT body FROM dav_cards WHERE id = 'card_edge'").get().body;
	assert.ok(body.includes("BDAY:1985"), "birthday stays year-only");
	assert.ok(body.includes("ORG:Acme;Unit"), "organization units stay untouched");
	assert.ok(body.includes("X-EDGE:keep me"));

	const time = await (await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/card_ts?mailboxId=mb-admin", params: { id: "card_ts" } })).json();
	assert.equal(time.contact, null);
	const timeSave = await call(app.bookItem.PUT, "admin", {
		method: "PUT", path: "/api/contacts/book/card_ts?mailboxId=mb-admin", params: { id: "card_ts" },
		body: { mailboxId: "mb-admin", expectedVersion: time.version, fields: { note: "Keep my timestamp" } },
	});
	assert.equal(timeSave.status, 200, await timeSave.clone().text());
	assert.ok(sqlite.prepare("SELECT body FROM dav_cards WHERE id = 'card_ts'").get().body.includes("BDAY:19850607T120000Z"));
});

test("contact page review details stay in place: skeleton, search hook, keyboard, scope and templates", () => {
	const skeleton = read("../../../src/components/route-skeleton.tsx");
	const mailPrefixes = skeleton.match(/const MAIL_PREFIXES = \[([^\]]+)\]/)?.[1] ?? "";
	assert.ok(!mailPrefixes.includes("/contacts"), "contacts no longer uses the mail skeleton");
	assert.ok(skeleton.includes("function ContactsSkeleton()"));
	assert.ok(skeleton.includes('pathname === "/contacts"'));

	const list = read("../src/components/book/contacts-list.tsx");
	assert.ok(list.includes("data-mail-search-input"));
	assert.ok(list.includes("letterOf("));
	assert.ok(list.includes("group-hover:opacity-100"));
	assert.ok(list.includes("group-focus-within:opacity-100"));
	assert.ok(list.includes("focus-visible:opacity-100"));
	assert.ok(list.includes("pointer-fine:hidden"), "touch gets a small plus button");
	assert.ok(!list.includes('t("contacts.collected")'), "no badge squeezes the collected row address");
	assert.ok(list.includes('t("contacts.viewAll")'));
	assert.ok(list.includes("canManage &&"), "new contact is hidden without manage rights");

	const detail = read("../src/components/book/contact-detail.tsx");
	assert.ok(detail.includes("relationRows("));
	assert.ok(detail.includes("onOpenPerson"));
	assert.ok(detail.includes('t("contact.lastSeen")'));
	assert.ok(detail.includes("(!detail.hasCard || detail.delegate) && detail.contact?.lastSeenAt &&"), "unknown last seen is hidden");
	assert.ok(!detail.includes('? formatUserDate(detail.contact.lastSeenAt'), "no placeholder dash for unknown last seen");
	assert.ok(detail.includes('t("contacts.unblock")'));
	assert.ok(detail.includes('t("contacts.noneSelected")'));
	assert.ok(detail.includes("canManage &&"), "actions are hidden without manage rights");
	assert.ok(!detail.includes("uppercase tracking-wide"), "section headings use normal case");

	const edit = read("../src/components/book/contact-edit.tsx");
	assert.ok(edit.includes("diffFields("), "existing saves send only changed fields");
	assert.ok(edit.includes("confirmDestructive"));
	assert.ok(edit.includes('t("contacts.discardChanges")'));
	assert.ok(edit.includes('t("contacts.duplicateOpen")'));
	assert.ok(edit.includes("onOpenPerson(duplicate.id)"));
	assert.ok(edit.includes('t("contacts.field.moreNames")'));
	assert.ok(edit.includes('t("contacts.field.nickname")'));
	assert.ok(edit.includes('t("contacts.field.displayName")'));
	assert.ok(edit.includes("noValidate"));
	assert.ok(!edit.includes('type="url"'), "schemeless websites are not blocked by browser validation");
	assert.ok(edit.includes("onDetailSync") && edit.includes('t("contacts.error.photo")'), "photo errors stay visible");
	assert.ok(edit.indexOf('id="contact-form-given"') < edit.indexOf('t("contacts.field.moreNames")'), "first/last name come before the quiet more toggle");
	const selectCount = (edit.match(/<Select\b/g) ?? []).length;
	const sizedSelects = (edit.match(/className="min-h-10 py-2"/g) ?? []).length;
	assert.ok(selectCount >= 2 && sizedSelects === selectCount, "contact form selects carry their own height");
	const selectPrimitive = read("../../../src/design-system/primitives/select.tsx");
	assert.ok(!selectPrimitive.includes('!plain && !pill && density !== "compact" && "min-h-10 py-2"'), "Select default height is back to main");
	assert.ok(selectPrimitive.includes('density === "compact" && "min-h-7'), "compact Select keeps its own height");
	const ruleDialog = read("../../../src/components/settings/inbox-rule-dialog.tsx");
	assert.ok(ruleDialog.includes('containerClassName="h-10 shrink-0 max-md:h-11"'), "rule dialog keeps its own workaround");

	const page = read("../src/components/book/contacts-book-page.tsx");
	assert.ok(page.includes("${SCOPE_STORAGE_KEY}:${userId}:${mailboxId}"), "scope is stored per user and mailbox");
	assert.ok(page.includes("confirmDestructive") && page.includes('t("contacts.discardChanges")'));
	assert.ok(page.includes("const confirmDiscard = useCallback"), "editDirty confirmation is shared");
	assert.ok(page.includes('if (!skipDirtyCheck && (mode === "edit" || mode === "create") && editDirty)'), "clicking a row confirms discard while editing");
	assert.ok(page.includes('if (mode !== "view" && editDirty)'), "clicking New confirms discard while editing");
	assert.ok(page.includes("void confirmDiscard().then((ok) =>"), "select/open uses the shared confirmation");
	assert.ok(page.includes("typing) { (target as HTMLElement).blur(); return; }"), "Escape blurs a field before leaving edit");
	assert.ok(page.includes('closest("button, a, [role=\'button\']'), "Enter on a focused button does not open another row");
	assert.ok(page.includes("setPersonBlocked"));
	assert.ok(page.includes("canManage"), "read-only delegates cannot create");
	assert.ok(page.includes('key={`edit:${detail.id}`}'));

	const formUtils = read("../src/components/book/contact-form-utils.ts");
	assert.ok(formUtils.includes("contacts.error.website"));
	assert.ok(!formUtils.includes("return `https://${trimmed}`;\n}\n\n/** The ContactFields") || formUtils.includes("const websites = form.websites.map((value) => value.trim()).filter(Boolean)"));
});
