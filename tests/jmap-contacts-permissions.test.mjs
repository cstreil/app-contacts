import assert from "node:assert/strict";
import test from "node:test";
import {
	clearJmapAreaCache, forgetPluginStates, isAppAvailable, listBackupTables, loadJmapArea, makeFixture, savePluginState, vcard,
} from "./jmap-contacts-helpers.mjs";

test("contacts belong to the key's own user: mailbox sharing and delegate access never expose the owner's cards", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call, env } = fixture;
	const created = await call("ContactCard/set", { create: { c: { uid: "owner-uid", name: { full: "Owner Person" }, emails: { e1: { address: "owner@example.test" } } } }, accountId: "u1" });
	assert.equal(created.notCreated, undefined, JSON.stringify(created));
	const id = created.created.c.id;
	assert.equal(sql.prepare("SELECT collection_id FROM dav_cards WHERE id = ?").get(id).collection_id, "card:u1");
	// A shared-mailbox delegate (u2) asking with their own JMAP account sees nothing of u1's book.
	const asDelegate = (method, args = {}) => fixture.contactsArea.methods[method]({ ...fixture.ctxFor("u2"), auth: { ...fixture.ctxFor("u2").auth, userId: "u2", user: { id: "u2", email: "u2@one.test", sharedMailboxes: ["mb-shared"] } } }, { accountId: "u2", ...args });
	const get = await asDelegate("ContactCard/get", { ids: [id] });
	assert.equal(get.accountId, "u2");
	assert.equal(get.list.length, 0);
	assert.deepEqual(get.notFound, [id]);
	const query = await asDelegate("ContactCard/query", { filter: { inAddressBook: "card-u1" } });
	assert.deepEqual(query.ids, []);
	const ownedGet = await call("ContactCard/get", { ids: [id] });
	assert.equal(ownedGet.list.length, 1);
	// A card created by u2 lives in u2's own collection and cannot be reached by u1.
	const other = await call("ContactCard/set", { create: { c: { uid: "delegate-uid", name: { full: "Delegate Person" } } } }, { userId: "u2" });
	assert.equal(other.notCreated, undefined, JSON.stringify(other));
	const otherId = other.created.c.id;
	assert.equal(sql.prepare("SELECT collection_id FROM dav_cards WHERE id = ?").get(otherId).collection_id, "card:u2");
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE user_id = 'u2'").get().n, 1);
	assert.deepEqual((await call("ContactCard/get", { ids: [otherId] })).notFound, [otherId]);
	// A mailbox-scoped app password with the jmap scope still gets the user's own whole book: no mailbox filter is applied.
	const scoped = { ...fixture.ctxFor("u1"), auth: { ...fixture.ctxFor("u1").auth, scopes: ["jmap"], mailboxScoped: true, mailboxIds: ["mb-primary"] } };
	const scopedGet = await fixture.contactsArea.methods["ContactCard/get"](scoped, { accountId: "u1", ids: [id] });
	assert.equal(scopedGet.list.length, 1);
	assert.equal(scopedGet.list[0].uid, "owner-uid");
	void env;
});

test("app switches hide the contacts area and its methods; the adapter is loadable only while the app is on", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	clearJmapAreaCache();
	const adapterOn = await loadJmapArea(fixture.env, "contacts");
	assert.ok(adapterOn);
	assert.equal(adapterOn.capability, "urn:ietf:params:jmap:contacts");
	assert.deepEqual(await adapterOn.accountCapability(fixture.ctxFor("u1")), { maxAddressBooksPerCard: 1, mayCreateAddressBook: false });
	assert.deepEqual(adapterOn.eventTypes, ["AddressBook", "ContactCard"]);
	assert.equal(await isAppAvailable(fixture.env, "app-contacts"), true);
	await savePluginState(fixture.env, "app-contacts", { enabled: false });
	forgetPluginStates(fixture.env);
	clearJmapAreaCache();
	assert.equal(await isAppAvailable(fixture.env, "app-contacts"), false);
	assert.equal(await loadJmapArea(fixture.env, "contacts"), null);
	await savePluginState(fixture.env, "app-contacts", { enabled: true });
	forgetPluginStates(fixture.env);
	clearJmapAreaCache();
	assert.ok(await loadJmapArea(fixture.env, "contacts"));
	// The admin DAV switch does not gate JMAP Contacts (only the app switch does).
	fixture.sql.prepare("UPDATE app_settings SET dav_enabled = 0, dav_contacts_enabled = 0 WHERE id = 'default'").run();
	assert.ok(await loadJmapArea(fixture.env, "contacts"));
});

test("old database without the new dav_collections triggers still works for all reads and writes", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	sql.exec("DROP TRIGGER IF EXISTS dav_changes_collections_ai");
	sql.exec("DROP TRIGGER IF EXISTS dav_changes_collections_au");
	sql.exec("DROP TRIGGER IF EXISTS dav_changes_collections_ad");
	const before = await call("AddressBook/get", {});
	const update = await call("AddressBook/set", { update: { "card-u1": { name: "Renamed on old DB" } } });
	assert.equal(update.notUpdated, undefined, JSON.stringify(update));
	assert.equal(update.oldState, update.newState, "no trigger, no log row yet");
	const after = await call("AddressBook/get", {});
	assert.equal(after.list[0].name, "Renamed on old DB");
	const changes = await call("AddressBook/changes", { sinceState: before.state });
	assert.deepEqual([changes.updated, changes.hasMoreChanges], [[], false]);
	const created = await call("ContactCard/set", { create: { c: { uid: "old-db-uid", name: { full: "Old DB Card" } } } });
	assert.equal(created.notCreated, undefined, JSON.stringify(created));
	const id = created.created.c.id;
	const get = await call("ContactCard/get", { ids: [id] });
	assert.equal(get.list.length, 1);
	const updateCard = await call("ContactCard/set", { update: { [id]: { "name/full": "Old DB Renamed" } } });
	assert.equal(updateCard.notUpdated, undefined);
	assert.equal((await call("ContactCard/get", { ids: [id] })).list[0].name.full, "Old DB Renamed");
	const destroyed = await call("ContactCard/set", { destroy: [id] });
	assert.deepEqual(destroyed.destroyed, [id]);
	// Even before the dav_collections table exists, reads answer defaults/empty instead of 500.
	sql.exec("DROP TABLE dav_collections");
	sql.exec("DROP TABLE dav_changes");
	const book = await call("AddressBook/get", {});
	assert.equal(book.list[0].name, "Contacts");
	const cards = await call("ContactCard/get", {});
	assert.equal(cards.list.length, 0);
	const listChanges = await call("ContactCard/changes", { sinceState: created.oldState });
	assert.equal(listChanges.type, "cannotCalculateChanges");
});

test("backup table lists keep contacts, contact_details, dav_collections and dav_cards", () => {
	const tables = listBackupTables();
	for (const table of ["contacts", "contact_details", "dav_collections", "dav_cards"]) assert.ok(tables.includes(table), table);
	assert.ok(tables.indexOf("contacts") < tables.indexOf("contact_details"));
	assert.ok(tables.indexOf("dav_collections") < tables.indexOf("dav_cards"));
	// Migration-pending reads do not depend on the triggers; the schema itself is unchanged (expand only).
	const fixture = undefined;
	void fixture;
	void vcard;
});
