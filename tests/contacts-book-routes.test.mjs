import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("contacts-book-routes", `
	export * as book from "./extensions/plugin-app-contacts/src/routes/book.ts";
	export * as bookItem from "./extensions/plugin-app-contacts/src/routes/book-item.ts";
	export * as bookPromote from "./extensions/plugin-app-contacts/src/routes/book-promote.ts";
	export { createSession } from "./src/lib/auth/session.ts";
`);

const CARD_BODY = [
	"BEGIN:VCARD",
	"VERSION:3.0",
	"UID:uid-alice",
	"FN:Alice Example",
	"N:Example;Alice;;;",
	"EMAIL;TYPE=INTERNET:alice@x.test",
	"EMAIL;TYPE=INTERNET:alice+work@x.test",
	"TEL;TYPE=CELL:+1 555 0100",
	"ADR;TYPE=HOME:;;Main St 1;Town;;12345;Country",
	"ORG:Acme",
	"TITLE:Engineer",
	"BDAY:19800512",
	"NOTE:Old note",
	"X-CUSTOM:keep me",
	"END:VCARD",
	"",
].join("\r\n");

const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
		('admin', 'admin@example.com', 'hash', 'Admin', 'admin', 1),
		('delegate', 'delegate@example.com', 'hash', 'Delegate', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'admin', 'example.com', 'zone-1', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
		('mb-admin', 'admin', 'domain-1', 'admin', 'personal', 1),
		('mb-team', 'admin', 'domain-1', 'team', 'shared', 1);
	INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES
		('acc-1', 'mb-team', 'delegate', 'full_access', 1);
	INSERT INTO license_settings (id, instance_id, plan, state, features, updated_at) VALUES ('default', 'contacts-book-test', 'team', 'active', '[]', 1);
	INSERT INTO dav_collections (id, user_id, kind, dead_props, created_at, updated_at) VALUES ('card:admin', 'admin', 'addressbook', '{}', 1, 1);
	INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES
		('card_alice', 'admin', 'card:admin', 'alice.vcf', 'uid-alice', '${CARD_BODY.replace(/'/g, "''")}', '3.0', 'Alice Example', '["alice@x.test","alice+work@x.test"]', ${CARD_BODY.length}, 100, 100);
	INSERT INTO contacts (id, user_id, email, display_name, source, blocked, remote_content_allowed, dav_card_id, created_at) VALUES
		('admin:alice@x.test', 'admin', 'alice@x.test', 'Alice Example', 'manual', 0, 0, 'card_alice', 1),
		('admin:alice+work@x.test', 'admin', 'alice+work@x.test', 'Alice Example', 'manual', 0, 0, 'card_alice', 1),
		('admin:bob@x.test', 'admin', 'bob@x.test', 'Bob Collected', 'inbound', 0, 0, NULL, 1),
		('admin:carol@x.test', 'admin', 'carol@x.test', NULL, 'outbound', 0, 0, NULL, 1),
		('admin:secret@private.test', 'admin', 'secret@private.test', 'Secret Person', 'manual', 0, 0, NULL, 1);
	INSERT INTO contact_details (contact_id, details, updated_at) VALUES
		('admin:bob@x.test', '{"phones":[{"type":"cell","value":"+1 555 0200"}],"addresses":[{"type":"home","formatted":"Bob Street 2"}],"organization":"Bob Org","title":"Bob Title","birthday":"--05-12","note":"Imported Bob note"}', 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, cc_addr, subject, status, created_at) VALUES
		('mail-alice', 'admin', 'mb-admin', 'inbound', 'alice@x.test', 'admin@example.com', NULL, 'Hello from Alice', 'received', 200),
		('mail-team', 'admin', 'mb-team', 'inbound', 'alice@x.test', 'team@example.com', NULL, 'Team hello', 'received', 201);
`;

async function fixture(t, seed = SEED) {
	const fixtureDb = await newDatabase(t, seed);
	globalThis.__mailflareNodeEnv = fixtureDb.env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const tokens = {};
	for (const id of ["admin", "delegate"]) tokens[id] = await app.createSession(fixtureDb.env, id);
	async function call(handler, actor, input) {
		const url = `https://mail.test${input.path}`;
		const headers = { Authorization: `Bearer ${tokens[actor]}`, ...(input.body ? { "Content-Type": "application/json" } : {}) };
		return handler(new Request(url, { method: input.method ?? "GET", headers, body: input.body ? JSON.stringify(input.body) : undefined }), { params: Promise.resolve(input.params ?? {}) });
	}
	return { ...fixtureDb, call };
}

test("the address book lists cards as one person without card bodies, adds collected addresses only in all, and pages", async (t) => {
	const { call } = await fixture(t);
	const mine = await call(app.book.GET, "admin", { path: "/api/contacts/book?mailboxId=mb-admin&scope=mine" });
	assert.equal(mine.status, 200);
	const mineBody = await mine.json();
	assert.equal(mineBody.people.length, 1);
	assert.equal(mineBody.people[0].id, "card_alice");
	assert.deepEqual(mineBody.people[0].emails, ["alice@x.test", "alice+work@x.test"]);
	assert.equal(mineBody.people[0].hasCard, true);
	assert.equal(mineBody.counts.mine, 1);
	assert.equal(mineBody.counts.all, 4);
	assert.ok(!JSON.stringify(mineBody).includes("X-CUSTOM"));
	assert.ok(!JSON.stringify(mineBody).includes("BEGIN:VCARD"));

	const all = await (await call(app.book.GET, "admin", { path: "/api/contacts/book?mailboxId=mb-admin&scope=all" })).json();
	assert.equal(all.people.length, 4);
	const bob = all.people.find((person) => person.primaryEmail === "bob@x.test");
	assert.equal(bob.hasCard, false);
	assert.equal(bob.name, "Bob Collected");
	assert.match(bob.id, /^contact_/);
	assert.ok(!bob.id.includes("bob"));
	assert.equal(all.people.find((person) => person.primaryEmail === "carol@x.test").name, "carol@x.test");

	const page = await (await call(app.book.GET, "admin", { path: "/api/contacts/book?mailboxId=mb-admin&scope=all&limit=1&offset=1" })).json();
	assert.equal(page.total, 4);
	assert.equal(page.people.length, 1);
	assert.equal(page.offset, 1);
	assert.equal(page.limit, 1);
	const query = await (await call(app.book.GET, "admin", { path: "/api/contacts/book?mailboxId=mb-admin&scope=all&q=bob" })).json();
	assert.deepEqual(query.people.map((person) => person.id), [bob.id]);
	assert.equal(query.counts.all, 1);
});

test("card detail carries every field, the version and recent mail; collected contacts show imported details", async (t) => {
	const { call } = await fixture(t);
	const detailResponse = await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" } });
	assert.equal(detailResponse.status, 200);
	const detail = await detailResponse.json();
	assert.equal(detail.kind, "card");
	assert.equal(detail.name, "Alice Example");
	assert.equal(detail.card.uid, "uid-alice");
	assert.ok(detail.card.vCardProps.some((prop) => String(prop[0]).toLowerCase() === "x-custom"));
	assert.equal(detail.card.phones.phone1.number, "+1 555 0100");
	assert.equal(detail.version.includes(":"), true);
	assert.equal(detail.lastMails.length, 1);
	assert.equal(detail.lastMails[0].subject, "Hello from Alice");

	const collected = await (await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/contact:admin:bob@x.test?mailboxId=mb-admin", params: { id: "contact:admin:bob@x.test" } })).json();
	assert.equal(collected.kind, "contact");
	assert.equal(collected.hasCard, false);
	assert.equal(collected.card.phones.phone1.number, "+1 555 0200");
	assert.equal(collected.card.notes.note1.note, "Imported Bob note");
	assert.equal(collected.card.anniversaries.anniversary1.date.month, 5);
});

test("saving merges into the raw vCard, keeps unknown lines byte for byte, mirrors contacts and reports conflicts", async (t) => {
	const { call, sqlite } = await fixture(t);
	const before = await (await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" } })).json();
	const fields = {
		name: { full: "Alice Updated", given: "Alice", family: "Updated", additional: "", prefix: "", suffix: "" },
		emails: ["alice@x.test", "alice+work@x.test", "alice.new@x.test"],
		phones: [{ kind: "mobile", value: "+1 555 0199" }],
		addresses: [{ kind: "work", value: "New Street 5, New Town" }],
		organization: "New Org",
		title: "Lead",
		birthday: "--05-12",
		websites: ["https://alice.example"],
		note: "New note",
	};
	const saved = await call(app.bookItem.PUT, "admin", {
		method: "PUT", path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" },
		body: { mailboxId: "mb-admin", fields, expectedVersion: before.version },
	});
	assert.equal(saved.status, 200, await saved.clone().text());
	const savedBody = await saved.json();
	assert.equal(savedBody.ok, true);
	assert.equal(savedBody.detail.name, "Alice Updated");
	assert.notEqual(savedBody.detail.version, before.version);
	const row = sqlite.prepare("SELECT body, fn FROM dav_cards WHERE id = 'card_alice'").get();
	assert.ok(row.body.includes("X-CUSTOM:keep me"), row.body);
	assert.ok(row.body.includes("FN:Alice Updated"), row.body);
	assert.ok(row.body.toUpperCase().includes("TEL;TYPE=CELL:+1 555 0199"), row.body);
	assert.ok(row.body.includes("BDAY:--0512"), row.body);
	assert.ok(!row.body.includes("Old note"));
	const mirrored = sqlite.prepare("SELECT display_name, dav_card_id FROM contacts WHERE user_id = 'admin' AND email = 'alice.new@x.test'").get();
	assert.equal(mirrored.display_name, "Alice Updated");
	assert.equal(mirrored.dav_card_id, "card_alice");
	assert.equal(sqlite.prepare("SELECT display_name FROM contacts WHERE user_id = 'admin' AND email = 'alice@x.test'").get().display_name, "Alice Updated");

	// A phone changed the card in the meantime: the old version is refused with both versions.
	sqlite.prepare("UPDATE dav_cards SET body = replace(body, 'X-CUSTOM:keep me', 'X-CUSTOM:keep me' || char(13) || char(10) || 'X-PHONE:from phone'), updated_at = 300 WHERE id = 'card_alice'").run();
	const conflict = await call(app.bookItem.PUT, "admin", {
		method: "PUT", path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" },
		body: { mailboxId: "mb-admin", fields: { ...fields, note: "Mine after conflict" }, expectedVersion: savedBody.detail.version },
	});
	assert.equal(conflict.status, 409);
	const conflictBody = await conflict.json();
	assert.equal(conflictBody.conflict, true);
	assert.equal(conflictBody.current.card.uid, "uid-alice");
	assert.ok(JSON.stringify(conflictBody.current).toLowerCase().includes("x-phone"), "current version shown in conflict");
	// Forcing applies my fields to the latest card, keeping the phone's line.
	const forced = await call(app.bookItem.PUT, "admin", {
		method: "PUT", path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" },
		body: { mailboxId: "mb-admin", fields: { ...fields, note: "Mine after conflict" }, expectedVersion: savedBody.detail.version, force: true },
	});
	assert.equal(forced.status, 200, await forced.clone().text());
	const finalBody = sqlite.prepare("SELECT body FROM dav_cards WHERE id = 'card_alice'").get().body;
	assert.ok(finalBody.includes("X-PHONE:from phone"));
	assert.ok(finalBody.includes("X-CUSTOM:keep me"));
	assert.ok(finalBody.includes("Mine after conflict"));
});

test("collected contacts are promoted or saved into cards; delete explains and optionally removes mail suggestions", async (t) => {
	const { call, sqlite } = await fixture(t);
	const promoted = await call(app.bookPromote.POST, "admin", {
		method: "POST", path: "/api/contacts/book/contact:admin:bob@x.test/promote", params: { id: "contact:admin:bob@x.test" }, body: { mailboxId: "mb-admin" },
	});
	assert.equal(promoted.status, 200, await promoted.clone().text());
	const promotedBody = await promoted.json();
	assert.equal(promotedBody.ok, true);
	assert.equal(promotedBody.id.startsWith("card_"), true);
	const bobContact = sqlite.prepare("SELECT dav_card_id, source FROM contacts WHERE id = 'admin:bob@x.test'").get();
	assert.equal(bobContact.dav_card_id, promotedBody.id);
	assert.equal(bobContact.source, "manual");
	const bobCard = sqlite.prepare("SELECT body FROM dav_cards WHERE id = ?").get(promotedBody.id).body;
	assert.ok(bobCard.includes("Imported Bob note"));
	assert.ok(bobCard.includes("BDAY"));
	assert.equal(promotedBody.detail.hasCard, true);

	// Creating a new person makes a card straight away.
	const created = await call(app.book.POST, "admin", {
		method: "POST", path: "/api/contacts/book",
		body: { mailboxId: "mb-admin", fields: { name: { full: "New Person", given: "New", family: "Person" }, emails: ["new@x.test"], phones: [{ kind: "home", value: "+1 555 0300" }], addresses: [], websites: [], organization: "", title: "", birthday: "", note: "" } },
	});
	assert.equal(created.status, 200, await created.clone().text());
	const createdBody = await created.json();
	assert.equal(createdBody.ok, true);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_cards WHERE id = ?").get(createdBody.id).n, 1);

	// Deleting the card keeps the address as a collected mail suggestion unless alsoFromMail is chosen.
	const deleted = await call(app.bookItem.DELETE, "admin", { method: "DELETE", path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" } });
	assert.equal(deleted.status, 200);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_cards WHERE id = 'card_alice'").get().n, 0);
	const aliceContact = sqlite.prepare("SELECT dav_card_id FROM contacts WHERE id = 'admin:alice@x.test'").get();
	assert.equal(aliceContact.dav_card_id, null);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM contacts WHERE id = 'admin:alice@x.test'").get().n, 1);

	const createdDeleted = await call(app.bookItem.DELETE, "admin", { method: "DELETE", path: `/api/contacts/book/${createdBody.id}?mailboxId=mb-admin&alsoFromMail=1`, params: { id: createdBody.id } });
	assert.equal(createdDeleted.status, 200);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM contacts WHERE email = 'new@x.test' AND user_id = 'admin'").get().n, 0);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_cards WHERE id = ?").get(createdBody.id).n, 0);

	// Editing a collected contact through PUT also turns it into a card.
	const savedCollected = await call(app.bookItem.PUT, "admin", {
		method: "PUT", path: "/api/contacts/book/contact:admin:carol@x.test?mailboxId=mb-admin", params: { id: "contact:admin:carol@x.test" },
		body: { mailboxId: "mb-admin", fields: { name: { full: "Carol Person" }, emails: ["carol@x.test"], phones: [], addresses: [], organization: "", title: "", birthday: "", websites: [], note: "" } },
	});
	assert.equal(savedCollected.status, 200, await savedCollected.clone().text());
	const savedBody = await savedCollected.json();
	assert.equal(savedBody.detail.hasCard, true);
	assert.equal(sqlite.prepare("SELECT dav_card_id FROM contacts WHERE id = 'admin:carol@x.test'").get().dav_card_id, savedBody.detail.id);
});

test("shared-mailbox delegates only see and change what the old Contacts API allowed, never card details", async (t) => {
	const { call, sqlite } = await fixture(t);
	const list = await (await call(app.book.GET, "delegate", { path: "/api/contacts/book?mailboxId=mb-team&scope=all" })).json();
	assert.equal(list.delegate, true);
	assert.equal(list.canManage, true);
	assert.match(list.people[0].id, /^contact_/);
	assert.deepEqual(list.people.map((person) => person.primaryEmail), ["alice@x.test"]);
	assert.equal(list.people[0].hasCard, false);
	assert.equal(list.counts.mine, 0);
	const mine = await (await call(app.book.GET, "delegate", { path: "/api/contacts/book?mailboxId=mb-team&scope=mine" })).json();
	assert.equal(mine.people.length, 0);

	const cardDetail = await call(app.bookItem.GET, "delegate", { path: "/api/contacts/book/card_alice?mailboxId=mb-team", params: { id: "card_alice" } });
	assert.equal(cardDetail.status, 404);
	const contactDetailResponse = await call(app.bookItem.GET, "delegate", { path: "/api/contacts/book/contact:admin:alice@x.test?mailboxId=mb-team", params: { id: "contact:admin:alice@x.test" } });
	assert.equal(contactDetailResponse.status, 200);
	const delegateDetail = await contactDetailResponse.json();
	assert.equal(delegateDetail.delegate, true);
	assert.equal(delegateDetail.canManage, true);
	assert.equal(delegateDetail.card, null);
	assert.ok(!JSON.stringify(delegateDetail).includes("555 0100"));
	assert.ok(!JSON.stringify(delegateDetail).includes("Old note"));

	const hidden = await call(app.bookItem.GET, "delegate", { path: "/api/contacts/book/contact:admin:secret@private.test?mailboxId=mb-team", params: { id: "contact:admin:secret@private.test" } });
	assert.equal(hidden.status, 404);
	const put = await call(app.bookItem.PUT, "delegate", { method: "PUT", path: "/api/contacts/book/card_alice?mailboxId=mb-team", params: { id: "card_alice" }, body: { mailboxId: "mb-team", fields: { note: "nope" } } });
	assert.equal(put.status, 403);
	const promote = await call(app.bookPromote.POST, "delegate", { method: "POST", path: "/api/contacts/book/contact:admin:alice@x.test/promote", params: { id: "contact:admin:alice@x.test" }, body: { mailboxId: "mb-team" } });
	assert.equal(promote.status, 403);
	const create = await call(app.book.POST, "delegate", { method: "POST", path: "/api/contacts/book", body: { mailboxId: "mb-team", fields: { name: { full: "X" }, emails: ["x@x.test"] } } });
	assert.equal(create.status, 403);
	const deleteCard = await call(app.bookItem.DELETE, "delegate", { method: "DELETE", path: "/api/contacts/book/card_alice?mailboxId=mb-team", params: { id: "card_alice" } });
	assert.equal(deleteCard.status, 404);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_cards WHERE id = 'card_alice'").get().n, 1);
});

test("an old database without the 0129 triggers and without an address book row still lists and saves", async (t) => {
	const seed = SEED.replace("INSERT INTO dav_collections (id, user_id, kind, dead_props, created_at, updated_at) VALUES ('card:admin', 'admin', 'addressbook', '{}', 1, 1);", "");
	const { call, sqlite } = await fixture(t, seed);
	sqlite.exec("DROP TRIGGER IF EXISTS dav_changes_collections_ai");
	sqlite.exec("DROP TRIGGER IF EXISTS dav_changes_collections_au");
	sqlite.exec("DROP TRIGGER IF EXISTS dav_changes_collections_ad");
	const list = await call(app.book.GET, "admin", { path: "/api/contacts/book?mailboxId=mb-admin&scope=all" });
	assert.equal(list.status, 200);
	const detail = await (await call(app.bookItem.GET, "admin", { path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" } })).json();
	const saved = await call(app.bookItem.PUT, "admin", {
		method: "PUT", path: "/api/contacts/book/card_alice?mailboxId=mb-admin", params: { id: "card_alice" },
		body: { mailboxId: "mb-admin", expectedVersion: detail.version, fields: { note: "Saved on old DB" } },
	});
	assert.equal(saved.status, 200, await saved.clone().text());

	const promoted = await call(app.bookPromote.POST, "admin", {
		method: "POST", path: "/api/contacts/book/contact:admin:bob@x.test/promote", params: { id: "contact:admin:bob@x.test" }, body: { mailboxId: "mb-admin" },
	});
	assert.equal(promoted.status, 200, await promoted.clone().text());
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM dav_collections WHERE id = 'card:admin'").get().n, 1);
});
