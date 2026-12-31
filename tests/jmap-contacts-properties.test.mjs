import assert from "node:assert/strict";
import test from "node:test";
import { decodeCard, makeFixture, vcard } from "./jmap-contacts-helpers.mjs";

const insertCard = (sql, body, { id = "card_t1", uid = "uid-1", name = "t1.vcf" } = {}) => {
	const withUid = body.replace(/^UID:[^\r\n]*/m, `UID:${uid}`);
	sql
		.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES (?, 'u1', 'card:u1', ?, ?, ?, '3.0', 'Test Person', '[]', ?, 100, 100)")
		.run(id, name, uid, withUid, new TextEncoder().encode(withUid).byteLength);
};

const logicalLines = (body) => {
	const lines = [];
	for (const physical of body.split("\r\n")) {
		if (physical.startsWith(" ") || physical.startsWith("\t")) lines[lines.length - 1] += physical.slice(1);
		else if (physical !== "") lines.push(physical);
	}
	return lines;
};
const expectLine = (body, lineText, message) => assert.ok(logicalLines(body).includes(lineText), `${message ?? ""} expected line ${lineText}\n${body}`);
const expectOtherUnchanged = (body, otherLines) => {
	for (const other of otherLines) assert.ok(body.includes(other), `untouched line changed or missing: ${other}\n${body}`);
};

const base = (extra = []) => ["BEGIN:VCARD", "VERSION:3.0", "UID:uid-1", "FN:Test Person", "N:Person;Test;;;", "X-KEEP:unchanged", ...extra, "END:VCARD", ""].join("\r\n");

test("every JSContact property row reads its native vCard form and writes back only its own lines", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call, putCard, dav, env } = fixture;
	const other = ["X-KEEP:unchanged", "N:Person;Test;;;", "FN:Test Person"];
	const rows = [
		{
			name: "kind", body: base(["KIND:org"]), expect: { kind: "org" },
			update: { "kind": "group" }, lines: ["KIND:group"], after: (card) => assert.equal(card.kind, "group"),
		},
		{
			name: "language", body: base(["LANGUAGE:de-AT"]), expect: { language: "de-AT" },
			update: { language: "fr" }, lines: ["LANGUAGE:fr"],
		},
		{
			name: "members", body: base(["KIND:group", "MEMBER:urn:uuid:m1", "MEMBER:urn:uuid:m2"]), expect: { kind: "group", members: { "urn:uuid:m1": true, "urn:uuid:m2": true } },
			update: { members: { "urn:uuid:m3": true } }, lines: ["MEMBER:urn:uuid:m3"], after: (card) => assert.deepEqual(card.members, { "urn:uuid:m3": true }),
		},
		{
			name: "prodId", body: base(["PRODID:ACME Contacts 1.0"]), expect: { prodId: "ACME Contacts 1.0" },
			update: { prodId: "Other 2.0" }, lines: ["PRODID:Other 2.0"],
		},
		{
			name: "relatedTo", body: base(["RELATED;TYPE=friend:urn:uuid:friend", "RELATED:https://example.test/john.vcf"]), expect: { relatedTo: { "urn:uuid:friend": { relation: { friend: true } }, "https://example.test/john.vcf": {} } },
			update: { "relatedTo/urn:uuid:friend/relation": { colleague: true } }, lines: ["RELATED;TYPE=colleague:urn:uuid:friend"], after: (card) => assert.deepEqual(card.relatedTo["urn:uuid:friend"], { relation: { colleague: true } }),
		},
		{
			name: "name", body: ["BEGIN:VCARD", "VERSION:3.0", "UID:uid-name", "FN:Jane Doe", "N;JSCOMPS=\";1;0\":Doe;Jane;;;;;", "X-KEEP:unchanged", "END:VCARD", ""].join("\r\n"),
			other: ["X-KEEP:unchanged"],
			expect: { name: { components: [{ kind: "given", value: "Jane" }, { kind: "surname", value: "Doe" }], isOrdered: true, full: "Jane Doe" } },
			update: { "name/full": "Jane Q. Doe" }, lines: ["FN:Jane Q. Doe", "N;JSCOMPS=\";1;0\":Doe;Jane;;;;;"], after: (card) => assert.equal(card.name.full, "Jane Q. Doe"),
		},
		{
			name: "nicknames", body: base(["NICKNAME;PROP-ID=n1:Johnny"]), expect: { nicknames: { n1: { name: "Johnny" } } },
			update: { "nicknames/n1/name": "John" }, lines: ["NICKNAME;PROP-ID=n1:John"],
		},
		{
			name: "organizations", body: base(["ORG;SORT-AS=\"ABC\":ABC\\, Inc.;North American Division;Marketing"]), expect: { organizations: { organization1: { name: "ABC, Inc.", units: [{ name: "North American Division" }, { name: "Marketing" }], sortAs: "ABC" } } },
			update: { "organizations/organization1/name": "New Corp" }, after: (card) => { assert.equal(card.organizations.organization1.name, "New Corp"); },
			lines: ["ORG;PROP-ID=organization1;SORT-AS=\"ABC\":New Corp;North American Division;Marketing"],
		},
		{
			name: "speakToAs", body: base(["GRAMGENDER:neuter", "PRONOUNS;PROP-ID=p1;PREF=2:they/them"]), expect: { speakToAs: { grammaticalGender: "neuter", pronouns: { p1: { pronouns: "they/them", pref: 2 } } } },
			update: { "speakToAs/grammaticalGender": "feminine" }, lines: ["GRAMGENDER:feminine"],
		},
		{
			name: "titles", body: base(["TITLE:Research Scientist", "ROLE;PROP-ID=r1:Project Leader"]), expect: { titles: { title1: { name: "Research Scientist" }, r1: { name: "Project Leader", kind: "role" } } },
			update: { "titles/r1/name": "Team Lead" }, lines: ["ROLE;PROP-ID=r1:Team Lead"],
		},
		{
			name: "emails", body: base(["EMAIL;TYPE=work;PREF=1;PROP-ID=e1:jane@example.test"]), expect: { emails: { e1: { address: "jane@example.test", pref: 1, contexts: { work: true } } } },
			update: { "emails/e1/address": "jane2@example.test" }, lines: ["EMAIL;TYPE=work;PREF=1;PROP-ID=e1:jane2@example.test"],
		},
		{
			name: "onlineServices", body: base(["IMPP;PREF=1;PROP-ID=os1:xmpp:alice@example.test"]), expect: { onlineServices: { os1: { uri: "xmpp:alice@example.test", pref: 1, vCardName: "impp" } } },
			update: { "onlineServices/os1/pref": 2 }, lines: ["IMPP;PREF=2;PROP-ID=os1:xmpp:alice@example.test"],
		},
		{
			name: "phones", body: base(["TEL;TYPE=CELL;TYPE=VOICE;PREF=1;PROP-ID=p1:tel:+1-555-0100"]), expect: { phones: { p1: { number: "tel:+1-555-0100", features: { mobile: true, voice: true }, pref: 1 } } },
			update: { "phones/p1/number": "tel:+1-555-0101" }, lines: ["TEL;TYPE=cell,voice;PREF=1;PROP-ID=p1:tel:+1-555-0101"],
		},
		{
			name: "preferredLanguages", body: base(["LANG;PROP-ID=l1;TYPE=work;PREF=1:en"]), expect: { preferredLanguages: { l1: { language: "en", contexts: { work: true }, pref: 1 } } },
			update: { "preferredLanguages/l1/language": "de" }, lines: ["LANG;TYPE=work;PREF=1;PROP-ID=l1:de"],
		},
		{
			name: "calendars", body: base(["CALURI;PROP-ID=c1;PREF=1:https://cal.example.test/a", "FBURL;PROP-ID=c2:https://cal.example.test/free"]), expect: { calendars: { c1: { kind: "calendar", uri: "https://cal.example.test/a", pref: 1 }, c2: { kind: "freeBusy", uri: "https://cal.example.test/free" } } },
			update: { "calendars/c1/uri": "https://cal.example.test/b" }, lines: ["CALURI;PREF=1;PROP-ID=c1:https://cal.example.test/b"],
		},
		{
			name: "schedulingAddresses", body: base(["CALADRURI;PROP-ID=s1;PREF=1:mailto:jane@example.test"]), expect: { schedulingAddresses: { s1: { uri: "mailto:jane@example.test", pref: 1 } } },
			update: { "schedulingAddresses/s1/uri": "mailto:other@example.test" }, lines: ["CALADRURI;PREF=1;PROP-ID=s1:mailto:other@example.test"],
		},
		{
			name: "addresses", body: base(["ADR;TYPE=work;CC=US;LABEL=\"1 Main St\\nReston\":;;1 Main St;Reston;VA;20190;USA"]), expect: { addresses: { address1: { components: [{ kind: "name", value: "1 Main St" }, { kind: "locality", value: "Reston" }, { kind: "region", value: "VA" }, { kind: "postcode", value: "20190" }, { kind: "country", value: "USA" }], contexts: { work: true }, countryCode: "US", full: "1 Main St\nReston" } } },
			update: { "addresses/address1/components": [{ kind: "name", value: "1 Main St" }, { kind: "locality", value: "Springfield" }, { kind: "region", value: "VA" }, { kind: "postcode", value: "20190" }, { kind: "country", value: "USA" }] },
			lines: ["ADR;LABEL=\"1 Main St\\nReston\";CC=US;TYPE=work;PROP-ID=address1:;;1 Main St;Springfield;VA;20190;USA"],
		},
		{
			name: "cryptoKeys", body: base(["KEY;PROP-ID=k1:https://www.example.test/keys/jdoe.cer"]), expect: { cryptoKeys: { k1: { uri: "https://www.example.test/keys/jdoe.cer" } } },
			update: { "cryptoKeys/k1/uri": "https://www.example.test/keys/new.cer" }, lines: ["KEY;PROP-ID=k1:https://www.example.test/keys/new.cer"],
		},
		{
			name: "directories", body: base(["SOURCE;PROP-ID=d1:https://dir.example.test/me.vcf", "ORG-DIRECTORY;INDEX=1:ldap://ldap.example.test/o=Tech"]), expect: { directories: { d1: { kind: "entry", uri: "https://dir.example.test/me.vcf" }, directory1: { kind: "directory", uri: "ldap://ldap.example.test/o=Tech", listAs: 1 } } },
			update: { "directories/d1/uri": "https://dir.example.test/new.vcf" }, lines: ["SOURCE;PROP-ID=d1:https://dir.example.test/new.vcf"],
		},
		{
			name: "links", body: base(["URL;PROP-ID=l1:https://example.test/a", "CONTACT-URI;PROP-ID=l2:mailto:contact@example.test"]), expect: { links: { l1: { uri: "https://example.test/a", vCardName: "url" }, l2: { uri: "mailto:contact@example.test", vCardName: "contact-uri", kind: "contact" } } },
			update: { "links/l1/uri": "https://example.test/b" }, lines: ["URL;PROP-ID=l1:https://example.test/b"],
		},
		{
			name: "media", body: base(["PHOTO;MEDIATYPE=image/png;PROP-ID=media1:https://example.test/photo.png", "SOUND;PROP-ID=media2:CID:ring@example.test"]), expect: { media: { media1: { kind: "photo", uri: "https://example.test/photo.png", mediaType: "image/png" }, media2: { kind: "sound", uri: "CID:ring@example.test" } } },
			update: { "media/media1/uri": "https://example.test/new.png" }, lines: ["PHOTO;MEDIATYPE=image/png;PROP-ID=media1:https://example.test/new.png"],
		},
		{
			name: "anniversaries", body: base(["BDAY:19900501", "ANNIVERSARY;PROP-ID=a2:20100615"]), expect: { anniversaries: { anniversary1: { kind: "birth", date: { year: 1990, month: 5, day: 1 } }, a2: { kind: "wedding", date: { year: 2010, month: 6, day: 15 } } } },
			update: { "anniversaries/anniversary1/date/day": 2 }, lines: ["BDAY;PROP-ID=anniversary1:19900502"],
		},
		{
			name: "keywords", body: base(["CATEGORIES:internet,IETF,Information Technology"]), expect: { keywords: { internet: true, IETF: true, "Information Technology": true } },
			update: { keywords: { work: true, friends: true } }, lines: ["CATEGORIES:work,friends"], after: (card) => assert.deepEqual(card.keywords, { work: true, friends: true }),
		},
		{
			name: "notes", body: base(["NOTE;CREATED=20221123T150132Z;AUTHOR-NAME=John;PROP-ID=n1:Office hours are 0800 to 1715"]), expect: { notes: { n1: { note: "Office hours are 0800 to 1715", created: "2022-11-23T15:01:32Z", author: { name: "John" } } } },
			update: { "notes/n1/note": "New text" }, lines: ["NOTE;CREATED=20221123T150132Z;AUTHOR-NAME=John;PROP-ID=n1:New text"],
		},
		{
			name: "personalInfo", body: base(["EXPERTISE;LEVEL=beginner;INDEX=2;PROP-ID=pi1:Chinese literature", "HOBBY;PROP-ID=pi2:reading"]), expect: { personalInfo: { pi1: { kind: "expertise", value: "Chinese literature", level: "low", listAs: 2 }, pi2: { kind: "hobby", value: "reading" } } },
			update: { "personalInfo/pi1/value": "Chemistry" }, lines: ["EXPERTISE;LEVEL=beginner;INDEX=2;PROP-ID=pi1:Chemistry"],
		},
	];
	for (const row of rows) {
		await t.test(row.name, async () => {
			const id = `card_${row.name.replace(/[^a-z]/gi, "")}`;
			insertCard(sql, row.body, { id, uid: `uid-${row.name}`, name: `${id}.vcf` });
			const first = await call("ContactCard/get", { ids: [id] });
			assert.equal(first.list?.length, 1, JSON.stringify(first));
			for (const [key, value] of Object.entries(row.expect)) assert.deepEqual(first.list[0][key], value, `GET ${row.name}.${key}`);
			const update = await call("ContactCard/set", { update: { [id]: row.update } });
			assert.equal(update.notUpdated?.[id], undefined, `update ${row.name}: ${JSON.stringify(update)}`);
			const stored = sql.prepare("SELECT name FROM dav_cards WHERE id = ?").get(id);
			assert.ok(stored, "card exists");
			const bodyText = await fixture.getCard(stored.name).then((response) => response.text());
			assert.ok(bodyText.includes(`UID:uid-${row.name}`), "UID line stays byte for byte");
			for (const wanted of row.lines) expectLine(bodyText, wanted, row.name);
			expectOtherUnchanged(bodyText, row.other ?? other);
			const second = await call("ContactCard/get", { ids: [id] });
			for (const [key] of Object.entries(row.expect)) assert.ok(second.list[0][key] !== undefined, `GET after update ${row.name}.${key}`);
			if (row.after) row.after(second.list[0]);
		});
	}
	// Server-managed property rows: read-only fields and identity.
	const id = "card_server";
	const serverCard = await call("ContactCard/set", { create: { c: { uid: "server-uid", name: { full: "Server" }, kind: "group", members: { "urn:uuid:m": true } } } });
	const sid = serverCard.created.c.id;
	const got = await call("ContactCard/get", { ids: [sid] });
	assert.equal(got.list[0]["@type"], "Card");
	assert.equal(got.list[0].version, "1.0");
	assert.equal(got.list[0].addressBookIds["card-u1"], true);
	assert.equal(got.list[0].uid, "server-uid");
	assert.match(got.list[0].created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
	assert.match(got.list[0].updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
	for (const [key, value] of Object.entries({ "@type": "Card", version: "1.0", uid: "server-uid", addressBookIds: { "card-u1": true }, created: got.list[0].created, updated: got.list[0].updated })) {
		const response = await call("ContactCard/set", { update: { [sid]: { [key]: value } } });
		assert.equal(response.notUpdated?.[sid], undefined, `echo ${key}`);
		assert.equal(response.updated?.[sid], null);
	}
	const changed = await call("ContactCard/set", { update: { [sid]: { uid: "other-uid" } } });
	assert.equal(changed.notUpdated[sid].type, "invalidProperties");
	assert.deepEqual(changed.notUpdated[sid].properties, ["uid"]);
	const badKind = await call("ContactCard/set", { update: { [sid]: { kind: "individual" } } });
	assert.equal(badKind.notUpdated[sid].type, "invalidProperties");
	void id;
});

test("Apple forms round-trip: X-SOCIALPROFILE, grouped URL + X-ABLabel, X-ABDATE, X-ADDRESSBOOKSERVER-KIND, inline PHOTO blob", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const body = base([
		"X-ADDRESSBOOKSERVER-KIND:group",
		"item1.EMAIL;type=INTERNET:ann@example.test",
		"item1.X-ABLabel:work",
		"X-SOCIALPROFILE;type=twitter;x-user=alice:https://twitter.com/alice",
		"item2.URL:https://example.test/site",
		"item2.X-ABLabel:Website",
		"item3.X-ABDATE:19800101",
		"item3.X-ABLabel:Anniversary",
		"PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUV",
	]);
	insertCard(fixture.sql, body, { id: "card_apple", uid: "uid-apple", name: "apple.vcf" });
	const got = (await fixture.call("ContactCard/get", { ids: ["card_apple"] })).list[0];
	assert.equal(got.kind, "group");
	assert.deepEqual(got.emails.item1, { address: "ann@example.test", label: "work" });
	assert.equal(got.onlineServices.onlineService1.service, "twitter");
	assert.equal(got.onlineServices.onlineService1.user, "alice");
	assert.equal(got.onlineServices.onlineService1.uri, "https://twitter.com/alice");
	assert.equal(got.onlineServices.onlineService1.vCardName, "x-socialprofile");
	assert.equal(got.links.item2.label, "Website");
	assert.equal(got.links.item2.uri, "https://example.test/site");
	assert.equal(got.anniversaries.item3.kind, "wedding");
	const blob = got.media.media1;
	assert.ok(blob.blobId?.startsWith("cm~card_apple~"));
	assert.equal(blob.uri, undefined);
	assert.equal(blob.mediaType, "image/jpeg");
	const blobRead = await fixture.contactsArea.readBlob(fixture.ctxFor("u1"), blob.blobId);
	assert.ok(blobRead);
	assert.equal(blobRead.type, "image/jpeg");
	assert.equal(new Uint8Array(blobRead.body)[0], 0xff);
	assert.equal(new Uint8Array(blobRead.body)[1], 0xd8);
	// Editing the Apple entries keeps their own lines and groups.
	const updated = await fixture.call("ContactCard/set", {
		update: { card_apple: { "onlineServices/onlineService1/user": "alice2", "links/item2/label": "Home", "anniversaries/item3/date/year": 1981 } },
	});
	assert.equal(updated.notUpdated, undefined, JSON.stringify(updated));
	const text = await fixture.getCard("apple.vcf").then((response) => response.text());
	assert.ok(text.includes("X-SOCIALPROFILE"));
	assert.ok(/type=twitter/i.test(text));
	assert.ok(text.includes("alice2"));
	assert.ok(text.includes("item2.URL:https://example.test/site"));
	assert.ok(text.includes("item2.X-ABLabel:Home"));
	assert.ok(text.includes("item3.X-ABDATE"));
	assert.ok(text.includes("item3.X-ABLabel:Anniversary"));
	assert.ok(text.includes("X-ADDRESSBOOKSERVER-KIND:group"));
	assert.ok(text.includes("X-KEEP:unchanged"));
});

test("JSPROP stored properties (localizations, unknown vendor, name extras, personalInfo kind fallback) read back and update as X-JSPROP in 3.0 and JSPROP in 4.0", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const three = base(["X-JSPROP;X-JSPTR=\"/localizations\":{\"fr\":{\"name/full\":\"Jeanne\"}}"]);
	insertCard(fixture.sql, three, { id: "card_js3", uid: "uid-js3", name: "js3.vcf" });
	const got3 = (await fixture.call("ContactCard/get", { ids: ["card_js3"] })).list[0];
	assert.deepEqual(got3.localizations, { fr: { "name/full": "Jeanne" } });
	assert.deepEqual(got3.vCardProps, [["x-keep", {}, "text", "unchanged"]]);
	const update3 = await fixture.call("ContactCard/set", { update: { card_js3: { localizations: { de: { "name/full": "Johanna" } } } } });
	assert.equal(update3.notUpdated, undefined, JSON.stringify(update3));
	const body3 = await fixture.getCard("js3.vcf").then((response) => response.text());
	assert.ok(body3.includes('X-JSPROP;X-JSPTR="/localizations":'));
	assert.ok(body3.includes("Johanna"));
	assert.ok(body3.includes("X-KEEP:unchanged"));
	// 4.0 cards carry plain JSPROP and stay 4.0.
	const four = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:uid-js4\r\nFN:Four\r\nN:Four;;;;\r\nJSPROP;JSPTR=\"/example.com:foo\":{\"bar\":1234}\r\nX-KEEP:kept\r\nEND:VCARD\r\n";
	insertCard(fixture.sql, four, { id: "card_js4", uid: "uid-js4", name: "js4.vcf" });
	const got4 = (await fixture.call("ContactCard/get", { ids: ["card_js4"] })).list[0];
	assert.deepEqual(got4["example.com:foo"], { bar: 1234 });
	assert.equal(got4.localizations, undefined);
	const update4 = await fixture.call("ContactCard/set", { update: { card_js4: { "example.com:foo/bar": 99 } } });
	assert.equal(update4.notUpdated, undefined, JSON.stringify(update4));
	const body4 = await fixture.getCard("js4.vcf").then((response) => response.text());
	assert.ok(body4.startsWith("BEGIN:VCARD\r\nVERSION:4.0\r\n"));
	assert.ok(body4.includes('JSPROP;JSPTR="/example.com:foo":{"bar":99}'));
	assert.ok(body4.includes("X-KEEP:kept"));
	// Unknown vendor value with both a native approximation and JSPROP keeps the approximation and exact value.
	const unknown = await fixture.call("ContactCard/set", { create: { c: { uid: "uid-unknown", name: { full: "Unknown", sortAs: { surname: "Unknown" }, components: [{ kind: "surname", value: "Unknown" }] }, "example.test:custom": { ok: true } } } });
	assert.equal(unknown.notCreated, undefined, JSON.stringify(unknown));
	const uid = unknown.created.c.id;
	const stored = fixture.sql.prepare("SELECT body FROM dav_cards WHERE id = ?").get(uid).body;
	assert.ok(stored.includes('X-JSPROP;X-JSPTR="/example.test:custom"'));
	const round = (await fixture.call("ContactCard/get", { ids: [uid] })).list[0];
	assert.deepEqual(round["example.test:custom"], { ok: true });
	assert.equal(round.name.sortAs.surname, "Unknown");
	const invalid = await fixture.call("ContactCard/set", { update: { [uid]: { "bad property": 1 } } });
	assert.equal(invalid.notUpdated[uid].type, "invalidProperties");
});

test("RFC 9555 examples convert as specified", async (t) => {
	const decode = (lines) => decodeCard(vcard(lines, { uid: "ex" })).card;
	const jscomps = decode(["N;JSCOMPS=\";1;2;2,1;0;6;4,1\":Stevenson;John;Philip,Paul;;Jr.,M.D.;;Jr.", "FN;DERIVED=TRUE:John Stevenson"]);
	assert.deepEqual(jscomps.name.components, [
		{ kind: "given", value: "John" }, { kind: "given2", value: "Philip" }, { kind: "given2", value: "Paul" },
		{ kind: "surname", value: "Stevenson" }, { kind: "generation", value: "Jr." }, { kind: "credential", value: "M.D." },
	]);
	assert.equal(jscomps.name.isOrdered, true);
	assert.equal(jscomps.name.full, "John Stevenson");
	const addr = decode(["ADR;JSCOMPS=\"s,\\, ;11;s, ;10;3\":;;54321 Oak St;Reston;;;;;;;Oak St;54321;;;;;;"]);
	assert.deepEqual(addr.addresses.address1.components, [
		{ kind: "number", value: "54321" }, { kind: "separator", value: " " }, { kind: "name", value: "Oak St" }, { kind: "locality", value: "Reston" },
	]);
	assert.equal(addr.addresses.address1.isOrdered, true);
	assert.equal(addr.addresses.address1.defaultSeparator, ", ");
	const related = decode(["RELATED;TYPE=friend:urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6", "RELATED:https://example.test/john.vcf"]);
	assert.deepEqual(related.relatedTo, { "urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6": { relation: { friend: true } }, "https://example.test/john.vcf": {} });
	const org = decode(["ORG;SORT-AS=\"ABC\":ABC\\, Inc.;North American Division;Marketing"]);
	assert.deepEqual(org.organizations.organization1.units, [{ name: "North American Division" }, { name: "Marketing" }]);
	const phones = decode(["TEL;PROP-ID=PHONE-A;VALUE=uri;PREF=1;TYPE=\"voice,home\":tel:+1-555-555-5555;ext=5555", "TEL;PROP-ID=PHONE-B;VALUE=uri;TYPE=home:tel:+33-01-23-45-67"]);
	assert.equal(phones.phones["PHONE-A"].number, "tel:+1-555-555-5555;ext=5555");
	assert.deepEqual(phones.phones["PHONE-A"].contexts, { private: true });
	assert.deepEqual(phones.phones["PHONE-A"].features, { voice: true });
	assert.equal(phones.phones["PHONE-B"].pref, undefined);
	const note = decode(["NOTE;CREATED=20221123T150132Z;AUTHOR-NAME=\"John\":Office hours are from 0800 to 1715 EST\\, Mon-Fri."]);
	assert.equal(note.notes.note1.note, "Office hours are from 0800 to 1715 EST, Mon-Fri.");
	assert.equal(note.notes.note1.created, "2022-11-23T15:01:32Z");
	assert.equal(note.notes.note1.author.name, "John");
	const titleOrg = decode(["TITLE:Research Scientist", "group1.ROLE:Project Leader", "group1.ORG:ABC, Inc."]);
	assert.equal(titleOrg.titles.group1.organizationId, "group1");
	assert.ok(titleOrg.organizations.group1);
	assert.equal(titleOrg.titles.title1.name, "Research Scientist");
	const ann = decode(["BDAY:19531015T231000Z", "DEATHDATE:19960415", "ANNIVERSARY:19860201"]);
	assert.deepEqual(ann.anniversaries.anniversary1, { kind: "birth", date: { "@type": "Timestamp", utc: "1953-10-15T23:10:00Z" } });
	assert.deepEqual(ann.anniversaries.anniversary2.date, { year: 1996, month: 4, day: 15 });
	assert.deepEqual(ann.anniversaries.anniversary3.date, { year: 1986, month: 2, day: 1 });
	const social = decode(["SOCIALPROFILE;SERVICE-TYPE=Mastodon:https://example.com/@foo"]);
	assert.equal(social.onlineServices.onlineService1.service, "Mastodon");
	assert.equal(social.onlineServices.onlineService1.uri, "https://example.com/@foo");
	const expert = decode(["EXPERTISE;LEVEL=beginner;INDEX=2:Chinese literature", "INTEREST;INDEX=1;LEVEL=medium:r&b music"]);
	assert.equal(expert.personalInfo.personal1.level, "low");
	assert.equal(expert.personalInfo.personal2.listAs, 1);
	const prefs = decode(["LANG;TYPE=work;PREF=1:en", "LANG;TYPE=home:fr"]);
	assert.equal(prefs.preferredLanguages.lang1.language, "en");
	assert.deepEqual(prefs.preferredLanguages.lang2.contexts, { private: true });
});
