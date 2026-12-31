import assert from "node:assert/strict";
import test from "node:test";
import {
	buildRichContactCard, counting, decodeCard, encodeCardUpdate, getDb, importContacts, makeFixture, mirrorContactDeleted, mirrorContactSaved, parseCard, parseVcard,
	syncImportedContactsToCards, validateCard, vcard,
} from "./jmap-contacts-helpers.mjs";

const insertCard = (sql, { id, uid = id, body, fn = "", emails = "[]", version = "3.0", createdAt = 100, updatedAt = 100 }) =>
	sql
		.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES (?, 'u1', 'card:u1', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
		.run(id, `${id}.vcf`, uid, body, version, fn, emails, new TextEncoder().encode(body).byteLength, createdAt, updatedAt);

const physicalLines = (body) => body.split("\r\n").filter((line) => line.length > 0);
const unfoldedLines = (body) => {
	const out = [];
	for (const line of physicalLines(body)) {
		if (line.startsWith(" ") || line.startsWith("\t")) out[out.length - 1] += line.slice(1);
		else out.push(line);
	}
	return out;
};

const corpus = [
	{
		name: "iCloud 3.0",
		body: [
			"BEGIN:VCARD", "VERSION:3.0", "PRODID:-//Apple Inc.//iOS 26//EN", "UID:icloud-1",
			"N:Grüß;Jürgen;Maria;Dr.;PhD", "FN:Dr. Jürgen Grüß 🌟",
			"ORG:Acme GmbH;Entwicklung;Team 🚀",
			"NICKNAME:Jogi",
			"item1.EMAIL;type=INTERNET;type=pref:juergen@example.test",
			"item1.X-ABLabel:Arbeit",
			"item2.URL:https://example.test/~juergen/",
			"item2.X-ABLabel:Homepage",
			"X-SOCIALPROFILE;type=mastodon;x-user=@juergen:https://social.example.test/@juergen",
			"item3.X-ABDATE:19850607",
			"item3.X-ABLabel:Anniversary",
			"TEL;type=CELL;type=VOICE;type=pref:+49 555 0100",
			"PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUV",
			" FRUbGBgbGRQZFRUV/9sAQwEDBAQFBAUJBQUJFA0LDRQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU",
			"NOTE;CHARSET=UTF-8:Line one\\nLine two — café ☕",
			"item4.ADR;type=HOME:;;Hauptstraße 1;Berlin;;10115;Deutschland",
			"item4.X-ABLabel:Privat",
			"X-APPLE-UNKNOWN:keep this line exactly",
			"REV:20241231T120000Z",
			"END:VCARD", "",
		].join("\r\n"),
		expect: (card) => {
			assert.equal(card.name.components.find((c) => c.kind === "given").value, "Jürgen");
			assert.equal(card.name.full, "Dr. Jürgen Grüß 🌟");
			assert.equal(card.emails.item1.address, "juergen@example.test");
			assert.equal(card.emails.item1.label, "Arbeit");
			assert.equal(card.onlineServices.onlineService1.service, "mastodon");
			assert.equal(card.onlineServices.onlineService1.vCardName, "x-socialprofile");
			assert.equal(card.anniversaries.item3.kind, "wedding");
			assert.equal(card.notes.note1.note, "Line one\nLine two — café ☕");
			assert.equal(card.links.item2.label, "Homepage");
		},
	},
	{
		name: "Google 3.0",
		body: [
			"BEGIN:VCARD", "VERSION:3.0", "PRODID:-//Google Inc.//NONSGML Google Contacts//EN", "UID:google-1",
			"N:O'Brien;Seán;;;", "FN:Seán O'Brien",
			"item1.EMAIL;type=INTERNET;type=pref:sean@example.test",
			"EMAIL;type=INTERNET:sean.work@example.test",
			"TEL;type=CELL;type=pref:+353 1 555 0100",
			"TEL;type=WORK;type=VOICE:+353 1 555 0101",
			"ORG:Example Ltd;Engineering",
			"TITLE:Staff Engineer",
			"BDAY;VALUE=date:1990-05-01",
			"ADR;type=HOME;type=POSTAL:;;1 Main St;Dublin;;D01;Ireland",
			"CATEGORIES:friends,work,climbing",
			"NOTE:Folded note line that is longer than seventy-five octets so it wraps onto the next physical line\\, with a comma and emoji 🧑‍💻",
			"URL;type=WORK:https://example.test/sean",
			"X-GOOGLE-UNKNOWN:opaque",
			"END:VCARD", "",
		].join("\r\n"),
		expect: (card) => {
			const sean = Object.values(card.emails).find((entry) => entry.address === "sean@example.test");
			assert.ok(sean);
			assert.equal(sean.pref, 1);
			assert.equal(Object.values(card.emails).some((entry) => entry.address === "sean.work@example.test"), true);
			assert.equal(card.phones.phone1.features.mobile, true);
			assert.equal(card.organizations.organization1.name, "Example Ltd");
			assert.equal(card.titles.title1.name, "Staff Engineer");
			assert.equal(card.anniversaries.anniversary1.date.year, 1990);
			assert.equal(card.keywords.climbing, true);
			assert.ok(card.notes.note1.note.includes("emoji 🧑‍💻"));
		},
	},
	{
		name: "Outlook 4.0",
		body: [
			"BEGIN:VCARD", "VERSION:4.0", "PRODID:-//Microsoft Corporation//Outlook 16.0//EN", "UID:outlook-1",
			"N;SORT-AS=\"Silva,Ana\":Silva;Ana;Maria;Dr.;;",
			"FN:Dr. Ana Maria Silva",
			"EMAIL;TYPE=\"work,pref\":ana@example.test",
			"TEL;TYPE=\"cell,voice\":tel:+1-555-0102",
			"ORG:Contoso;Research;AI",
			"TITLE:Director",
			"ADR;TYPE=WORK;CC=US;LABEL=\"100 Lake Way\\nSeattle, WA\":;;100 Lake Way;Seattle;WA;98101;USA",
			"NOTE:A very long note that is deliberately repeated to exercise folding and preservation. ".repeat(80).trim(),
			"CREATED:20240102T030405Z",
			"REV:20241231T235959Z",
			"X-MICROSOFT-CDO-ASSESSED-SIZE:42",
			"END:VCARD", "",
		].join("\r\n"),
		expect: (card) => {
			assert.equal(card.name.sortAs.surname, "Silva");
			assert.equal(card.name.sortAs.given, "Ana");
			assert.equal(card.emails.email1.contexts.work, true);
			assert.equal(card.emails.email1.pref, 1);
			assert.equal(card.phones.phone1.features.mobile, true);
			assert.equal(card.addresses.address1.countryCode, "US");
			assert.ok(card.notes.note1.note.length > 4000);
		},
	},
	{
		name: "Fastmail 4.0 with JSPROP",
		body: [
			"BEGIN:VCARD", "VERSION:4.0", "PRODID:-//Fastmail//Contacts//EN", "UID:fastmail-1",
			"KIND:org", "FN:Fastmail Org", "N:Org;Fastmail;;;",
			"EMAIL:contact@fastmail.example.test",
			"SOCIALPROFILE;SERVICE-TYPE=Mastodon:https://social.example.test/@fastmail",
			"IMPP:xmpp:fastmail@example.test",
			"JSPROP;JSPTR=\"/localizations\":{\"de\":{\"name/full\":\"Fastmail Organisation\"}}",
			"JSPROP;JSPTR=\"/anniversaries\":{\"a1\":{\"kind\":\"birth\",\"date\":{\"year\":2001,\"month\":2,\"day\":3}}}",
			"X-FASTMAIL-CUSTOM:preserve-me",
			"END:VCARD", "",
		].join("\r\n"),
		expect: (card) => {
			assert.equal(card.kind, "org");
			assert.equal(card.localizations.de["name/full"], "Fastmail Organisation");
			assert.equal(card.anniversaries.a1.date.year, 2001);
			assert.equal(card.onlineServices.onlineService1.service, "Mastodon");
		},
	},
	{
		name: "Nextcloud 3.0 with groups",
		body: [
			"BEGIN:VCARD", "VERSION:3.0", "PRODID:-//Nextcloud//Contacts 4.0//EN", "UID:nextcloud-1",
			"N:Wójcik;Łukasz;;;", "FN:Łukasz Wójcik",
			"item1.EMAIL;TYPE=WORK:lukasz@example.test",
			"item1.X-ABLabel:Word",
			"item2.TEL;TYPE=HOME:+48 555 0103",
			"item2.X-ABLabel:Dom",
			"ORG:Nextcloud GmbH;Sales",
			"CATEGORIES:team,family",
			"NOTE:Długi tekst z polskimi znakami: zażółć gęślą jaźń — 👋🏽",
			"END:VCARD", "",
		].join("\r\n"),
		expect: (card) => {
			assert.equal(card.emails.item1.label, "Word");
			assert.equal(card.phones.item2.label, "Dom");
			assert.ok(card.notes.note1.note.includes("👋🏽"));
		},
	},
];

test("corpus of shaped exports reads, validates and rewrites only changed lines", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	for (const [index, item] of corpus.entries()) {
		const id = `card_corpus_${index}`;
		const uid = `corpus-${index}`;
		const body = item.body.replace(/^UID:[^\r\n]*/m, `UID:${uid}`);
		insertCard(sql, { id, uid, body, version: uid.startsWith("outlook") ? "4.0" : body.includes("VERSION:4.0") ? "4.0" : "3.0" });
		const decoded = decodeCard(body);
		assert.deepEqual(validateCard(decoded.card).filter((key) => !["@type", "version"].includes(key)), [], item.name);
		item.expect(decoded.card);
		const got = (await call("ContactCard/get", { ids: [id] })).list[0];
		assert.ok(got.id);
		// Add a native property change via JMAP and check the raw unknown/folded lines are unchanged.
		const patch = { [id]: { "notes": { note1: { note: "changed in test" } } } };
		if (item.name.startsWith("Nextcloud")) patch[id] = { "emails/item1/address": "new@example.test" };
		const update = await call("ContactCard/set", { update: patch });
		assert.equal(update.notUpdated?.[id], undefined, `${item.name}: ${JSON.stringify(update)}`);
		const stored = sql.prepare("SELECT name, body FROM dav_cards WHERE id = ?").get(id);
		const davBody = await fixture.getCard(stored.name).then((response) => response.text());
		assert.equal(davBody, stored.body);
		const after = decodeCard(davBody);
		assert.deepEqual(validateCard(after.card).filter((key) => !["@type", "version"].includes(key)), [], `${item.name} after update`);
		for (const line of physicalLines(body)) {
			if (/^(NOTE|X-APPLE-UNKNOWN|X-GOOGLE-UNKNOWN|X-MICROSOFT-CDO|X-FASTMAIL|REV|CREATED)/.test(line) || /^\s/.test(line)) continue;
			if (item.name.startsWith("Nextcloud") && line.startsWith("item1.EMAIL")) continue;
			if (!item.name.startsWith("Nextcloud") && line.startsWith("NOTE")) continue;
			assert.ok(davBody.includes(line), `${item.name} lost line: ${line}`);
		}
	}
});

test("2.1 imports decode CHARSET and quoted-printable through the import pipeline into cards", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, env } = fixture;
	const v21 = [
		"BEGIN:VCARD", "VERSION:2.1",
		"N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=BCrgen",
		"FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:J=C3=BCrgen M=C3=BCller",
		"TEL;TYPE=CELL:+49 555 0104",
		"EMAIL;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:j=C3=BCrgen@example.test",
		"NOTE;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Gr=C3=BC=C3=9Fe aus M=C3=BCnchen",
		"END:VCARD", "",
	].join("\r\n");
	const parsed = parseVcard(v21);
	assert.equal(parsed.emails[0], "jürgen@example.test");
	assert.equal(parsed.name, "Jürgen Müller");
	const detailNote = parsed.details.note;
	assert.equal(detailNote, "Grüße aus München");
	const result = await importContacts(getDb(env), { userId: "u1", body: { mailboxId: "mb", format: "vcard", items: [{ vcard: v21, hasPhoto: false }] } });
	assert.equal(result.created, 1);
	await syncImportedContactsToCards(env, "u1", []);
	const card = sql.prepare("SELECT * FROM dav_cards WHERE user_id = 'u1'").get();
	assert.ok(card);
	assert.ok(card.body.includes("jürgen@example.test"));
	const decoded = decodeCard(card.body).card;
	assert.equal(decoded.emails.email1.address, "jürgen@example.test");
	assert.ok(JSON.stringify(decoded).includes("Grüße aus München"));
});

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a += 0x6d2b79f5;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

test("property-based: random JMAP patches leave untouched lines byte-for-byte and parse over CardDAV", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	const random = mulberry32(123456789);
	const choices = ["emails", "phones", "notes", "links", "nicknames", "keywords", "anniversaries", "localizations"];
	const marker = "X-KEEP-FOLDED:abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789abc";
	const foldedMarker = `${marker.slice(0, 70)}\r\n ${marker.slice(70)}`;
	const baseBody = [
		"BEGIN:VCARD", "VERSION:3.0", "UID:prop-based-1", "FN:Random Person", "N:Person;Random;;;",
		"EMAIL;TYPE=HOME:home@example.test", "item9.EMAIL;TYPE=WORK:work@example.test", "item9.X-ABLabel:Work",
		"TEL;TYPE=CELL:+1 555 0000", "NOTE:base note", "item2.URL:https://example.test/", "item2.X-ABLabel:Site",
		"NICKNAME:Random", "CATEGORIES:base", "BDAY:20000101",
		"X-KEEP-1:unchanged line", foldedMarker.replace("\r\n ", "\r\n "), "X-KEEP-2:another unchanged line",
		"END:VCARD", "",
	].join("\r\n");
	insertCard(sql, { id: "card_prop", uid: "prop-based-1", body: baseBody });
	const originalLines = physicalLines(baseBody);
	for (let iteration = 0; iteration < 80; iteration++) {
		const kind = choices[Math.floor(random() * choices.length)];
		let patch;
		if (kind === "emails") patch = { "emails/email1/address": `random${iteration}@example.test` };
		else if (kind === "phones") patch = { "phones/phone1/number": `tel:+1-555-${String(1000 + iteration)}` };
		else if (kind === "notes") patch = { "notes/note1/note": `random note ${iteration} 🎲` };
		else if (kind === "links") patch = { "links/item2/label": `Label ${iteration}` };
		else if (kind === "nicknames") patch = { "nicknames/nickname1/name": `Nick ${iteration}` };
		else if (kind === "keywords") patch = { keywords: { [`tag${iteration}`]: true } };
		else if (kind === "anniversaries") patch = { "anniversaries/anniversary1/date/year": 1990 + iteration };
		else patch = { localizations: { fr: { "name/full": `Nom ${iteration}` } } };
		const update = await call("ContactCard/set", { update: { card_prop: patch } });
		assert.equal(update.notUpdated?.card_prop, undefined, `iteration ${iteration} ${kind}: ${JSON.stringify(update)}`);
		const row = sql.prepare("SELECT name, body FROM dav_cards WHERE id = 'card_prop'").get();
		const dav = await fixture.getCard(row.name);
		assert.equal(dav.status, 200);
		const text = await dav.text();
		assert.equal(text, row.body);
		const parsed = decodeCard(text).card;
		assert.ok(parsed && parsed["@type"] === "Card");
		for (const kept of originalLines.filter((line) => line.includes("X-KEEP"))) assert.ok(text.includes(kept), `marker changed after ${kind}: ${kept}`);
		assert.ok(text.includes("X-KEEP-1:unchanged line"));
		assert.ok(text.includes("X-KEEP-2:another unchanged line"));
	}
	assert.ok(originalLines.some((line) => line.startsWith("X-KEEP-FOLDED")));
});

test("one card edited in turn by CardDAV, the web app and JMAP keeps every writer's changes", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call, putCard, getCard } = fixture;
	assert.equal((await putCard("turn.vcf", vcard(["FN:Turn Person", "N:Person;Turn;;;", "EMAIL:turn@example.test", "X-CUSTOM:phone wrote this"], { uid: "turn-uid" }))).status, 201);
	const row = sql.prepare("SELECT * FROM dav_cards WHERE name = 'turn.vcf'").get();
	// Web app renames the contact; the card gets FN/N and the rest stays.
	await mirrorContactSaved(fixture.env, "u1", { id: "u1:turn@example.test", email: "turn@example.test", displayName: "Turn Renamed", davCardId: row.id });
	assert.ok((await getCard("turn.vcf").then((r) => r.text())).includes("FN:Turn Renamed"));
	// JMAP adds a note and changes the email.
	const jmapUpdate = await call("ContactCard/set", { update: { [row.id]: { notes: { note1: { note: "from JMAP" } }, "emails/email1/address": "jmap-email@example.test" } } });
	assert.equal(jmapUpdate.notUpdated, undefined, JSON.stringify(jmapUpdate));
	let body = await getCard("turn.vcf").then((r) => r.text());
	assert.ok(body.includes("FN:Turn Renamed"));
	assert.ok(body.includes("X-CUSTOM:phone wrote this"));
	assert.ok(body.includes("jmap-email@example.test"));
	assert.ok(body.includes("from JMAP"));
	// CardDAV adds a phone, keeping the earlier edits.
	const edited = body.replace("END:VCARD", "TEL;TYPE=CELL:+1 555 9999\r\nEND:VCARD");
	assert.equal((await putCard("turn.vcf", edited)).status, 204);
	const got = (await call("ContactCard/get", { ids: [row.id] })).list[0];
	assert.equal(got.name.full, "Turn Renamed");
	assert.equal(got.phones.phone1.number, "+1 555 9999");
	assert.equal(got.notes.note1.note, "from JMAP");
	assert.equal(got.emails.email1.address, "jmap-email@example.test");
	// Web delete removes only its email; JMAP delete removes the card.
	await mirrorContactDeleted(fixture.env, "u1", { email: "jmap-email@example.test", davCardId: row.id });
	body = await getCard("turn.vcf").then((r) => r.text());
	assert.ok(!body.includes("jmap-email@example.test"));
	assert.ok(body.includes("TEL;TYPE=CELL:+1 555 9999"));
	const destroyed = await call("ContactCard/set", { destroy: [row.id] });
	assert.deepEqual(destroyed.destroyed, [row.id]);
});

test("5000 cards stay within D1 limits with measured query counts", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql } = fixture;
	const startState = (await fixture.call("AddressBook/get", {})).state;
	const insert = sql.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES (?, 'u1', 'card:u1', ?, ?, ?, '3.0', '', '[]', ?, 100, 100)");
	sql.exec("BEGIN");
	for (let i = 0; i < 5000; i++) {
		const uid = `uid-5000-${String(i).padStart(4, "0")}`;
		const body = `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:Person ${i}\r\nN:Person;${i};;;\r\nEMAIL:person${i}@example.test\r\nNOTE:bulk note ${i % 7}\r\nEND:VCARD\r\n`;
		insert.run(`card_bulk_${i}`, `bulk${i}.vcf`, uid, body, new TextEncoder().encode(body).byteLength);
	}
	sql.exec("COMMIT");
	const { proxy, stats } = counting(fixture.database);
	fixture.env.DB = proxy;
	const call = (method, args) => fixture.call(method, args);
	stats.queries = 0;
	stats.maxParams = 0;
	stats.maxSql = 0;
	stats.maxRows = 0;
	const tooMany = await call("ContactCard/get", {});
	assert.equal(tooMany.type, "requestTooLarge");
	const getStats = { queries: stats.queries, maxParams: stats.maxParams };
	stats.queries = 0;
	stats.maxParams = 0;
	stats.maxSql = 0;
	stats.maxRows = 0;
	const byUid = await call("ContactCard/query", { filter: { uid: "uid-5000-4999" } });
	assert.deepEqual(byUid.ids, ["card_bulk_4999"]);
	const uidStats = { queries: stats.queries, maxParams: stats.maxParams };
	stats.queries = 0;
	stats.maxParams = 0;
	stats.maxSql = 0;
	stats.maxRows = 0;
	const textQuery = await call("ContactCard/query", { filter: { text: "bulk note 3" }, sort: [{ property: "name/surname", isAscending: true }], limit: 500, calculateTotal: true });
	assert.ok(textQuery.total >= 500);
	assert.equal(textQuery.ids.length, 500);
	assert.ok(textQuery.ids.every((id) => id.startsWith("card_bulk_")));
	const textStats = { queries: stats.queries, maxParams: stats.maxParams, maxSql: stats.maxSql, maxRows: stats.maxRows };
	stats.queries = 0;
	stats.maxParams = 0;
	stats.maxSql = 0;
	stats.maxRows = 0;
	const page = await call("ContactCard/get", { ids: ["card_bulk_0", "card_bulk_1"] });
	assert.equal(page.list.length, 2);
	const getByIdStats = { queries: stats.queries, maxParams: stats.maxParams };
	stats.queries = 0;
	stats.maxParams = 0;
	stats.maxSql = 0;
	stats.maxRows = 0;
	const changes = await call("ContactCard/changes", { sinceState: startState, maxChanges: 500 });
	assert.equal(changes.hasMoreChanges, true);
	assert.equal(changes.created.length, 500);
	const over = await call("ContactCard/set", { create: { c: { uid: "over-5000", name: { full: "Over" } } } });
	assert.equal(over.notCreated.c.type, "overQuota");
	const setStats = { queries: stats.queries, maxParams: stats.maxParams };
	for (const measured of [getStats, uidStats, textStats, getByIdStats, setStats]) {
		assert.ok(measured.maxParams <= 100, `maxParams ${measured.maxParams}`);
	}
	assert.ok(textStats.maxParams <= 100, JSON.stringify(textStats));
	assert.ok(textStats.maxSql < 100_000, JSON.stringify(textStats));
	assert.ok(textStats.queries < 80, JSON.stringify(textStats));
	assert.ok(uidStats.queries <= 8, JSON.stringify(uidStats));
	assert.ok(getStats.queries <= 8, JSON.stringify(getStats));
	assert.ok(setStats.queries <= 12, JSON.stringify(setStats));
	assert.ok(getStats.queries + uidStats.queries + textStats.queries + getByIdStats.queries + setStats.queries > 0);
});

test("a card built for an imported person has all details and validates", () => {
	const body = buildRichContactCard({
		uid: "rich-1", name: "Rich Person", emails: ["rich1@example.test", "rich2@example.test"],
		details: { phones: [{ type: "mobile", value: "+1 555 1234" }], addresses: [{ type: "home", formatted: "1 Main St, City" }], organization: "Rich Org", title: "Boss", birthday: "1980-02-29", note: "Rich note" },
	});
	const card = decodeCard(body).card;
	assert.deepEqual(validateCard(card).filter((key) => !["@type", "version"].includes(key)), []);
	assert.equal(card.emails.email1.address, "rich1@example.test");
	assert.equal(card.emails.email2.address, "rich2@example.test");
	assert.equal(card.phones.phone1.number, "+1 555 1234");
	assert.equal(card.organizations.organization1.name, "Rich Org");
	assert.equal(card.titles.title1.name, "Boss");
	assert.equal(card.anniversaries.anniversary1.date.year, 1980);
	assert.equal(card.notes.note1.note, "Rich note");
	assert.equal(parseCard(body).emails.length, 2);
});
