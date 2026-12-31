import assert from "node:assert/strict";
import test from "node:test";
import {
	buildPlainContactCard, buildRichContactCard, counting, decodeCard, encodeCardUpdate, getDb, importContacts, loadContactStates,
	makeFixture, mergeDetailsIntoCard, mirrorAvatarToCard, mirrorContactSaved, parseCard, removeCardEmail, renameCard, saveManualContact,
	runContactSeeding, seedStep, setAvatarUploaded, syncImportedContactsToCards, vcard,
} from "./jmap-contacts-helpers.mjs";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89]);
const PNG2 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x8a]);
const BOOK = "/dav/addressbooks/u1/default/";

const addContact = (sql, email, options = {}) => {
	const userId = options.userId ?? "u1";
	const source = options.source ?? "manual";
	const id = options.id ?? `${userId}:${email}`;
	const name = options.name ?? null;
	sql.prepare("INSERT INTO contacts (id, user_id, email, display_name, avatar_key, source, blocked, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)").run(id, userId, email, name, options.avatarKey ?? null, source, options.createdAt ?? 1);
	return id;
};

const insertCard = (sql, body, options = {}) => {
	const parsed = parseCard(body);
	assert.ok(!("error" in parsed), "test card must parse");
	const id = options.id ?? `card_${crypto.randomUUID().slice(0, 8)}`;
	sql.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES (?, ?, 'card:u1', ?, ?, ?, ?, ?, ?, ?, 1, 1)").run(
		id, "u1", options.name ?? `${id}.vcf`, parsed.uid, body, parsed.version, parsed.fn, JSON.stringify(parsed.emails), new TextEncoder().encode(body).byteLength,
	);
	return id;
};

const propfind = (fixture) => fixture.dav("PROPFIND", BOOK, { headers: { Depth: "1" } });
const bodyOfCard = (sql, where) => sql.prepare(`SELECT * FROM dav_cards WHERE ${where}`).get();
const resetStats = (stats) => {
	stats.queries = 0;
	stats.maxParams = 0;
	stats.maxRows = 0;
	stats.maxSql = 0;
	stats.sqls = [];
};

test("1: a deleted card or removed address is never recreated automatically; only web save or explicit import restores it", async (t) => {
	const fixture = await makeFixture(t);
	const { sql, env } = fixture;
	addContact(sql, "keep@example.test", { name: "Keep" });
	addContact(sql, "gone@example.test", { name: "Gone" });
	await (await propfind(fixture)).text();
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 2);
	let card = bodyOfCard(sql, "body LIKE '%gone@example.test%'");
	const uid = card.uid;
	const name = card.name;
	assert.equal((await fixture.delCard(name)).status, 204);
	assert.deepEqual(await loadContactStates(env, ["u1:gone@example.test"]), new Map([["u1:gone@example.test", { cardBlocked: true, avatarUploaded: false }]]));
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%gone@example.test%'").get().n, 0);
	for (let i = 0; i < 3; i++) await runContactSeeding(env);
	await seedStep(env, "u1");
	await syncImportedContactsToCards(env, "u1", []);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%gone@example.test%'").get().n, 0, "cron, seeding and import sync leave a deleted contact deleted");
	// The contact stays for the composer.
	assert.ok(sql.prepare("SELECT id, dav_card_id FROM contacts WHERE id = 'u1:gone@example.test'").get());
	// An automatic contact update (mail collection sets display_name/source) does not clear the block.
	sql.prepare("UPDATE contacts SET display_name = 'Mail Collected New Name', source = 'manual' WHERE id = 'u1:gone@example.test'").run();
	await runContactSeeding(env);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%gone@example.test%'").get().n, 0);
	assert.equal((await loadContactStates(env, ["u1:gone@example.test"])).get("u1:gone@example.test").cardBlocked, true);
	// Editing/saving it in the web app clears the block and makes a card.
	const savedWeb = await saveManualContact(getDb(env), { userId: "u1", email: "gone@example.test", displayName: "Gone Revised" });
	await mirrorContactSaved(env, "u1", savedWeb);
	const restored = bodyOfCard(sql, "body LIKE '%gone@example.test%'");
	assert.ok(restored);
	assert.ok(restored.body.includes("FN:Gone Revised"));
	assert.equal((await loadContactStates(env, ["u1:gone@example.test"])).get("u1:gone@example.test").cardBlocked, false);
	// Delete it and put the same uid back on the phone: one card, linked again, not blocked.
	assert.equal((await fixture.delCard(restored.name)).status, 204);
	const same = await fixture.putCard(restored.name, vcard(["FN:Gone Again", "EMAIL:gone@example.test"], { uid: restored.uid }));
	assert.equal(same.status, 201);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE uid = ?").get(restored.uid).n, 1);
	void uid;
	assert.ok(sql.prepare("SELECT dav_card_id FROM contacts WHERE id = 'u1:gone@example.test'").get().dav_card_id);
	assert.equal((await loadContactStates(env, ["u1:gone@example.test"])).get("u1:gone@example.test").cardBlocked, false);
	// Delete before seeding: the card is made and deleted on the phone before the first CardDAV read; seeding skips it.
	const early = await makeFixture(t);
	addContact(early.sql, "early@example.test", { name: "Early" });
	assert.equal((await early.putCard("early.vcf", vcard(["FN:Early", "EMAIL:early@example.test"], { uid: "early-uid" }))).status, 201);
	assert.equal((await early.delCard("early.vcf")).status, 204);
	addContact(early.sql, "survivor@example.test", { name: "Survivor" });
	await (await propfind(early)).text();
	assert.equal(early.sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 1);
	assert.ok(early.sql.prepare("SELECT body FROM dav_cards").get().body.includes("survivor@example.test"));
	// Delete during seeding: a card deleted between seeding steps stays gone through the rest of seeding and cron.
	const during = await makeFixture(t);
	for (let i = 0; i < 30; i++) addContact(during.sql, `step${String(i).padStart(2, "0")}@example.test`, { name: `Step ${i}` });
	await (await propfind(during)).text();
	assert.equal(during.sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 24);
	const duringCard = during.sql.prepare("SELECT name FROM dav_cards WHERE body LIKE '%step00@example.test%'").get();
	assert.equal((await during.delCard(duringCard.name)).status, 204);
	for (let i = 0; i < 5 && during.sql.prepare("SELECT seeded_at AS at FROM dav_collections WHERE id = 'card:u1'").get()?.at == null; i++) await runContactSeeding(during.env);
	assert.ok(during.sql.prepare("SELECT seeded_at AS at FROM dav_collections WHERE id = 'card:u1'").get().at);
	assert.equal(during.sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 29);
	assert.equal(during.sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%step00@example.test%'").get().n, 0);
	assert.equal((await loadContactStates(during.env, ["u1:step00@example.test"])).get("u1:step00@example.test").cardBlocked, true);
	await runContactSeeding(during.env);
	await syncImportedContactsToCards(during.env, "u1", []);
	assert.equal(during.sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 29);
	// Two addresses on one card: removing one marks only that one; deleting the card marks both; explicit import restores one.
	const two = await makeFixture(t, { seededBook: true });
	const put = await two.putCard("pair.vcf", vcard(["FN:Pair", "EMAIL:one@example.test", "EMAIL:two@example.test"], { uid: "pair-uid" }));
	assert.equal(put.status, 201);
	assert.equal((await two.putCard("pair.vcf", vcard(["FN:Pair", "EMAIL:two@example.test"], { uid: "pair-uid" }))).status, 204);
	assert.equal((await loadContactStates(two.env, ["u1:one@example.test", "u1:two@example.test"])).get("u1:one@example.test").cardBlocked, true);
	assert.equal((await loadContactStates(two.env, ["u1:one@example.test", "u1:two@example.test"])).get("u1:two@example.test")?.cardBlocked ?? false, false);
	assert.equal((await two.delCard("pair.vcf")).status, 204);
	assert.equal((await loadContactStates(two.env, ["u1:one@example.test", "u1:two@example.test"])).get("u1:two@example.test").cardBlocked, true);
	await runContactSeeding(two.env);
	assert.equal(two.sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 0);
	// The phone can put the same uid back on its own (without a web edit); the contact links and is unblocked.
	assert.equal((await two.putCard("pair.vcf", vcard(["FN:Pair Again", "EMAIL:two@example.test"], { uid: "pair-uid" }))).status, 201);
	assert.equal(two.sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE uid = 'pair-uid'").get().n, 1);
	assert.equal(two.sql.prepare("SELECT dav_card_id FROM contacts WHERE id = 'u1:two@example.test'").get().dav_card_id != null, true);
	assert.equal((await loadContactStates(two.env, ["u1:one@example.test", "u1:two@example.test"])).get("u1:two@example.test").cardBlocked, false);
	assert.equal((await two.delCard("pair.vcf")).status, 204);
	assert.equal((await loadContactStates(two.env, ["u1:one@example.test", "u1:two@example.test"])).get("u1:two@example.test").cardBlocked, true);
	await importContacts(getDb(two.env), { userId: "u1", body: { mailboxId: "mb", format: "vcard", items: [{ vcard: "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:One\r\nEMAIL:one@example.test\r\nEND:VCARD\r\n", hasPhoto: false }] } });
	await syncImportedContactsToCards(two.env, "u1", ["one@example.test"]);
	assert.equal(two.sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 1);
	assert.ok(two.sql.prepare("SELECT body FROM dav_cards").get().body.includes("one@example.test"));
	assert.equal((await loadContactStates(two.env, ["u1:one@example.test"])).get("u1:one@example.test").cardBlocked, false);
	assert.equal((await loadContactStates(two.env, ["u1:two@example.test"])).get("u1:two@example.test").cardBlocked, true);
});

test("2-4: cards from import and web are plain vCard 3.0 with real ADR components and 3.0 photos; JSPROP only for non-native data", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, env, bucket } = fixture;
	const importVcard = [
		"BEGIN:VCARD", "VERSION:3.0", "FN:Max Muster", "N:Muster;Max;;;", "EMAIL;TYPE=INTERNET:max@example.test",
		"TEL;TYPE=CELL:+49 555 0100", "ADR;TYPE=HOME:;;Street 1, Town;;;;", "ORG:Example GmbH", "TITLE:Engineer",
		"BDAY:19900101", "NOTE:Hello from import", "END:VCARD", "",
	].join("\r\n");
	await importContacts(getDb(env), { userId: "u1", body: { mailboxId: "mb", format: "vcard", items: [{ vcard: importVcard, hasPhoto: false }] } });
	await syncImportedContactsToCards(env, "u1", ["max@example.test"]);
	const imported = bodyOfCard(sql, "body LIKE '%max@example.test%'");
	for (const line of [
		"N:Muster;Max;;;", "EMAIL;TYPE=INTERNET:max@example.test", "TEL;TYPE=CELL:+49 555 0100",
		"ADR;TYPE=HOME:;;Street 1\\, Town;;;;", "ORG:Example GmbH", "TITLE:Engineer", "BDAY:19900101", "NOTE:Hello from import",
	]) assert.ok(imported.body.includes(`${line}\r\n`), line);
	for (const forbidden of ["X-JSPROP", "JSPROP", "JSCOMPS", "SORT-AS", "PROP-ID", "LABEL=", "MEDIATYPE", "data:image"]) assert.ok(!imported.body.includes(forbidden), forbidden);
	assert.deepEqual(decodeCard(imported.body).card.addresses.address1.components, [{ kind: "name", value: "Street 1, Town" }]);
	// Web-uploaded photo: plain PHOTO;ENCODING=b;TYPE=PNG (no data URI, no MEDIATYPE/PROP-ID).
	const maxKey = "contact-avatars/u1/max%40example.test";
	await bucket.put(maxKey, PNG.buffer, { httpMetadata: { contentType: "image/png" } });
	sql.prepare("UPDATE contacts SET avatar_key = ? WHERE id = 'u1:max@example.test'").run(maxKey);
	await setAvatarUploaded(env, "u1:max@example.test", true);
	await mirrorAvatarToCard(env, "u1", "max@example.test");
	const withPhoto = bodyOfCard(sql, "body LIKE '%max@example.test%'").body;
	assert.ok(withPhoto.includes("PHOTO;ENCODING=b;TYPE=PNG:"));
	for (const forbidden of ["MEDIATYPE", "data:image", "PROP-ID=media", "X-JSPROP"]) assert.ok(!withPhoto.includes(forbidden), forbidden);
	// Web-created card is equally plain.
	addContact(sql, "web@example.test", { name: "Web Person" });
	await mirrorContactSaved(env, "u1", { id: "u1:web@example.test", email: "web@example.test", displayName: "Web Person", davCardId: null });
	const web = bodyOfCard(sql, "body LIKE '%web@example.test%'").body;
	assert.ok(web.includes("FN:Web Person\r\nN:Person;Web;;;\r\nEMAIL;TYPE=INTERNET:web@example.test\r\n"));
	for (const forbidden of ["X-JSPROP", "JSCOMPS", "SORT-AS", "PROP-ID", "LABEL="]) assert.ok(!web.includes(forbidden), forbidden);
	// JMAP writes use JSPROP only for data with no native form; native address/photo lines stay plain.
	const dataUri = `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;
	const created = await fixture.call("ContactCard/set", {
		create: { c: { name: { full: "Native Person", components: [{ kind: "surname", value: "Person" }, { kind: "given", value: "Native" }] }, emails: { e1: { address: "native@example.test" } }, addresses: { a1: { full: "Only Full Street" } }, media: { m1: { kind: "photo", uri: dataUri, mediaType: "image/png" } }, localizations: { de: { "name/full": "Deutsch" } } } },
	});
	assert.equal(created.notCreated, undefined, JSON.stringify(created));
	const nativeBody = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(created.created.c.id).body;
	assert.equal((nativeBody.match(/X-JSPROP/g) ?? []).length, 1, nativeBody);
	assert.ok(nativeBody.includes('X-JSPROP;X-JSPTR="/localizations"'));
	assert.ok(nativeBody.includes("ADR;LABEL=Only Full Street;"));
	assert.ok(nativeBody.includes(":;;Only Full Street;;;;"));
	assert.match(nativeBody, /PHOTO;ENCODING=b;TYPE=PNG(?:;|:)/);
	assert.ok(!nativeBody.includes("data:image"));
	const updated = await fixture.call("ContactCard/set", { update: { [created.created.c.id]: { phones: { p1: { number: "+1 555 0100" } } } } });
	assert.equal(updated.notUpdated, undefined, JSON.stringify(updated));
	const afterUpdate = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(created.created.c.id).body;
	assert.ok(afterUpdate.includes("TEL"));
	assert.equal((afterUpdate.match(/X-JSPROP/g) ?? []).length, 1);
	assert.ok(!afterUpdate.includes("JSCOMPS"));
});

test("2: native lines win over stale JSPROP; web rename/email removal drop it and JMAP writes clean it up", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	const staleBody = [
		"BEGIN:VCARD", "VERSION:3.0", "UID:stale-uid", "FN:Erika Neu", "N:Neu;Erika;;;", "EMAIL:new@example.test",
		'X-JSPROP;X-JSPTR="/name":{"full":"Max Muster","components":[{"kind":"surname","value":"Muster"},{"kind":"given","value":"Max"}]}',
		'X-JSPROP;X-JSPTR="/emails":{"email1":{"address":"old@example.test"}}', "END:VCARD", "",
	].join("\r\n");
	const id = insertCard(sql, staleBody, { id: "card_stale", uid: "stale-uid", name: "stale.vcf" });
	const got = (await call("ContactCard/get", { ids: [id] })).list[0];
	assert.equal(got.name.full, "Erika Neu");
	assert.equal(got.emails.email1.address, "new@example.test");
	assert.equal(got.vCardProps, undefined);
	// A phone edit that keeps the stale lines still reads the native name.
	const phoneBody = staleBody.replace("FN:Erika Neu", "FN:Erika Phone").replace("N:Neu;Erika;;;", "N:Phone;Erika;;;");
	assert.equal((await fixture.putCard("stale.vcf", phoneBody)).status, 204);
	assert.equal((await call("ContactCard/get", { ids: [id] })).list[0].name.full, "Erika Phone");
	// A JMAP write of an unrelated property removes the stale lines and keeps native data.
	const patched = await call("ContactCard/set", { update: { [id]: { notes: { n1: { note: "keep" } } } } });
	assert.equal(patched.notUpdated, undefined, JSON.stringify(patched));
	const cleaned = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(id).body;
	assert.ok(!cleaned.includes("JSPROP"));
	assert.ok(cleaned.includes("FN:Erika Phone"));
	assert.ok(cleaned.includes("EMAIL:new@example.test"));
	// Web rename and email removal strip their stale JSPROP lines directly.
	const renamed = renameCard(staleBody, "Grace Hopper");
	assert.ok(renamed.includes("FN:Grace Hopper"));
	assert.ok(!renamed.includes('"/name"'));
	const removed = removeCardEmail(staleBody, "new@example.test");
	assert.ok(!removed.includes('"/emails"'));
});

test("5-6: uploaded photos sync once without loops; unknown/Gravatar avatars are never copied", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, env, bucket, call } = fixture;
	assert.equal((await fixture.putCard("shared.vcf", vcard(["FN:Shared", "EMAIL:a@example.test", "EMAIL:b@example.test"], { uid: "shared-uid" }))).status, 201);
	const shared = bodyOfCard(sql, "uid = 'shared-uid'");
	const keyA = "contact-avatars/u1/a%40example.test";
	const keyB = "contact-avatars/u1/b%40example.test";
	await bucket.put(keyA, PNG.buffer, { httpMetadata: { contentType: "image/png" } });
	await bucket.put(keyB, PNG2.buffer, { httpMetadata: { contentType: "image/png" } });
	sql.prepare("UPDATE contacts SET avatar_key = ? WHERE id = 'u1:a@example.test'").run(keyA);
	sql.prepare("UPDATE contacts SET avatar_key = ? WHERE id = 'u1:b@example.test'").run(keyB);
	await setAvatarUploaded(env, "u1:a@example.test", true);
	await setAvatarUploaded(env, "u1:b@example.test", true);
	await seedStep(env, "u1");
	const first = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(shared.id).body;
	assert.ok(first.includes("PHOTO;ENCODING=b;TYPE=PNG:"));
	const firstUri = (await import("./jmap-contacts-helpers.mjs")).photoDataUri(first);
	assert.equal((first.match(/PHOTO;/g) ?? []).length, 1);
	const seq = sql.prepare("SELECT max(seq) AS seq FROM dav_changes WHERE collection_id = 'card:u1'").get().seq;
	for (let i = 0; i < 5; i++) await seedStep(env, "u1");
	for (let i = 0; i < 10; i++) await runContactSeeding(env);
	assert.equal(sql.prepare("SELECT max(seq) AS seq FROM dav_changes WHERE collection_id = 'card:u1'").get().seq, seq, "no repeated photo writes/change entries");
	assert.equal((await import("./jmap-contacts-helpers.mjs")).photoDataUri(sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(shared.id).body), firstUri);
	// A stale contact avatar cannot overwrite the card's photo, and a phone removal is not restored by cron/seeding.
	const photo2 = PNG2;
	const withPhonePhoto = (await import("./jmap-contacts-helpers.mjs")).cardBodyWithPhoto(first, `data:image/png;base64,${Buffer.from(photo2).toString("base64")}`, "image/png");
	assert.ok(withPhonePhoto);
	assert.equal((await fixture.putCard("shared.vcf", withPhonePhoto)).status, 204);
	const phoneSeq = sql.prepare("SELECT max(seq) AS seq FROM dav_changes WHERE collection_id = 'card:u1'").get().seq;
	sql.prepare("UPDATE contacts SET avatar_key = ? WHERE id = 'u1:a@example.test'").run(keyA);
	await seedStep(env, "u1");
	await runContactSeeding(env);
	assert.equal(sql.prepare("SELECT max(seq) AS seq FROM dav_changes WHERE collection_id = 'card:u1'").get().seq, phoneSeq);
	const withoutPhoto = (await import("./jmap-contacts-helpers.mjs")).cardBodyWithPhoto(sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(shared.id).body, null, null);
	assert.equal((await fixture.putCard("shared.vcf", withoutPhoto)).status, 204);
	assert.equal(sql.prepare("SELECT avatar_key FROM contacts WHERE id = 'u1:a@example.test'").get().avatar_key, null);
	await seedStep(env, "u1");
	await runContactSeeding(env);
	assert.ok(!sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(shared.id).body.includes("PHOTO;"));
	// Unknown-origin avatars (Gravatar/collected) are not copied when a card is seeded; uploaded ones are.
	const fresh = await makeFixture(t);
	addContact(fresh.sql, "gravatar@example.test", { name: "Gravatar", avatarKey: "contact-avatars/u1/gravatar%40example.test" });
	addContact(fresh.sql, "uploaded@example.test", { name: "Uploaded", avatarKey: "contact-avatars/u1/uploaded%40example.test" });
	await fresh.bucket.put("contact-avatars/u1/gravatar%40example.test", PNG.buffer, { httpMetadata: { contentType: "image/png" } });
	await fresh.bucket.put("contact-avatars/u1/uploaded%40example.test", PNG2.buffer, { httpMetadata: { contentType: "image/png" } });
	await setAvatarUploaded(fresh.env, "u1:uploaded@example.test", true);
	await (await propfind(fresh)).text();
	const gravatarCard = fresh.sql.prepare("SELECT body FROM dav_cards WHERE body LIKE '%gravatar@example.test%'").get().body;
	const uploadedCard = fresh.sql.prepare("SELECT body FROM dav_cards WHERE body LIKE '%uploaded@example.test%'").get().body;
	assert.ok(!gravatarCard.includes("PHOTO"));
	assert.ok(uploadedCard.includes("PHOTO;ENCODING=b;TYPE=PNG:"));
	void call;
	void bucket;
});

test("7: seeding ends; cron is one cheap query after the first run and never sticks on blocked or avatar rows", async (t) => {
	const fixture = await makeFixture(t);
	const { sql, env, database } = fixture;
	for (let i = 0; i < 15; i++) addContact(sql, `import${i}@example.test`, { source: "import", name: `Import ${i}` });
	for (let i = 0; i < 15; i++) addContact(sql, `manual${i}@example.test`, { source: "manual", name: `Manual ${i}` });
	for (let i = 0; i < 15; i++) addContact(sql, `collected${i}@example.test`, { source: i % 2 ? "inbound" : "outbound", name: `Collected ${i}` });
	await (await propfind(fixture)).text();
	for (let i = 0; i < 10 && sql.prepare("SELECT seeded_at AS at FROM dav_collections WHERE id = 'card:u1'").get()?.at == null; i++) await runContactSeeding(env);
	assert.ok(sql.prepare("SELECT seeded_at AS at FROM dav_collections WHERE id = 'card:u1'").get().at);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 30);
	const { proxy, stats } = counting(database);
	const previous = env.DB;
	env.DB = proxy;
	try {
		await runContactSeeding(env);
		resetStats(stats);
		assert.equal(await runContactSeeding(env), 0);
		assert.ok(stats.queries <= 1, `cron after first run used ${stats.queries} queries: ${stats.sqls.join(" | ")}`);
		assert.ok(stats.sqls.every((statement) => /^select/i.test(statement)));
		// A seeded book with an unknown-origin avatar is not work; a pending import in another book gets processed.
		addContact(sql, "avatarbook@example.test", { name: "Avatar Book", avatarKey: "unknown-avatar" });
		await mirrorContactSaved(env, "u1", { id: "u1:avatarbook@example.test", email: "avatarbook@example.test", displayName: "Avatar Book", davCardId: null });
		sql.prepare("INSERT INTO dav_collections (id, user_id, kind, dead_props, seeded_at, seed_started_at, created_at, updated_at) VALUES ('card:u2', 'u2', 'addressbook', '{}', 1, 1, 1, 1)").run();
		addContact(sql, "wait@example.test", { userId: "u2", id: "u2:wait@example.test", source: "import", name: "Waiting" });
		resetStats(stats);
		assert.equal(await runContactSeeding(env), 1);
		assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%wait@example.test%'").get().n, 1);
		resetStats(stats);
		assert.equal(await runContactSeeding(env), 0);
	} finally {
		env.DB = previous;
	}
	// 24 own/invalid imports at the start of a seeded book do not stop a real later import forever.
	const second = await makeFixture(t, { seededBook: true });
	for (let i = 0; i < 24; i++) addContact(second.sql, `bad,${String(i).padStart(2, "0")}@example.test`, { source: "import" });
	addContact(second.sql, "real@example.test", { source: "import", name: "Real" });
	await runContactSeeding(second.env);
	await runContactSeeding(second.env);
	assert.equal(second.sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%real@example.test%'").get().n, 1);
	assert.equal(await runContactSeeding(second.env), 0);
	// A newly imported contact after seeding is carded by the import call, and cron then has nothing to do.
	addContact(second.sql, "newimport@example.test", { source: "import", name: "New Import" });
	await syncImportedContactsToCards(second.env, "u1", ["newimport@example.test"]);
	assert.equal(second.sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%newimport@example.test%'").get().n, 1);
	assert.equal(await runContactSeeding(second.env), 0);
});

test("8: imported details reach cards whatever the contact source, and re-import adds new values without overwriting edits", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, env } = fixture;
	const custom = [
		"BEGIN:VCARD", "VERSION:3.0", "UID:custom-uid", "FN:Custom Name", "N:Name;Custom;;;", "EMAIL:reimport@example.test",
		"TEL;TYPE=CELL:+1 111", "NOTE:Person changed this", "END:VCARD", "",
	].join("\r\n");
	const cardId = insertCard(sql, custom, { id: "card_custom", uid: "custom-uid", name: "custom.vcf" });
	addContact(sql, "reimport@example.test", { id: "u1:reimport@example.test", name: "Custom Name" });
	sql.prepare("UPDATE contacts SET dav_card_id = 'card_custom' WHERE id = 'u1:reimport@example.test'").run();
	const incoming = [
		"BEGIN:VCARD", "VERSION:3.0", "FN:Imported Name", "N:Name;Imported;;;", "EMAIL:reimport@example.test",
		"TEL;TYPE=CELL:+1 222", "ADR;TYPE=HOME:;;New Street 9;;;;", "ORG:New Org", "NOTE:Imported note", "END:VCARD", "",
	].join("\r\n");
	await importContacts(getDb(env), { userId: "u1", body: { mailboxId: "mb", format: "vcard", items: [{ vcard: incoming, hasPhoto: false }] } });
	await syncImportedContactsToCards(env, "u1", ["reimport@example.test"]);
	const merged = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(cardId).body;
	assert.ok(merged.includes("FN:Custom Name"), "person's card name is kept");
	assert.ok(merged.includes("TEL;TYPE=CELL:+1 111"), "person's phone edit is kept");
	assert.ok(merged.includes("NOTE:Person changed this"), "person's note is kept");
	assert.ok(merged.includes("TEL;TYPE=CELL:+1 222"), "new import phone is added");
	assert.ok(merged.includes("ADR;TYPE=HOME:;;New Street 9;;;;"));
	assert.ok(merged.includes("ORG:New Org"));
	assert.ok(merged.includes("NOTE:Imported note"));
	for (const forbidden of ["X-JSPROP", "JSCOMPS", "SORT-AS"]) assert.ok(!merged.includes(forbidden), forbidden);
	// Details of an imported contact edited on the web (source manual) are used when seeding makes its card.
	const fresh = await makeFixture(t);
	const id = addContact(fresh.sql, "manual-import@example.test", { source: "manual", name: "Manual Import" });
	fresh.sql.prepare("INSERT INTO contact_details (contact_id, details, updated_at) VALUES (?, ?, 1)").run(id, JSON.stringify({ phones: [{ type: "Cell", value: "+1 333" }], organization: "Manual Org", note: "Manual details" }));
	await (await propfind(fresh)).text();
	const seeded = fresh.sql.prepare("SELECT body FROM dav_cards WHERE body LIKE '%manual-import@example.test%'").get().body;
	assert.ok(seeded.includes("TEL;TYPE=CELL:+1 333"));
	assert.ok(seeded.includes("ORG:Manual Org"));
	assert.ok(seeded.includes("NOTE:Manual details"));
	assert.ok(!seeded.includes("X-JSPROP"));
	// A manual contact with details whose card was deleted gets the details again when saved on the web.
	assert.equal((await fresh.delCard(fresh.sql.prepare("SELECT name FROM dav_cards WHERE body LIKE '%manual-import@example.test%'").get().name)).status, 204);
	const savedManual = await saveManualContact(getDb(fresh.env), { userId: "u1", email: "manual-import@example.test", displayName: "Manual Saved" });
	await mirrorContactSaved(fresh.env, "u1", savedManual);
	const recreated = fresh.sql.prepare("SELECT body FROM dav_cards WHERE body LIKE '%manual-import@example.test%'").get().body;
	assert.ok(recreated.includes("FN:Manual Saved"));
	assert.ok(recreated.includes("ORG:Manual Org"));
	assert.ok(recreated.includes("TEL;TYPE=CELL:+1 333"));
});

test("9: deleting a card over CardDAV or JMAP keeps the contact's uploaded web avatar", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, env, bucket, call } = fixture;
	for (const [name, email, uid] of [["dav", "dav@example.test", "dav-uid"], ["jmap", "jmap@example.test", "jmap-uid"]]) {
		addContact(sql, email, { name });
		await mirrorContactSaved(env, "u1", { id: `u1:${email}`, email, displayName: name, davCardId: null });
		const card = sql.prepare("SELECT id, name FROM dav_cards WHERE body LIKE ?").get(`%${email}%`);
		const key = `contact-avatars/u1/${encodeURIComponent(email)}`;
		await bucket.put(key, PNG.buffer, { httpMetadata: { contentType: "image/png" } });
		sql.prepare("UPDATE contacts SET avatar_key = ? WHERE id = ?").run(key, `u1:${email}`);
		await setAvatarUploaded(env, `u1:${email}`, true);
		await mirrorAvatarToCard(env, "u1", email);
		assert.ok(bucket.objects.has(key));
		if (name === "dav") {
			assert.equal((await fixture.delCard(card.name)).status, 204);
		} else {
			const destroyed = await call("ContactCard/set", { destroy: [card.id] });
			assert.deepEqual(destroyed.destroyed, [card.id]);
		}
		assert.equal(sql.prepare("SELECT avatar_key FROM contacts WHERE id = ?").get(`u1:${email}`).avatar_key, key);
		assert.ok(bucket.objects.has(key), `${name}: avatar object kept after card delete`);
		const state = (await loadContactStates(env, [`u1:${email}`])).get(`u1:${email}`);
		assert.equal(state?.cardBlocked, true);
		assert.equal(state?.avatarUploaded, true);
	}
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 0);
	await runContactSeeding(env);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 0);
});

test("10: control characters and group/parameter injection never add vCard lines", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	const created = await call("ContactCard/set", { create: { c: { name: { full: "Safe", components: [{ kind: "given", value: "Safe" }] }, emails: { e1: { address: "safe@example.test" } } } } });
	const id = created.created.c.id;
	const before = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(id).body;
	const badPayloads = [
		{ phones: { p1: { number: "tel:1\r\nEVIL:9" } } },
		{ emails: { e1: { address: "safe@example.test", vCardParams: { group: "x\r\nEVIL:9" } } } },
		{ emails: { e1: { address: "safe@example.test", vCardParams: { group: "bad group" } } } },
		{ emails: { e1: { address: "safe@example.test", vCardParams: { "x-p": "ok\r\nEVIL:9" } } } },
		{ vCardParams: { group: "x\r\nEVIL:9" } },
		{ vCardProps: [["x-foo", { group: "x\r\nEVIL:9" }, "text", "v"]] },
		{ vCardProps: [["x-foo", { "x-p": "a\r\nEVIL:9" }, "text", "v"]] },
		{ name: { full: "Safe", components: [{ kind: "given", value: "Safe" }], sortAs: { given: "x\r\nEVIL:9" } } },
		{ name: { full: "Safe", components: [{ kind: "given", value: "Safe" }, { kind: "separator", value: "\r\n" }], isOrdered: true } },
		{ addresses: { a1: { full: "Street\r\nEVIL:9" } } },
		{ media: { m1: { kind: "logo", uri: "https://example.test/x\r\nEVIL:9", mediaType: "image/png" } } },
	];
	for (const patch of badPayloads) {
		const result = await call("ContactCard/set", { update: { [id]: patch } });
		assert.equal(result.notUpdated?.[id]?.type, "invalidProperties", JSON.stringify(patch));
	}
	assert.equal(sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(id).body, before);
	// Property-based: put control characters into each string leaf in turn and ensure every accepted card stays one safe vCard.
	const base = {
		name: { full: "Full Name", components: [{ kind: "given", value: "Full" }, { kind: "surname", value: "Name" }] },
		emails: { e1: { address: "leaf@example.test", label: "Label" } }, phones: { p1: { number: "+1 555 0100", label: "Phone" } },
		addresses: { a1: { full: "1 Street", components: [{ kind: "name", value: "1 Street" }] } }, organizations: { o1: { name: "Org" } },
		titles: { t1: { name: "Title" } }, nicknames: { n1: { name: "Nick" } }, notes: { n1: { note: "Note" } },
		personalInfo: { p1: { kind: "hobby", value: "Chess" } }, keywords: { tag: true },
		links: { l1: { uri: "https://example.test/a" } }, media: { m1: { kind: "logo", uri: "https://example.test/logo.png", mediaType: "image/png" } },
		localizations: { de: { "name/full": "Deutsch" } }, "example.test:custom": "custom",
	};
	const leaves = [];
	const walk = (value, path) => {
		if (typeof value === "string") leaves.push([...path]);
		else if (Array.isArray(value)) value.forEach((item, index) => walk(item, [...path, index]));
		else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, [...path, key]);
	};
	walk(base, []);
	const setLeaf = (root, path, replacement) => {
		const clone = JSON.parse(JSON.stringify(root));
		let node = clone;
		for (let i = 0; i < path.length - 1; i++) node = node[path[i]];
		node[path[path.length - 1]] = replacement;
		return clone;
	};
	const payloads = ["Line\r\nX-EVIL:1", "Nul\u0000Here", "Tab\tHere", "Line\nX-EVIL:1"];
	let accepted = 0;
	for (const path of leaves) {
		for (const payload of payloads) {
			const result = await call("ContactCard/set", { create: { c: setLeaf(base, path, payload) } });
			if (result.notCreated?.c) {
				assert.equal(result.notCreated.c.type, "invalidProperties", `${path.join("/")} ${JSON.stringify(payload)}`);
				continue;
			}
			accepted++;
			const body = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(result.created.c.id).body;
			const lines = body.split("\r\n").filter(Boolean);
			assert.equal(lines.some((line) => /^(?:X-)?EVIL:/i.test(line)), false, `${path.join("/")} injected a line`);
			assert.equal(lines.filter((line) => line === "BEGIN:VCARD").length, 1);
			assert.equal(lines.filter((line) => line === "END:VCARD").length, 1);
			assert.equal(body.includes("\u0000"), false, "NUL must not reach the card");
			assert.ok(!("error" in parseCard(body)));
			decodeCard(body);
		}
	}
	assert.ok(accepted > 0, "text values with a line feed are still accepted and escaped");
});

test("owner scenario: 45 mixed contacts, iPhone first, JMAP, 3 phone deletes, 2 web renames, photos on both sides, 50 cron runs", async (t) => {
	const fixture = await makeFixture(t);
	const { sql, env, bucket, call } = fixture;
	for (let i = 0; i < 15; i++) addContact(sql, `imp${String(i).padStart(2, "0")}@example.test`, { source: "import", name: `Imported ${i}` });
	for (let i = 0; i < 15; i++) addContact(sql, `man${String(i).padStart(2, "0")}@example.test`, { source: "manual", name: `Manual ${i}` });
	for (let i = 0; i < 15; i++) addContact(sql, `col${String(i).padStart(2, "0")}@example.test`, { source: i % 2 ? "inbound" : "outbound", name: `Collected ${i}` });
	// First contact from an iPhone over CardDAV: PROPFIND seeds.
	assert.equal((await propfind(fixture)).status, 207);
	for (let i = 0; i < 10 && sql.prepare("SELECT seeded_at AS at FROM dav_collections WHERE id = 'card:u1'").get()?.at == null; i++) await runContactSeeding(env);
	assert.ok(sql.prepare("SELECT seeded_at AS at FROM dav_collections WHERE id = 'card:u1'").get().at);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 30);
	// Then JMAP sees the same cards.
	const jmapCards = await call("ContactCard/get", {});
	assert.equal(jmapCards.notFound.length, 0);
	assert.equal(jmapCards.list.length, 30);
	// Delete 3 on the phone (CardDAV).
	const manualCards = sql.prepare("SELECT * FROM dav_cards WHERE body LIKE '%@example.test%' ORDER BY id").all().filter((row) => row.emails.includes("man"));
	for (const row of manualCards.slice(0, 3)) assert.equal((await fixture.delCard(row.name)).status, 204);
	// Rename 2 on the web.
	const renameRows = sql.prepare("SELECT c.id, c.email, c.dav_card_id AS card_id FROM contacts c WHERE c.dav_card_id IS NOT NULL ORDER BY c.id LIMIT 2").all();
	for (const [index, row] of renameRows.entries()) {
		const newName = `Web Renamed ${index}`;
		sql.prepare("UPDATE contacts SET display_name = ?, source = 'manual' WHERE id = ?").run(newName, row.id);
		await mirrorContactSaved(env, "u1", { id: row.id, email: row.email, displayName: newName, davCardId: row.card_id });
		const body = sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(row.card_id).body;
		assert.ok(body.includes(`FN:${newName}`));
	}
	// Add a web photo on one card and a phone photo on another.
	const photoContacts = sql.prepare("SELECT c.id, c.email, c.dav_card_id AS card_id FROM contacts c WHERE c.dav_card_id IS NOT NULL ORDER BY c.id LIMIT 8").all();
	const webTarget = photoContacts[4];
	const phoneTarget = photoContacts[5];
	const webKey = "contact-avatars/u1/webphoto%40example.test";
	await bucket.put(webKey, PNG.buffer, { httpMetadata: { contentType: "image/png" } });
	sql.prepare("UPDATE contacts SET avatar_key = ? WHERE id = ?").run(webKey, webTarget.id);
	await setAvatarUploaded(env, webTarget.id, true);
	await mirrorAvatarToCard(env, "u1", webTarget.email);
	assert.ok(sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(webTarget.card_id).body.includes("PHOTO;ENCODING=b;TYPE=PNG:"));
	const phoneCard = sql.prepare("SELECT name, body FROM dav_cards WHERE id = ?").get(phoneTarget.card_id);
	const phoneBody = (await import("./jmap-contacts-helpers.mjs")).cardBodyWithPhoto(phoneCard.body, `data:image/png;base64,${Buffer.from(PNG2).toString("base64")}`, "image/png");
	assert.ok(phoneBody);
	assert.equal((await fixture.putCard(phoneCard.name, phoneBody)).status, 204);
	assert.ok(sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(phoneTarget.card_id).body.includes("PHOTO;ENCODING=b;TYPE=PNG:"));
	assert.ok(sql.prepare("SELECT avatar_key FROM contacts WHERE id = ?").get(phoneTarget.id).avatar_key);
	// 50 cron runs change nothing.
	const snapshot = () => sql.prepare("SELECT id, uid, version, body FROM dav_cards ORDER BY id").all();
	const expected = snapshot();
	assert.equal(expected.length, 27);
	const seq = sql.prepare("SELECT max(seq) AS seq FROM dav_changes WHERE collection_id = 'card:u1'").get().seq;
	for (let i = 0; i < 50; i++) assert.equal(await runContactSeeding(env), 0, `cron run ${i}`);
	assert.deepEqual(snapshot(), expected);
	assert.equal(sql.prepare("SELECT max(seq) AS seq FROM dav_changes WHERE collection_id = 'card:u1'").get().seq, seq);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM contacts WHERE dav_card_id IS NOT NULL").get().n, 27);
	const states = await loadContactStates(env, sql.prepare("SELECT id FROM contacts WHERE dav_card_id IS NULL AND source = 'manual'").all().map((row) => row.id));
	for (const row of sql.prepare("SELECT id FROM contacts WHERE source = 'manual' AND dav_card_id IS NULL").all()) assert.equal(states.get(row.id)?.cardBlocked, true);
	for (const row of manualCards.slice(0, 3)) assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE id = ?").get(row.id).n, 0);
});

test("old database without contact_card_state: seeding, hooks and card deletes still work", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, env } = fixture;
	sql.exec("DROP TRIGGER IF EXISTS contacts_card_state_block");
	sql.exec("DROP TRIGGER IF EXISTS contacts_card_state_unblock");
	sql.exec("DROP TRIGGER IF EXISTS contacts_card_state_saved");
	sql.exec("DROP TABLE contact_card_state");
	addContact(sql, "old@example.test", { name: "Old DB" });
	await mirrorContactSaved(env, "u1", { id: "u1:old@example.test", email: "old@example.test", displayName: "Old DB", davCardId: null });
	const card = bodyOfCard(sql, "body LIKE '%old@example.test%'");
	assert.ok(card);
	await seedStep(env, "u1");
	assert.equal(await runContactSeeding(env), 0);
	assert.equal((await fixture.delCard(card.name)).status, 204);
	await mirrorContactSaved(env, "u1", { id: "u1:old@example.test", email: "old@example.test", displayName: "Old DB Again", davCardId: null });
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 1);
});
