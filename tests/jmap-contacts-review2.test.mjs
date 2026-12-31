import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	ROOT, SqliteDatabase, clearDavEnabledCache, clearSeedingCache, counting, loadContactStates, makeFixture, memoryBucket,
	runContactSeeding, seedStep, syncImportedContactsToCards,
} from "./jmap-contacts-helpers.mjs";


function applySqlFile(db, file) {
	const text = readFileSync(join(ROOT, "drizzle", "migrations", file), "utf8");
	for (const raw of text.split(/-->\s*statement-breakpoint/g)) {
		const statement = raw.replace(/^\s*--.*$/gm, "").trim();
		if (statement) db.exec(statement);
	}
}

function resetStats(stats) {
	stats.queries = 0;
	stats.maxParams = 0;
	stats.maxRows = 0;
	stats.maxSql = 0;
	stats.sqls = [];
}

test("upgrade from plugin 1.1.0 blocks deleted imported cards in finished and half-finished books, leaves unseeded and later imports alone", async (t) => {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	const db = database.db;
	// Apply the core migrations a 1.1.0 installation has (through 0127), then create 1.1.0 data.
	for (const file of readdirSync(join(ROOT, "drizzle", "migrations")).filter((name) => name.endsWith(".sql")).sort()) {
		if (file >= "0128") continue;
		applySqlFile(db, file);
	}
	const addUser = db.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, 'x', 'user', 1)");
	for (const id of ["u1", "u2", "u3"]) addUser.run(id, `${id}@one.test`, id);
	db.prepare("UPDATE app_settings SET dav_enabled = 1, dav_contacts_enabled = 1 WHERE id = 'default'").run();
	const addContact = db.prepare("INSERT INTO contacts (id, user_id, email, display_name, source, dav_card_id, created_at) VALUES (?, ?, ?, ?, 'import', ?, ?)");
	// u1: finished seeding; deleted imported card, a carded contact, and an import made after seeding.
	db.prepare("INSERT INTO dav_collections (id, user_id, kind, dead_props, seeded_at, seed_started_at, seed_cursor, created_at, updated_at) VALUES ('card:u1', 'u1', 'addressbook', '{}', 100, 50, 'u1:z@example.test', 1, 1)").run();
	addContact.run("u1:deleted@example.test", "u1", "deleted@example.test", "Deleted", null, 40);
	addContact.run("u1:kept@example.test", "u1", "kept@example.test", "Kept", "card_kept", 40);
	db.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES ('card_kept', 'u1', 'card:u1', 'kept.vcf', 'kept', 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:kept\r\nFN:Kept\r\nEND:VCARD\r\n', '3.0', 'Kept', '[\"kept@example.test\"]', 10, 1, 1)").run();
	addContact.run("u1:later@example.test", "u1", "later@example.test", "Later", null, 60);
	// u2: seeding stopped halfway at cursor u2:m; a before the cursor was already handled, z is still pending.
	db.prepare("INSERT INTO dav_collections (id, user_id, kind, dead_props, seeded_at, seed_started_at, seed_cursor, created_at, updated_at) VALUES ('card:u2', 'u2', 'addressbook', '{}', NULL, 50, 'u2:m@example.test', 1, 2)").run();
	addContact.run("u2:a@example.test", "u2", "a@example.test", "A", null, 40);
	addContact.run("u2:z@example.test", "u2", "z@example.test", "Z", null, 40);
	// u3: no seeding (no address book row yet).
	addContact.run("u3:new@example.test", "u3", "new@example.test", "New", null, 40);

	// Upgrade: 0128 and 0129 run now.
	applySqlFile(db, "0128_dav_collections_jmap_changes.sql");
	applySqlFile(db, "0129_contact_card_state.sql");
	const env = { DB: database, BUCKET: memoryBucket() };
	clearSeedingCache();
	clearDavEnabledCache();
	assert.equal((await loadContactStates(env, ["u1:deleted@example.test"])).get("u1:deleted@example.test").cardBlocked, true);
	assert.equal((await loadContactStates(env, ["u1:kept@example.test"])).get("u1:kept@example.test").cardBlocked, false);
	assert.equal((await loadContactStates(env, ["u1:later@example.test"])).get("u1:later@example.test").cardBlocked, false);
	assert.equal((await loadContactStates(env, ["u2:a@example.test"])).get("u2:a@example.test").cardBlocked, true);
	assert.equal((await loadContactStates(env, ["u2:z@example.test"])).get("u2:z@example.test").cardBlocked, false);
	assert.equal((await loadContactStates(env, ["u3:new@example.test"])).get("u3:new@example.test").cardBlocked, false);

	for (let i = 0; i < 8; i++) await runContactSeeding(env);
	assert.equal(db.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%deleted@example.test%'").get().n, 0, "deleted 1.1.0 import stays deleted after upgrade");
	assert.equal(db.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%later@example.test%'").get().n, 1, "an import made after seeding is eligible");
	assert.equal(db.prepare("SELECT count(*) AS n FROM dav_cards WHERE user_id = 'u2' AND body LIKE '%a@example.test%'").get().n, 0);
	assert.equal(db.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%z@example.test%'").get().n, 1, "the half-finished book continues after its cursor");
	await syncImportedContactsToCards(env, "u3", []);
	assert.equal(db.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%new@example.test%'").get().n, 1, "a book that never seeded still cards its import");
	for (let i = 0; i < 4; i++) await runContactSeeding(env);
	assert.equal(await runContactSeeding(env), 0);
});

test("without contact_card_state (migration pending), cron and seedStep do not recreate unlinked imports; explicit import still cards", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, env } = fixture;
	for (const name of ["contacts_card_state_block", "contacts_card_state_unblock"]) sql.exec(`DROP TRIGGER IF EXISTS ${name}`);
	sql.exec("DROP TABLE contact_card_state");
	sql.prepare("INSERT INTO contacts (id, user_id, email, display_name, source, created_at) VALUES ('u1:old@example.test', 'u1', 'old@example.test', 'Old Import', 'import', 40)").run();
	assert.equal(await runContactSeeding(env), 0);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 0);
	await seedStep(env, "u1");
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards").get().n, 0);
	await syncImportedContactsToCards(env, "u1", ["old@example.test"]);
	assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%old@example.test%'").get().n, 1);
});

test("hand import by email finds late-alphabet contacts in a busy mailbox with a bounded query count", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, env, database } = fixture;
	const insert = sql.prepare("INSERT INTO contacts (id, user_id, email, display_name, source, created_at) VALUES (?, 'u1', ?, NULL, ?, 1)");
	sql.exec("BEGIN");
	for (let i = 0; i < 2600; i++) insert.run(`u1:a${String(i).padStart(5, "0")}@example.test`, `a${String(i).padStart(5, "0")}@example.test`, i % 2 ? "inbound" : "outbound");
	insert.run("u1:zz-last@example.test", "zz-last@example.test", "import");
	sql.exec("COMMIT");
	const { proxy, stats } = counting(database);
	const previous = env.DB;
	env.DB = proxy;
	try {
		resetStats(stats);
		await syncImportedContactsToCards(env, "u1", ["zz-last@example.test"]);
		assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE body LIKE '%zz-last@example.test%'").get().n, 1);
		assert.ok(stats.queries < 40, `import used ${stats.queries} queries`);
		assert.ok(stats.maxParams <= 100, `maxParams ${stats.maxParams}`);
	} finally {
		env.DB = previous;
	}
});

test("a cron step that throws still moves the book to the back so the next user is processed", async (t) => {
	const fixture = await makeFixture(t);
	const { sql, env, database } = fixture;
	sql.prepare("INSERT INTO dav_collections (id, user_id, kind, dead_props, seeded_at, seed_started_at, created_at, updated_at) VALUES ('card:u1', 'u1', 'addressbook', '{}', 100, 100, 1, 1)").run();
	sql.prepare("INSERT INTO dav_collections (id, user_id, kind, dead_props, seeded_at, seed_started_at, created_at, updated_at) VALUES ('card:u2', 'u2', 'addressbook', '{}', 100, 100, 1, 2)").run();
	sql.prepare("INSERT INTO contacts (id, user_id, email, source, created_at) VALUES ('u1:wait@example.test', 'u1', 'wait@example.test', 'import', 60)").run();
	sql.prepare("INSERT INTO contacts (id, user_id, email, source, created_at) VALUES ('u2:wait@example.test', 'u2', 'wait@example.test', 'import', 60)").run();
	const { proxy, stats } = counting(database);
	const previous = env.DB;
	env.DB = proxy;
	try {
		stats.beforeBatch = () => {
			stats.beforeBatch = null;
			throw new Error("connection lost");
		};
		await assert.rejects(() => runContactSeeding(env), /connection lost/);
		assert.equal(await runContactSeeding(env), 1);
		assert.equal(sql.prepare("SELECT count(*) AS n FROM dav_cards WHERE user_id = 'u2' AND body LIKE '%wait@example.test%'").get().n, 1);
	} finally {
		env.DB = previous;
	}
});

test("a JSPROP is ignored when a phone removed every native line for that property", async (t) => {
	const fixture = await makeFixture(t, { seededBook: true });
	const { sql, call } = fixture;
	const body = [
		"BEGIN:VCARD", "VERSION:3.0", "UID:phone-cleared", "FN:Phone Cleared", "N:Cleared;Phone;;;",
		'X-JSPROP;X-JSPTR="/emails":{"email1":{"address":"gone@example.test"}}',
		'X-JSPROP;X-JSPTR="/phones":{"phone1":{"number":"+1 555 0100"}}',
		'X-JSPROP;X-JSPTR="/addresses":{"address1":{"full":"Old Street"}}',
		'X-JSPROP;X-JSPTR="/notes":{"note1":{"note":"old note"}}', "END:VCARD", "",
	].join("\r\n");
	sql.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES ('card_cleared', 'u1', 'card:u1', 'cleared.vcf', 'phone-cleared', ?, '3.0', 'Phone Cleared', '[]', ?, 1, 1)").run(body, new TextEncoder().encode(body).byteLength);
	const got = (await call("ContactCard/get", { ids: ["card_cleared"] })).list[0];
	assert.equal(got.emails, undefined);
	assert.equal(got.phones, undefined);
	assert.equal(got.addresses, undefined);
	assert.equal(got.notes, undefined);
	assert.equal(got.vCardProps, undefined);
});
