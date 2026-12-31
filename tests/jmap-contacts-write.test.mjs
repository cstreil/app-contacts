import assert from "node:assert/strict";
import test from "node:test";
import {
	buildRichContactCard, counting, decodeCard, getDb, importContacts, makeFixture, mirrorAvatarDeletedToCard, mirrorAvatarToCard, mirrorContactSaved, parseCard, setAvatarUploaded,
	photoDataUri, seedStep, syncImportedContactsToCards,
} from "./jmap-contacts-helpers.mjs";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89]);

test("ContactCard/set creates, updates and destroys cards and rejects invalid patches and properties", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call, env } = fixture;
	const created = await call("ContactCard/set", { create: { c1: { name: { full: "Ada Lovelace", components: [{ kind: "given", value: "Ada" }, { kind: "surname", value: "Lovelace" }] }, emails: { e1: { address: "ada@example.test", contexts: { work: true } } }, notes: { n1: { note: "old note" } }, keywords: { math: true }, vCardProps: [["x-keep", {}, "text", "keep me"]], "example.test:vendor": "kept" } } });
	assert.equal(created.notCreated, undefined, JSON.stringify(created));
	const id = created.created.c1.id;
	assert.equal(fixture.session.createdIds.c1, id);
	assert.equal(created.created.c1.addressBookIds["card-u1"], true);
	assert.match(created.created.c1.uid, /^urn:uuid:/);
	const row = sql.prepare("SELECT * FROM dav_cards WHERE id = ?").get(id);
	assert.equal(row.version, "3.0");
	assert.equal(row.uid, created.created.c1.uid);
	assert.equal(parseCard(row.body).uid, row.uid);
	assert.ok(row.body.includes("FN:Ada Lovelace"));
	assert.ok(row.body.includes("X-JSPROP;X-JSPTR=\"/example.test:vendor\""));
	const accepted = await call("ContactCard/set", {
		create: {
			c2: {
				uid: "full-uid", kind: "org", language: "en", prodId: "Test", relatedTo: { "urn:uuid:r": { relation: { friend: true } } },
				name: { full: "Full Person", components: [{ kind: "given", value: "Full" }, { kind: "surname", value: "Person" }], isOrdered: true, defaultSeparator: " " },
				nicknames: { n1: { name: "Nick" } }, organizations: { o1: { name: "Org", units: [{ name: "Unit" }] } },
				speakToAs: { grammaticalGender: "neuter", pronouns: { p1: { pronouns: "they/them" } } }, titles: { t1: { name: "Developer", kind: "title" } },
				emails: { e1: { address: "full@example.test" } }, onlineServices: { os1: { service: "Mastodon", uri: "https://example.test/@full", user: "@full" } },
				phones: { p1: { number: "tel:+1-555-0100", features: { voice: true } } }, preferredLanguages: { l1: { language: "en" } },
				calendars: { c1: { kind: "calendar", uri: "https://cal.example.test/full" } }, schedulingAddresses: { s1: { uri: "mailto:full@example.test" } },
				addresses: { a1: { full: "1 Main St", components: [{ kind: "name", value: "Main St" }] } }, cryptoKeys: { k1: { uri: "https://example.test/key" } },
				directories: { d1: { kind: "directory", uri: "ldap://ldap.example.test" } }, links: { l1: { uri: "https://example.test" } },
				media: { m1: { kind: "logo", uri: "https://example.test/logo.png" } }, localizations: { de: { "name/full": "Voller Name" } },
				anniversaries: { a1: { kind: "birth", date: { year: 1990, month: 5, day: 1 } } }, keywords: { a: true },
				notes: { n1: { note: "Note" } }, personalInfo: { p1: { kind: "hobby", value: "Chess", level: "high" } },
			},
		},
	});
	assert.equal(accepted.notCreated, undefined, JSON.stringify(accepted));
	const fullId = accepted.created.c2.id;
	const gotFull = (await call("ContactCard/get", { ids: [fullId] })).list[0];
	assert.equal(gotFull.uid, "full-uid");
	assert.equal(gotFull.localizations.de["name/full"], "Voller Name");
	assert.equal(gotFull.organizations.o1.name, "Org");
	const fullBody = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(fullId).body;
	assert.ok(parseCard(fullBody).uid);
	assert.equal(decodeCard(fullBody).card.localizations.de["name/full"], "Voller Name");

	// Patch validation.
	const arrayInterior = await call("ContactCard/set", { update: { [id]: { "name/components/0/value": "Grace" } } });
	assert.equal(arrayInterior.notUpdated[id].type, "invalidPatch");
	const missingParent = await call("ContactCard/set", { update: { [id]: { "emails/e2/address": "b@example.test" } } });
	assert.equal(missingParent.notUpdated[id].type, "invalidPatch");
	const overlap = await call("ContactCard/set", { update: { [id]: { emails: {}, "emails/e1/address": "b@example.test" } } });
	assert.equal(overlap.notUpdated[id].type, "invalidPatch");
	const dash = await call("ContactCard/set", { update: { [id]: { "emails/-": {} } } });
	assert.equal(dash.notUpdated[id].type, "invalidPatch");
	const unknown = await call("ContactCard/set", { update: { [id]: { "Bad-Name": true } } });
	assert.equal(unknown.notUpdated[id].type, "invalidProperties");
	const badValue = await call("ContactCard/set", { update: { [id]: { emails: { e1: { address: "not-an-email" } } } } });
	assert.equal(badValue.notUpdated[id].type, "invalidProperties");
	const badType = await call("ContactCard/set", { update: { [id]: { "created": "2020-01-01T00:00:00Z" } } });
	assert.equal(badType.notUpdated[id].type, "invalidProperties");
	assert.deepEqual(badType.notUpdated[id].properties, ["created"]);
	const badAddressBook = await call("ContactCard/set", { update: { [id]: { addressBookIds: { "card-other": true } } } });
	assert.equal(badAddressBook.notUpdated[id].type, "invalidProperties");
	const immutable = await call("ContactCard/set", { update: { [id]: { uid: "another" } } });
	assert.equal(immutable.notUpdated[id].type, "invalidProperties");
	assert.deepEqual(immutable.notUpdated[id].properties, ["uid"]);

	// Valid patch changes only the targeted line; unknown bytes stay byte-for-byte.
	const update = await call("ContactCard/set", { update: { [id]: { "emails/e1/address": "ada2@example.test", "notes/n1/note": "new note" } } });
	assert.equal(update.notUpdated, undefined, JSON.stringify(update));
	const afterRow = sql.prepare("SELECT * FROM dav_cards WHERE id = ?").get(id);
	for (const line of ["X-KEEP:keep me", "FN:Ada Lovelace", "N:Lovelace;Ada;;;;"]) assert.ok(afterRow.body.includes(line), line);
	assert.ok(afterRow.body.includes("ada2@example.test"));
	assert.ok(afterRow.body.includes("new note"));
	const updatedCard = (await call("ContactCard/get", { ids: [id] })).list[0];
	assert.equal(updatedCard.emails.e1.address, "ada2@example.test");
	assert.equal(updatedCard.notes.n1.note, "new note");
	// ifInState and no-op behavior.
	const stale = await call("ContactCard/set", { update: { [id]: { "notes/n1/note": "stale" } }, ifInState: created.oldState });
	assert.equal(stale.type, "stateMismatch");
	const noop = await call("ContactCard/set", { update: { [id]: { "notes/n1/note": "new note" } } });
	assert.equal(noop.notUpdated, undefined);
	assert.equal(noop.updated[id], null);
	// uid uniqueness.
	const dup = await call("ContactCard/set", { create: { c: { uid: "full-uid", name: { full: "Dup" } } } });
	assert.equal(dup.notCreated.c.type, "invalidProperties");
	assert.deepEqual(dup.notCreated.c.properties, ["uid"]);
	// Group card mirrors nothing.
	const contactsBeforeGroup = sql.prepare("SELECT count(*) AS n FROM contacts WHERE user_id = 'u1'").get().n;
	const group = await call("ContactCard/set", { create: { g: { uid: "group-uid", kind: "group", name: { full: "Family" }, members: { "full-uid": true } } } });
	assert.equal(group.notCreated, undefined);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM contacts WHERE user_id = 'u1'").get().n, contactsBeforeGroup);

	// Destroy keeps linked contacts unlinked and sends no mail.
	const manual = sql.prepare("INSERT INTO contacts (id, user_id, email, display_name, source, dav_card_id, created_at) VALUES ('u1:keep@example.test', 'u1', 'keep@example.test', 'Keep', 'manual', ?, 1)").run(id);
	void manual;
	const destroyed = await call("ContactCard/set", { destroy: [id] });
	assert.deepEqual(destroyed.destroyed, [id]);
	assert.equal(sql.prepare("SELECT dav_card_id FROM contacts WHERE id = 'u1:keep@example.test'").get()?.dav_card_id ?? null, null);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM outbound_jobs").get?.()?.n ?? 0, 0);
	const missing = await call("ContactCard/set", { destroy: [id] });
	assert.equal(missing.notDestroyed[id].type, "notFound");
	// A card id both updated and destroyed: destroy gets willDestroy, the update lands.
	const both = await call("ContactCard/set", { update: { [fullId]: { "notes/n1/note": "updated" } }, destroy: [fullId] });
	assert.ok(both.updated[fullId] === null || typeof both.updated[fullId]?.updated === "string");
	assert.equal(both.notDestroyed[fullId].type, "willDestroy");
	void env;
});

test("a concurrent edit loses the stale guard instead of being overwritten", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { call, sql } = fixture;
	const created = await call("ContactCard/set", { create: { c: { uid: "race-uid", name: { full: "Race" }, notes: { n1: { note: "base" } } } } });
	const id = created.created.c.id;
	const { proxy, stats } = counting(fixture.database);
	fixture.env.DB = proxy;
	stats.beforeBatch = () => {
		sql.prepare("UPDATE dav_cards SET updated_at = updated_at + 10 WHERE id = ?").run(id);
	};
	const lost = await call("ContactCard/set", { update: { [id]: { "notes/n1/note": "left" } } });
	assert.equal(lost.notUpdated[id].type, "invalidProperties");
	assert.match(lost.notUpdated[id].description, /refetch|changed/i);
	assert.equal(sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(id).body.includes("left"), false);
});

test("AddressBook/set updates allowed properties, logs through the trigger, and refuses create/destroy/sharing", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	const before = await call("AddressBook/get", {});
	const update = await call("AddressBook/set", { update: { "card-u1": { name: "Friends", description: "People", sortOrder: 5 } } });
	assert.equal(update.notUpdated, undefined, JSON.stringify(update));
	assert.notEqual(update.newState, update.oldState);
	const after = await call("AddressBook/get", {});
	assert.equal(after.list[0].name, "Friends");
	assert.equal(after.list[0].description, "People");
	assert.equal(after.list[0].sortOrder, 5);
	const changes = await call("AddressBook/changes", { sinceState: before.state });
	assert.deepEqual(changes.updated, ["card-u1"]);
	const noop = await call("AddressBook/set", { update: { "card-u1": { name: "Friends" } } });
	assert.equal(noop.updated["card-u1"], null);
	assert.equal(noop.newState, noop.oldState);
	const create = await call("AddressBook/set", { create: { b: { name: "New" } } });
	assert.equal(create.notCreated.b.type, "forbidden");
	const destroyEmpty = await call("AddressBook/set", { destroy: ["card-u1"] });
	assert.equal(destroyEmpty.notDestroyed["card-u1"].type, "forbidden");
	const card = await call("ContactCard/set", { create: { c: { uid: "ab-uid", name: { full: "In Book" } } } });
	const destroyFull = await call("AddressBook/set", { destroy: ["card-u1"] });
	assert.equal(destroyFull.notDestroyed["card-u1"].type, "addressBookHasContents");
	const destroyForce = await call("AddressBook/set", { destroy: ["card-u1"], onDestroyRemoveContents: true });
	assert.equal(destroyForce.notDestroyed["card-u1"].type, "forbidden");
	const shared = await call("AddressBook/set", { update: { "card-u1": { shareWith: { p: { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false } } } } });
	assert.equal(shared.notUpdated["card-u1"].type, "forbidden");
	const falseDefault = await call("AddressBook/set", { update: { "card-u1": { isDefault: false } } });
	assert.equal(falseDefault.notUpdated["card-u1"].type, "invalidProperties");
	const unknown = await call("AddressBook/set", { update: { "card-u1": { bogus: 1 } } });
	assert.equal(unknown.notUpdated["card-u1"].type, "invalidProperties");
	const badName = await call("AddressBook/set", { update: { "card-u1": { name: "" } } });
	assert.equal(badName.notUpdated["card-u1"].type, "invalidProperties");
	const longName = await call("AddressBook/set", { update: { "card-u1": { name: "é".repeat(128) } } });
	assert.equal(longName.notUpdated["card-u1"].type, "invalidProperties");
	const stale = await call("AddressBook/set", { update: { "card-u1": { name: "X" } }, ifInState: before.state });
	assert.equal(stale.type, "stateMismatch");
	assert.ok(card.created.c.id);
	void sql;
});

test("photo upload becomes a card blob and the same bytes over CardDAV and JMAP; bad images and quotas are refused", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call, bucket, env, dav } = fixture;
	await bucket.put("jmap-uploads/u1/upl_good", PNG.buffer, { httpMetadata: { contentType: "image/png" } });
	const created = await call("ContactCard/set", {
		create: { c: { uid: "photo-uid", name: { full: "Photo Person" }, emails: { e1: { address: "photo@example.test" } }, media: { m1: { kind: "photo", blobId: "up~upl_good", mediaType: "image/png" } } } },
	});
	assert.equal(created.notCreated, undefined, JSON.stringify(created));
	const id = created.created.c.id;
	const row = sql.prepare("SELECT * FROM dav_cards WHERE id = ?").get(id);
	const got = (await call("ContactCard/get", { ids: [id] })).list[0];
	const blob = got.media.m1;
	assert.equal(blob.uri, undefined);
	assert.equal(blob.mediaType, "image/png");
	assert.match(blob.blobId, /^cm~/);
	const read = await fixture.contactsArea.readBlob(fixture.ctxFor("u1"), blob.blobId);
	assert.ok(read);
	assert.equal(read.type, "image/png");
	assert.deepEqual(new Uint8Array(read.body), PNG);
	const davBody = await dav("GET", `/dav/addressbooks/u1/default/${row.name}`).then((response) => response.text());
	assert.equal(photoDataUri(davBody), `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`);
	assert.equal(photoDataUri(davBody), decodeCard(row.body).card.media.m1.uri);
	// Repeating the blobId in an update keeps working and rewrites only the media line.
	const patch = await call("ContactCard/set", { update: { [id]: { "media/m1/pref": 2 } } });
	assert.equal(patch.notUpdated, undefined, JSON.stringify(patch));
	const after = (await call("ContactCard/get", { ids: [id] })).list[0];
	assert.equal(after.media.m1.pref, 2);
	assert.equal(after.media.m1.blobId.startsWith("cm~"), true);
	// Bad image type and wrong magic are refused; so is an unknown upload.
	await bucket.put("jmap-uploads/u1/upl_text", new TextEncoder().encode("hello").buffer, { httpMetadata: { contentType: "text/plain" } });
	await bucket.put("jmap-uploads/u1/upl_fake", new Uint8Array([1, 2, 3, 4]).buffer, { httpMetadata: { contentType: "image/png" } });
	for (const blobId of ["up~upl_text", "up~upl_fake", "up~upl_missing"]) {
		const refused = await call("ContactCard/set", { create: { bad: { media: { m1: { kind: "photo", blobId } } } } });
		assert.equal(refused.notCreated.bad.type, "invalidProperties", blobId);
		assert.deepEqual(refused.notCreated.bad.properties, ["media"]);
	}
	// Too large body and overQuota.
	const huge = "x".repeat(1_048_576 + 10);
	const tooLarge = await call("ContactCard/set", { create: { big: { notes: { n1: { note: huge } } } } });
	assert.equal(tooLarge.notCreated.big.type, "tooLarge");
	const insert = sql.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES (?, 'u1', 'card:u1', ?, ?, 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:', '3.0', '', '[]', 100, 100, 100)");
	sql.exec("BEGIN");
	for (let i = 0; i < 5000; i++) insert.run(`card_full${i}`, `f${i}.vcf`, `uid-f${i}`);
	sql.exec("COMMIT");
	const over = await call("ContactCard/set", { create: { over: { uid: "over-uid", name: { full: "Over" } } } });
	assert.equal(over.notCreated.over.type, "overQuota");
	void env;
});

test("web avatar and card PHOTO stay one thing with loop protection and seeding of existing avatars", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call, bucket } = fixture;
	const contact = "u1:avatar@example.test";
	sql.prepare("INSERT INTO contacts (id, user_id, email, display_name, source, created_at) VALUES (?, 'u1', 'avatar@example.test', 'Avatar Person', 'manual', 1)").run(contact);
	await mirrorContactSaved(fixture.env, "u1", { id: contact, email: "avatar@example.test", displayName: "Avatar Person", davCardId: null });
	const contactRow = sql.prepare("SELECT dav_card_id FROM contacts WHERE id = ?").get(contact);
	const cardId = contactRow.dav_card_id;
	const key = "contact-avatars/u1/avatar%40example.test";
	await bucket.put(key, PNG.buffer, { httpMetadata: { contentType: "image/png" } });
	sql.prepare("UPDATE contacts SET avatar_key = ? WHERE id = ?").run(key, contact);
	await mirrorAvatarToCard(fixture.env, "u1", "avatar@example.test");
	const cardBody = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(cardId).body;
	assert.ok(JSON.stringify(decodeCard(cardBody).card.media).includes(`data:image/png;base64,${Buffer.from(PNG).toString("base64")}`));
	const seqBefore = sql.prepare("SELECT max(seq) AS seq FROM dav_changes WHERE collection_id = 'card:u1'").get().seq;
	// Same bytes again: no card write and no change entry.
	await bucket.put(key, PNG.buffer, { httpMetadata: { contentType: "image/png" } });
	const repeated = await mirrorAvatarToCard(fixture.env, "u1", "avatar@example.test");
	assert.equal(repeated, "same");
	assert.equal(sql.prepare("SELECT max(seq) AS seq FROM dav_changes WHERE collection_id = 'card:u1'").get().seq, seqBefore);
	// Removing the web avatar removes the card PHOTO; removing the card PHOTO removes the web avatar.
	await mirrorAvatarDeletedToCard(fixture.env, "u1", "avatar@example.test");
	assert.ok(!sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(cardId).body.includes("data:image/png"));
	// CardDAV PUT photo shows up as web avatar and JMAP blob.
	const name = sql.prepare("SELECT name FROM dav_cards WHERE id = ?").get(cardId).name;
	const bodyWithPhoto = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(cardId).body.replace("END:VCARD", `PHOTO;MEDIATYPE=image/png;PROP-ID=photo1:data:image/png;base64,${Buffer.from(PNG).toString("base64")}\r\nEND:VCARD`);
	const put = await fixture.putCard(name, bodyWithPhoto);
	assert.ok([204, 201].includes(put.status));
	const afterPut = sql.prepare("SELECT avatar_key FROM contacts WHERE id = ?").get(contact);
	const stored = await bucket.get(afterPut.avatar_key);
	assert.ok(stored);
	assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), PNG);
	// Removing PHOTO through CardDAV removes the web avatar too.
	const noPhoto = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(cardId).body.replace(/^PHOTO[^\r\n]*\r\n/m, "");
	const put2 = await fixture.putCard(name, noPhoto);
	assert.ok([204, 201].includes(put2.status));
	assert.equal(sql.prepare("SELECT avatar_key FROM contacts WHERE id = ?").get(contact).avatar_key, null);
	// An existing avatar whose origin is unknown is not copied by seeding; a person-uploaded one is.
	await bucket.put(key, PNG.buffer, { httpMetadata: { contentType: "image/png" } });
	sql.prepare("UPDATE contacts SET avatar_key = ? WHERE id = ?").run(key, contact);
	await seedStep(fixture.env, "u1");
	assert.ok(!sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(cardId).body.includes("data:image/png"));
	await setAvatarUploaded(fixture.env, contact, true);
	await seedStep(fixture.env, "u1");
	assert.ok(JSON.stringify(decodeCard(sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(cardId).body).card.media).includes("data:image/png;base64,"));
	void call;
});

test("imported contacts become cards immediately with details, groups of addresses make one card, existing cards are reused and 2000 contacts fit limits", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, env, call } = fixture;
	const imported = [];
	for (let i = 0; i < 100; i++) {
		const vcardText = `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Imported ${i}\r\nUID:import-${i}\r\nEMAIL;TYPE=INTERNET:imp${i}@example.test\r\nTEL;TYPE=CELL:+1 555 ${String(i).padStart(4, "0")}\r\nORG:Org ${i}\r\nTITLE:Role ${i}\r\nBDAY:19900101\r\nNOTE:Note ${i}\r\nADR;TYPE=HOME:;;Street ${i};City;;;Country\r\nEND:VCARD\r\n`;
		imported.push({ vcard: vcardText, hasPhoto: false });
	}
	// First import (10 cards) creates cards at once with details in the vCard.
	const first = await importContacts(getDb(env), { userId: "u1", body: { mailboxId: "mb", format: "vcard", items: imported.slice(0, 10) } });
	assert.equal(first.created, 10);
	await syncImportedContactsToCards(env, "u1", []);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE user_id = 'u1'").get().n, 10);
	const importedCard = sql.prepare("SELECT * FROM dav_cards WHERE body LIKE '%imp0@example.test%'").get();
	assert.ok(importedCard.body.includes("Phone") || importedCard.body.includes("TEL"));
	assert.ok(importedCard.body.includes("Org 0"));
	assert.ok(importedCard.body.includes("Role 0"));
	assert.ok(importedCard.body.includes("19900101"));
	assert.ok(importedCard.body.includes("Note 0"));
	assert.ok(importedCard.body.includes("Street 0"));
	assert.ok(sql.prepare("SELECT count(*) AS n FROM contacts WHERE dav_card_id = ?").get(importedCard.id).n >= 1);
	// A person with two addresses makes one card; an address already on a card makes no second card.
	const multi = `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Multi Person\r\nEMAIL:multi1@example.test\r\nEMAIL:multi2@example.test\r\nNOTE:multi\r\nEND:VCARD\r\n`;
	const single = `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Already Carded\r\nEMAIL:imp1@example.test\r\nEND:VCARD\r\n`;
	await importContacts(getDb(env), { userId: "u1", body: { mailboxId: "mb", format: "vcard", items: [{ vcard: multi, hasPhoto: false }, { vcard: single, hasPhoto: false }] } });
	const beforeCards = sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE user_id = 'u1'").get().n;
	await syncImportedContactsToCards(env, "u1", []);
	const multiCards = sql.prepare("SELECT * FROM dav_cards WHERE body LIKE '%multi1@example.test%'").all();
	assert.equal(multiCards.length, 1);
	assert.ok(multiCards[0].body.includes("multi2@example.test"));
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE user_id = 'u1'").get().n, beforeCards + 1);
	// 2000 contacts in 20 requests of 100, each within D1 parameters, no failures.
	const { proxy, stats } = counting(fixture.database);
	const previousDb = env.DB;
	env.DB = proxy;
	try {
		for (let batch = 0; batch < 20; batch++) {
			const items = [];
			for (let i = 0; i < 100; i++) {
				const n = 100 + batch * 100 + i;
				items.push({ vcard: `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Bulk ${n}\r\nEMAIL:bulk${n}@example.test\r\nEND:VCARD\r\n`, hasPhoto: false });
			}
			const result = await importContacts(getDb(env), { userId: "u1", body: { mailboxId: "mb", format: "vcard", items } });
			assert.equal(result.created, 100);
			await syncImportedContactsToCards(env, "u1", []);
		}
	} finally {
		env.DB = previousDb;
	}
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE user_id = 'u1' AND body LIKE '%bulk%'").get().n, 2000);
	assert.ok(stats.maxParams <= 100, `maxParams ${stats.maxParams}`);
	assert.ok(stats.maxSql < 100_000, `maxSql ${stats.maxSql}`);
	assert.ok(stats.queries < 4000, `queries ${stats.queries} for 2000 contacts`);
	assert.ok(imported.length === 100);
	void call;
	void buildRichContactCard;
});
