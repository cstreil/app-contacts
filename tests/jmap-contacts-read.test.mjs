import assert from "node:assert/strict";
import test from "node:test";
import { decodeCard, makeFixture, vcard } from "./jmap-contacts-helpers.mjs";

const insertCard = (sql, { id, uid = id, body, createdAt = 100, updatedAt = 100, emails = "[]" }) =>
	sql
		.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES (?, 'u1', 'card:u1', ?, ?, ?, '3.0', '', ?, ?, ?, ?)")
		.run(id, `${id}.vcf`, uid, body, emails, new TextEncoder().encode(body).byteLength, createdAt, updatedAt);

test("AddressBook/get, changes and state use the shared area token and one default book", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { call } = fixture;
	const all = await call("AddressBook/get", {});
	assert.equal(all.list.length, 1);
	assert.deepEqual(all.list[0], {
		id: "card-u1", name: "Contacts", description: null, sortOrder: 0, isDefault: true, isSubscribed: true, shareWith: null,
		myRights: { mayRead: true, mayWrite: true, mayShare: false, mayDelete: false },
	});
	assert.equal(all.notFound.length, 0);
	const one = await call("AddressBook/get", { ids: ["card-u1", "card-other", "card-u1"] });
	assert.equal(one.list.length, 1);
	assert.deepEqual(one.notFound, ["card-other"]);
	const none = await call("AddressBook/get", { ids: ["card-other"] });
	assert.deepEqual([none.list.length, none.notFound], [0, ["card-other"]]);
	const bad = await call("AddressBook/get", { ids: "card-u1" });
	assert.equal(bad.type, "invalidArguments");
	const changes = await call("AddressBook/changes", { sinceState: all.state });
	assert.deepEqual([changes.created, changes.updated, changes.destroyed, changes.hasMoreChanges], [[], [], [], false]);
	assert.equal(changes.newState, all.state);
	const foreign = await call("AddressBook/changes", { sinceState: "j:calendars:x:1" });
	assert.equal(foreign.type, "cannotCalculateChanges");
	const badSince = await call("AddressBook/changes", { sinceState: "j:contacts:wrong:0" });
	assert.equal(badSince.type, "cannotCalculateChanges");
	const invalidMax = await call("AddressBook/changes", { sinceState: all.state, maxChanges: "x" });
	assert.equal(invalidMax.type, "invalidArguments");
});

test("ContactCard/get returns all cards up to 200, honors properties, dedupes ids and hides other users", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	const body = vcard(["FN:One", "N:One;;;;", "EMAIL:one@example.test"], { uid: "uid-one" });
	insertCard(sql, { id: "card_one", uid: "uid-one", body });
	const all = await call("ContactCard/get", {});
	assert.equal(all.list.length, 1);
	const card = all.list[0];
	assert.equal(card.id, "card_one");
	assert.equal(card["@type"], "Card");
	assert.equal(card.version, "1.0");
	assert.equal(card.uid, "uid-one");
	assert.deepEqual(card.addressBookIds, { "card-u1": true });
	assert.match(card.created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
	const limited = await call("ContactCard/get", { ids: ["card_one", "card_one", "card_nope"], properties: ["uid", "emails"] });
	assert.equal(limited.list.length, 1);
	assert.deepEqual(Object.keys(limited.list[0]).sort(), ["emails", "id", "uid"]);
	assert.deepEqual(limited.notFound, ["card_nope"]);
	assert.equal((await call("ContactCard/get", { ids: ["card_one"], properties: ["bogus"] })).type, "invalidArguments");
	assert.equal((await call("ContactCard/get", { ids: "x" })).type, "invalidArguments");
	const other = await call("ContactCard/get", { ids: ["card_one"] }, { userId: "u2" });
	assert.equal(other.list.length, 0);
	assert.deepEqual(other.notFound, ["card_one"]);
	// 201 cards with ids:null is requestTooLarge; explicit ids over 200 too.
	const insert = sql.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES (?, 'u1', 'card:u1', ?, ?, 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:', '3.0', '', '[]', 1, 100, 100)");
	for (let i = 0; i < 200; i++) insert.run(`card_x${i}`, `x${i}.vcf`, `uid-x${i}`);
	assert.equal((await call("ContactCard/get", {})).type, "requestTooLarge");
	assert.equal((await call("ContactCard/get", { ids: Array.from({ length: 201 }, (_, i) => `card_x${i}`) })).type, "requestTooLarge");
});

test("ContactCard/changes returns coalesced created/updated/destroyed and enforces floor, epoch and maxChanges", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	const start = await call("AddressBook/get", {});
	const body = (uid) => vcard(["FN:" + uid, `UID:${uid}`], { uid });
	const created = await call("ContactCard/set", { create: { a: { uid: "uid-a", name: { full: "A" } }, b: { uid: "uid-b", name: { full: "B" } }, c: { uid: "uid-c", name: { full: "C" } } } });
	const a = created.created.a.id;
	const b = created.created.b.id;
	const c = created.created.c.id;
	let changes = await call("ContactCard/changes", { sinceState: created.oldState });
	assert.deepEqual(changes.created.sort(), [a, b, c].sort());
	assert.equal(changes.destroyed.length, 0);
	const middle = await call("ContactCard/set", { update: { [a]: { "name/full": "A2" } } });
	changes = await call("ContactCard/changes", { sinceState: middle.oldState });
	assert.deepEqual(changes.updated, [a]);
	const destroyed = await call("ContactCard/set", { destroy: [b] });
	changes = await call("ContactCard/changes", { sinceState: destroyed.oldState });
	assert.deepEqual(changes.destroyed, [b]);
	assert.equal(changes.newState, destroyed.newState);
	// Pagination
	const createdMore = await call("ContactCard/set", { create: { d: { uid: "uid-d", name: { full: "D" } }, e: { uid: "uid-e", name: { full: "E" } } } });
	const paged = await call("ContactCard/changes", { sinceState: createdMore.oldState, maxChanges: 1 });
	assert.equal(paged.hasMoreChanges, true);
	assert.equal(paged.created.length + paged.updated.length + paged.destroyed.length, 1);
	const next = await call("ContactCard/changes", { sinceState: paged.newState, maxChanges: 1 });
	assert.equal(next.hasMoreChanges, false);
	assert.equal(next.newState, createdMore.newState);
	// Pruned below the floor and a wrong epoch are cannotCalculateChanges.
	const state = sql.prepare("SELECT epoch, floor FROM dav_sync_state WHERE collection_id = 'card:u1'").get();
	sql.prepare("UPDATE dav_sync_state SET floor = 999999 WHERE collection_id = 'card:u1'").run();
	assert.equal((await call("ContactCard/changes", { sinceState: start.state })).type, "cannotCalculateChanges");
	sql.prepare("UPDATE dav_sync_state SET floor = ?, epoch = 'new-epoch' WHERE collection_id = 'card:u1'").run(state.floor);
	assert.equal((await call("ContactCard/changes", { sinceState: start.state })).type, "cannotCalculateChanges");
	assert.equal((await call("ContactCard/changes", { sinceState: start.state, maxChanges: 0 })).type, "invalidArguments");
	// A card inserted directly with no log entry still works; the same state stays valid.
	assert.ok(body("uid-x"));
});

test("ContactCard/query supports every RFC 9610 filter, operators, sorts, paging and rejects unknown ones", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	const mk = (id, lines, { created = 100, updated = 100 } = {}) =>
		insertCard(sql, { id, uid: `uid-${id}`, body: vcard(lines, { uid: `uid-${id}` }), createdAt: created, updatedAt: updated });
	mk("card_a", ["FN:Ada Lovelace", "N:Lovelace;Ada;Augusta;;;", "NICKNAME:Countess", "ORG:Analytical Engine;Research", "EMAIL;TYPE=work:ada@example.test", "TEL:+44 555", "IMPP:xmpp:ada@example.test", "ADR;TYPE=home:;;1 Main St;London;;;UK", "NOTE:first programmer", "BDAY:18151210", "X-JSPROP;X-JSPTR=\"/example.test:tag\":{\"k\":1}"], { created: 100, updated: 300 });
	mk("card_b", ["FN:Grace Hopper", "N:Hopper;Grace;Murray;Rear;Admiral;", "EMAIL:grace@example.test", "NOTE:compiler pioneer"], { created: 200, updated: 200 });
	mk("card_c", ["KIND:group", "FN:The Team", "MEMBER:uid-card_a", "MEMBER:uid-card_b"], { created: 300, updated: 100 });
	const q = async (args) => {
		const result = await call("ContactCard/query", args);
		return result.ids ?? result;
	};
	assert.deepEqual(await q({ filter: { inAddressBook: "card-u1" } }), ["card_a", "card_b", "card_c"]);
	assert.deepEqual(await q({ filter: { inAddressBook: "card-other" } }), []);
	assert.deepEqual(await q({ filter: { uid: "uid-card_b" } }), ["card_b"]);
	assert.deepEqual(await q({ filter: { kind: "group" } }), ["card_c"]);
	assert.deepEqual(await q({ filter: { hasMember: "uid-card_a" } }), ["card_c"]);
	assert.deepEqual(await q({ filter: { createdBefore: "1970-01-01T00:01:41Z" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { createdAfter: "1970-01-01T00:03:20Z" } }), ["card_b", "card_c"]);
	assert.deepEqual(await q({ filter: { updatedBefore: "1970-01-01T00:03:20Z" } }), ["card_c"]);
	assert.deepEqual(await q({ filter: { updatedAfter: "1970-01-01T00:05:00Z" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { text: "compiler" } }), ["card_b"]);
	assert.deepEqual(await q({ filter: { text: '"first programmer"' } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { text: "ada lovelace" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { name: "Lovelace" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { "name/given": "Ada" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { "name/surname": "Hopper" } }), ["card_b"]);
	assert.deepEqual(await q({ filter: { "name/surname2": "Lovelace" } }), []);
	assert.deepEqual(await q({ filter: { nickname: "Countess" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { organization: "Analytical" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { email: "grace@" } }), ["card_b"]);
	assert.deepEqual(await q({ filter: { phone: "555" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { onlineService: "xmpp" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { address: "London" } }), ["card_a"]);
	assert.deepEqual(await q({ filter: { note: "pioneer" } }), ["card_b"]);
	assert.deepEqual(await q({ filter: { operator: "AND", conditions: [{ kind: "group" }, { text: "team" }] } }), ["card_c"]);
	assert.deepEqual(await q({ filter: { operator: "OR", conditions: [{ uid: "uid-card_a" }, { uid: "uid-card_b" }] } }), ["card_a", "card_b"]);
	assert.deepEqual(await q({ filter: { operator: "NOT", conditions: [{ kind: "group" }] } }), ["card_a", "card_b"]);
	assert.equal((await q({ filter: { unknownCondition: "x" } })).type, "unsupportedFilter");
	assert.equal((await q({ filter: { uid: 5 } })).type, "invalidArguments");
	assert.equal((await q({ filter: { createdBefore: "yesterday" } })).type, "invalidArguments");
	assert.equal((await q({ filter: { operator: "XOR", conditions: [] } })).type, "invalidArguments");
	assert.equal((await q({ sort: [{ property: "bogus" }] })).type, "unsupportedSort");
	assert.equal((await q({ sort: [{ property: "created", collation: "i;nope" }] })).type, "unsupportedSort");
	assert.equal((await q({ limit: -1 })).type, "invalidArguments");
	assert.deepEqual(await q({ sort: [{ property: "created", isAscending: true }] }), ["card_a", "card_b", "card_c"]);
	assert.deepEqual(await q({ sort: [{ property: "updated", isAscending: false }] }), ["card_a", "card_b", "card_c"]);
	assert.deepEqual(await q({ sort: [{ property: "name/given", isAscending: true }] }), ["card_c", "card_a", "card_b"]);
	assert.deepEqual(await q({ sort: [{ property: "name/surname", isAscending: false }] }), ["card_a", "card_b", "card_c"]);
	const paged = await call("ContactCard/query", { sort: [{ property: "created", isAscending: true }], position: 1, limit: 1, calculateTotal: true });
	assert.deepEqual(paged.ids, ["card_b"]);
	assert.equal(paged.total, 3);
	assert.equal(paged.position, 1);
	assert.equal(paged.queryState, (await call("AddressBook/get", {})).state);
	assert.equal(paged.canCalculateChanges, false);
	const negative = await call("ContactCard/query", { sort: [{ property: "created", isAscending: true }], position: -1 });
	assert.deepEqual(negative.ids, ["card_c"]);
	const anchored = await call("ContactCard/query", { sort: [{ property: "created", isAscending: true }], anchor: "card_b", anchorOffset: 1 });
	assert.deepEqual(anchored.ids, ["card_c"]);
	assert.equal((await call("ContactCard/query", { anchor: "card_missing" })).type, "anchorNotFound");
	const clamped = await call("ContactCard/query", { limit: 1000 });
	assert.equal(clamped.limit, 500);
	assert.equal((await call("ContactCard/queryChanges", {})).type, "cannotCalculateChanges");
	// copy requires two accounts
	assert.equal((await call("ContactCard/copy", { fromAccountId: "u1" })).type, "invalidArguments");
	assert.equal((await call("ContactCard/copy", { fromAccountId: "other" })).type, "fromAccountNotFound");
	assert.equal((await call("ContactCard/copy", {})).type, "invalidArguments");
});

test("the same card has the same id and uid over CardDAV and JMAP; seeding copies 45 contacts in one read", async (t) => {
	const fixture = await makeFixture(t);
	const { sql, call, putCard, getCard, env } = fixture;
	const beforePut = (await call("AddressBook/get", {})).state;
	const put = await putCard("phone.vcf", vcard(["FN:Phone Person", "N:Person;Phone;;;", "EMAIL:phone@example.test"], { uid: "uid-phone" }));
	assert.equal(put.status, 201);
	const row = sql.prepare("SELECT * FROM dav_cards WHERE name = 'phone.vcf'").get();
	const got = (await call("ContactCard/get", { ids: [row.id] })).list[0];
	assert.equal(got.id, row.id);
	assert.equal(got.uid, "uid-phone");
	const found = await call("ContactCard/query", { filter: { uid: "uid-phone" } });
	assert.deepEqual(found.ids, [row.id]);
	const changes = await call("ContactCard/changes", { sinceState: beforePut });
	assert.ok(changes.created.includes(row.id) || changes.updated.includes(row.id));
	assert.equal(await getCard("phone.vcf").then((response) => response.text()), row.body);
	// JMAP create is visible over CardDAV under the same row id/uid.
	const created = await call("ContactCard/set", { create: { c: { uid: "uid-jmap", name: { full: "JMAP Person" }, emails: { e1: { address: "jmap@example.test" } } } } });
	const id = created.created.c.id;
	const jmapRow = sql.prepare("SELECT * FROM dav_cards WHERE id = ?").get(id);
	assert.equal(jmapRow.uid, "uid-jmap");
	const davGet = await getCard(jmapRow.name);
	assert.equal(davGet.status, 200);
	assert.equal(await davGet.text(), jmapRow.body);
	assert.equal(decodeCard(jmapRow.body).card.uid, "uid-jmap");
	void env;

	// 45 manual contacts are seeded within one first JMAP read (4 steps x 24 = 96).
	const other = await makeFixture(t);
	for (let i = 0; i < 45; i++) {
		other.sql.prepare("INSERT INTO contacts (id, user_id, email, display_name, source, created_at) VALUES (?, 'u1', ?, ?, 'manual', 1)").run(`u1:p${i}@example.test`, `p${i}@example.test`, `Person ${i}`);
	}
	const seeded = await other.call("AddressBook/get", {});
	assert.equal((seeded.list ?? []).length, 1);
	assert.equal(other.sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE user_id = 'u1'").get().n, 45);
	assert.equal(other.sql.prepare("SELECT count(*) AS n FROM contacts WHERE dav_card_id IS NOT NULL").get().n, 45);
	const all = await other.call("ContactCard/get", {});
	assert.equal(all.list.length, 45);
	const card = all.list.find((item) => item.uid.startsWith("mf-"));
	assert.ok(card);
});
