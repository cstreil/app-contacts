import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "../../../tests/helpers/real-db.mjs";
import { jmapContactCorpus } from "./jmap-contact-corpus-bodies.mjs";

const { app, newDatabase } = await loadApp("contacts-book-save", `
	export * as bookItem from "./extensions/plugin-app-contacts/src/routes/book-item.ts";
	export { createSession } from "./src/lib/auth/session.ts";
	export { applyFieldsToCard, fieldsFromCard, firstTitleName, phoneEntries, addressEntries, cardEmails } from "./extensions/plugin-app-contacts/src/routes/book/card-fields.ts";
	export { formFromCard, buildFields, diffFields } from "./extensions/plugin-app-contacts/src/components/book/contact-form-utils.ts";
	export { decodeCard } from "./extensions/plugin-app-contacts/src/jmap/card-decode.ts";
	export { encodeCardUpdate } from "./extensions/plugin-app-contacts/src/jmap/card-encode.ts";
	export { extraFields, relationRows } from "./extensions/plugin-app-contacts/src/components/book/contact-detail-utils.ts";
`);

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a += 0x6d2b79f5;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const physicalLines = (body) => body.split("\r\n").filter((line) => line.length > 0);
function stripProperties(body, properties) {
	const out = [];
	let skipping = false;
	for (const line of body.split("\r\n")) {
		if (line.startsWith(" ") || line.startsWith("\t")) {
			if (!skipping) out.push(line);
			continue;
		}
		const head = line.split(":", 1)[0];
		const property = head.split(";", 1)[0].replace(/^[^.]*\./, "").toUpperCase();
		skipping = properties.has(property);
		if (!skipping) out.push(line);
	}
	return out;
}

const escapeSql = (value) => value.replace(/'/g, "''");

const SHAPE_BODY = [
	"BEGIN:VCARD", "VERSION:4.0", "UID:shape-1", "FN:John Doe",
	"N:Doe;John;Paul,Middle;Dr.;PhD,MBA;Costa;Jr.",
	"NICKNAME:Johnny",
	"ROLE:Manager", "ROLE:Lead", "TITLE:Engineer", "TITLE:Architect",
	"EMAIL:john@example.test", "END:VCARD", "",
].join("\r\n");

async function fixture(t, extraSeed = "") {
	const rows = jmapContactCorpus.map((item, index) => {
		const uid = `corpus-${index}`;
		const body = item.body.replace(/^UID:[^\r\n]*/m, `UID:${uid}`);
		const fn = body.match(/^FN:(.*)$/m)?.[1] ?? "";
		const size = new TextEncoder().encode(body).byteLength;
		return `('card_corpus_${index}', 'admin', 'card:admin', 'corpus-${index}.vcf', '${uid}', '${escapeSql(body)}', '3.0', '${escapeSql(fn)}', '[]', ${size}, 100, 100)`;
	});
	rows.push(`('card_shape', 'admin', 'card:admin', 'shape.vcf', 'shape-1', '${escapeSql(SHAPE_BODY)}', '4.0', 'John Doe', '["john@example.test"]', ${new TextEncoder().encode(SHAPE_BODY).byteLength}, 100, 100)`);
	const seed = `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('admin', 'admin@example.com', 'hash', 'Admin', 'admin', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'admin', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb-admin', 'admin', 'domain-1', 'admin', 'personal', 1);
		INSERT INTO license_settings (id, instance_id, plan, state, features, updated_at) VALUES ('default', 'contacts-book-save-test', 'team', 'active', '[]', 1);
		INSERT INTO dav_collections (id, user_id, kind, dead_props, created_at, updated_at) VALUES ('card:admin', 'admin', 'addressbook', '{}', 1, 1);
		INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES ${rows.join(",")};
		${extraSeed}
	`;
	const db = await newDatabase(t, seed);
	globalThis.__mailflareNodeEnv = db.env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const token = await app.createSession(db.env, "admin");
	async function call(handler, input) {
		const headers = { Authorization: `Bearer ${token}`, ...(input.body ? { "Content-Type": "application/json" } : {}) };
		return handler(new Request(`https://mail.test${input.path}`, { method: input.method ?? "GET", headers, body: input.body ? JSON.stringify(input.body) : undefined }), { params: Promise.resolve(input.params ?? {}) });
	}
	return { ...db, call };
}

const FIELD_CHANGES = [
	{ name: "note", properties: ["NOTE"], mutate: (form, i) => { form.note = `Changed note ${i} — café ☕`; } },
	{ name: "phones", properties: ["TEL"], mutate: (form, i) => { form.phones = [...form.phones, { kind: "work", value: `+49 30 555 ${String(1000 + i)}` }]; }, additive: true },
	{ name: "emails", properties: ["EMAIL"], mutate: (form, i) => { form.emails = [...form.emails, `save.${i}@example.test`]; }, additive: true },
	{ name: "full name", properties: ["FN"], mutate: (form, i) => { form.name.full = `Changed Name ${i}`; } },
	{ name: "given name", properties: ["N"], mutate: (form, i) => { form.name.given = `Renamed${i}`; } },
	{ name: "organization", properties: ["ORG"], mutate: (form, i) => { form.organization = `Changed Org ${i}`; } },
	{ name: "title", properties: ["TITLE"], mutate: (form, i) => { form.title = `Changed Title ${i}`; } },
	{ name: "websites", properties: ["URL"], mutate: (form, i) => { form.websites = [...form.websites, `https://changed-${i}.example.test/`]; }, additive: true },
	{ name: "birthday", properties: ["BDAY", "JSPROP"], mutate: (form, i) => { form.birthday = `19${String(60 + (i % 30)).padStart(2, "0")}-03-14`; } },
	{ name: "nickname", properties: ["NICKNAME"], mutate: (form, i) => { form.nickname = `Nick ${i}`; } },
	{ name: "addresses", properties: ["ADR"], mutate: (form, i) => {
		if (form.addresses.length) form.addresses = [{ ...form.addresses[0], value: `${i} Changed Street, Town` }, ...form.addresses.slice(1)];
		else form.addresses = [{ kind: "home", value: `${i} Changed Street, Town` }];
	} },
];

test("on the JMAP corpus, changing one field writes only that field's vCard lines and a no-op save keeps ETag and body", async (t) => {
	const { call, sqlite } = await fixture(t);
	const random = mulberry32(20261231);
	let saves = 0;
	for (const [index, item] of jmapContactCorpus.entries()) {
		const id = `card_corpus_${index}`;
		const before = await (await call(app.bookItem.GET, { path: `/api/contacts/book/${id}?mailboxId=mb-admin`, params: { id } })).json();
		assert.equal(before.kind, "card", item.name);
		let current = before;
		for (let step = 0; step < 10; step++) {
			const choice = FIELD_CHANGES[Math.floor(random() * FIELD_CHANGES.length)];
			const form = app.formFromCard(current.card);
			const initialFields = app.buildFields(form);
			choice.mutate(form, step);
			const changed = app.diffFields(initialFields, app.buildFields(form));
			assert.ok(Object.keys(changed).length > 0, `${item.name}: ${choice.name} changed`);
			const rowBefore = sqlite.prepare("SELECT body, updated_at FROM dav_cards WHERE id = ?").get(id);
			const beforeEmailLines = physicalLines(rowBefore.body).filter((line) => line.toUpperCase().includes("EMAIL"));
			const beforePhoneLines = physicalLines(rowBefore.body).filter((line) => line.toUpperCase().includes("TEL"));
			const beforeUrlLines = physicalLines(rowBefore.body).filter((line) => line.toUpperCase().includes("URL"));
			const response = await call(app.bookItem.PUT, {
				method: "PUT", path: `/api/contacts/book/${id}?mailboxId=mb-admin`, params: { id },
				body: { mailboxId: "mb-admin", fields: changed, expectedVersion: current.version },
			});
			assert.equal(response.status, 200, `${item.name} ${choice.name}: ${await response.clone().text()}`);
			current = (await response.json()).detail;
			const rowAfter = sqlite.prepare("SELECT body, updated_at FROM dav_cards WHERE id = ?").get(id);
			const allowed = new Set(choice.properties);
			assert.deepEqual(stripProperties(rowAfter.body, allowed), stripProperties(rowBefore.body, allowed), `${item.name} ${choice.name}: untouched lines stay byte for byte`);
			assert.notEqual(rowAfter.body, rowBefore.body, `${item.name} ${choice.name}: changed lines written`);
			if (choice.additive) {
				const afterLines = physicalLines(rowAfter.body);
				if (choice.name === "emails") for (const line of beforeEmailLines) assert.ok(afterLines.includes(line), `${item.name}: old email line kept: ${line}`);
				if (choice.name === "phones") for (const line of beforePhoneLines) assert.ok(afterLines.includes(line), `${item.name}: old phone line kept: ${line}`);
				if (choice.name === "websites") for (const line of beforeUrlLines) assert.ok(afterLines.includes(line), `${item.name}: old URL line kept: ${line}`);
			}
			saves++;

			// No-op save of the same form: nothing written and same ETag/version.
			const noOpFields = app.buildFields(app.formFromCard(current.card));
			const noOp = await call(app.bookItem.PUT, {
				method: "PUT", path: `/api/contacts/book/${id}?mailboxId=mb-admin`, params: { id },
				body: { mailboxId: "mb-admin", fields: noOpFields, expectedVersion: current.version },
			});
			assert.equal(noOp.status, 200);
			const noOpBody = await noOp.json();
			assert.equal(noOpBody.detail.version, current.version, `${item.name}: no-op keeps version`);
			const rowNoOp = sqlite.prepare("SELECT body, updated_at FROM dav_cards WHERE id = ?").get(id);
			assert.equal(rowNoOp.body, rowAfter.body, `${item.name}: no-op keeps body`);
			assert.equal(rowNoOp.updated_at, rowAfter.updated_at, `${item.name}: no-op does not write`);
		}
	}
	assert.ok(saves >= jmapContactCorpus.length * 10);
});

test("multi-valued N components, several titles and roles stay intact when only display name, nickname or one name part change", async (t) => {
	const { call, sqlite } = await fixture(t);
	const id = "card_shape";
	let current = await (await call(app.bookItem.GET, { path: `/api/contacts/book/${id}?mailboxId=mb-admin`, params: { id } })).json();
	const original = sqlite.prepare("SELECT body FROM dav_cards WHERE id = ?").get(id).body;
	const titleRoleLines = physicalLines(original).filter((line) => /^(TITLE|ROLE):/.test(line));
	assert.deepEqual(titleRoleLines, ["ROLE:Manager", "ROLE:Lead", "TITLE:Engineer", "TITLE:Architect"]);
	assert.equal(app.formFromCard(current.card).name.additional, "Paul Middle");
	assert.equal(app.formFromCard(current.card).name.suffix, "PhD MBA");
	assert.equal(app.formFromCard(current.card).title, "Engineer");
	async function saveChanged(mutate, allowedProperties) {
		const form = app.formFromCard(current.card);
		const initialFields = app.buildFields(form);
		mutate(form);
		const changed = app.diffFields(initialFields, app.buildFields(form));
		const before = sqlite.prepare("SELECT body FROM dav_cards WHERE id = ?").get(id).body;
		const response = await call(app.bookItem.PUT, {
			method: "PUT", path: `/api/contacts/book/${id}?mailboxId=mb-admin`, params: { id },
			body: { mailboxId: "mb-admin", fields: changed, expectedVersion: current.version },
		});
		assert.equal(response.status, 200, await response.clone().text());
		current = (await response.json()).detail;
		const after = sqlite.prepare("SELECT body FROM dav_cards WHERE id = ?").get(id).body;
		assert.deepEqual(stripProperties(after, new Set(allowedProperties)), stripProperties(before, new Set(allowedProperties)), `only ${allowedProperties.join(",")} lines change`);
		assert.deepEqual(physicalLines(after).filter((line) => /^(TITLE|ROLE):/.test(line)), titleRoleLines, "roles and titles stay byte for byte");
		return { before, after };
	}

	// Only the display name: FN changes, N with its multi-valued components stays byte for byte.
	const display = await saveChanged((form) => { form.name.full = "Dr. John Doe"; }, ["FN"]);
	assert.ok(display.after.includes("FN:Dr. John Doe"));
	assert.ok(display.after.includes("N:Doe;John;Paul,Middle;Dr.;PhD,MBA;Costa;Jr."), display.after);
	assert.ok(!display.after.includes("Paul Middle,Paul Middle"));
	assert.ok(!display.after.includes("PhD MBA,PhD MBA"));

	// Only the nickname: NICKNAME changes, names and roles stay.
	const nickname = await saveChanged((form) => { form.nickname = "JD"; }, ["NICKNAME"]);
	assert.ok(physicalLines(nickname.after).some((line) => /^NICKNAME(?:;|:)/.test(line) && line.endsWith(":JD")), nickname.after);
	assert.ok(nickname.after.includes("N:Doe;John;Paul,Middle;Dr.;PhD,MBA;Costa;Jr."));

	// Only one name part: given changes, FN stays, multi-valued given2/suffix and surname2/generation keep their values without duplicates.
	const onePart = await saveChanged((form) => { form.name.given = "Jonathan"; }, ["N"]);
	assert.ok(onePart.after.includes("FN:Dr. John Doe"), "display name untouched");
	assert.ok(!onePart.after.includes("Paul Middle"), onePart.after);
	assert.ok(!onePart.after.includes("PhD MBA"), onePart.after);
	const components = app.decodeCard(onePart.after).card.name.components;
	const values = (kind) => components.filter((part) => part.kind === kind).map((part) => part.value);
	assert.deepEqual(values("given"), ["Jonathan"]);
	assert.deepEqual(values("given2"), ["Paul", "Middle"]);
	assert.deepEqual(values("credential"), ["PhD", "MBA"]);
	assert.deepEqual(values("surname2"), ["Costa"]);
	assert.deepEqual(values("generation"), ["Jr."]);
});

test("a ROLE before TITLE never shows up in the Title field or gets overwritten", async (t) => {
	const { call, sqlite } = await fixture(t);
	const id = "card_shape";
	const detail = await (await call(app.bookItem.GET, { path: `/api/contacts/book/${id}?mailboxId=mb-admin`, params: { id } })).json();
	assert.equal(app.fieldsFromCard(detail.card).title, "Engineer");
	assert.equal(app.firstTitleName(detail.card), "Engineer");
	const saved = await call(app.bookItem.PUT, {
		method: "PUT", path: `/api/contacts/book/${id}?mailboxId=mb-admin`, params: { id },
		body: { mailboxId: "mb-admin", fields: { title: "Principal Engineer" }, expectedVersion: detail.version },
	});
	assert.equal(saved.status, 200, await saved.clone().text());
	const body = sqlite.prepare("SELECT body FROM dav_cards WHERE id = ?").get(id).body;
	const titleLines = physicalLines(body).filter((line) => /^TITLE(?:;|:)/.test(line));
	assert.ok(body.includes("ROLE:Manager"), body);
	assert.ok(body.includes("ROLE:Lead"), body);
	assert.ok(titleLines.some((line) => line.endsWith(":Principal Engineer")), body);
	assert.ok(titleLines.some((line) => line.endsWith(":Architect")), body);
	assert.ok(!body.includes("ROLE:Principal Engineer"), body);
	assert.ok(!titleLines.some((line) => line.endsWith(":Engineer")), body);
	const titles = Object.values(app.decodeCard(body).card.titles);
	assert.deepEqual(titles.filter((entry) => entry.kind === "role").map((entry) => entry.name), ["Manager", "Lead"]);
	assert.deepEqual(titles.filter((entry) => entry.kind !== "role").map((entry) => entry.name), ["Principal Engineer", "Architect"]);
	const onlyRole = app.decodeCard("BEGIN:VCARD\r\nVERSION:3.0\r\nUID:role-only\r\nFN:Only Role\r\nN:Role;Only;;;\r\nROLE:Manager\r\nEND:VCARD\r\n");
	assert.equal(app.fieldsFromCard(onlyRole.card).title, "");
	const added = app.applyFieldsToCard(onlyRole.card, { title: "Engineer" });
	const encoded = app.encodeCardUpdate(onlyRole, added);
	assert.ok(encoded.includes("ROLE:Manager"), encoded);
	assert.ok(encoded.includes("TITLE:Engineer"), encoded);
});

test("untouched birthday forms, units-only organizations, equal entries and extra name components survive a save", () => {
	const same = (value) => JSON.parse(JSON.stringify(value));
	const partialBday = (date) => ({
		"@type": "Card", version: "1.0", uid: "edge",
		name: { full: "Ana Silva Costa Jr.", components: [
			{ kind: "title", value: "Dr." }, { kind: "given", value: "Ana" }, { kind: "surname", value: "Silva" },
			{ kind: "surname2", value: "Costa" }, { kind: "generation", value: "Jr." },
		] },
		anniversaries: { a1: { kind: "birth", date } },
		organizations: { organization1: { units: [{ name: "R&D" }] } },
		phones: {
			phone1: { number: "+1 555 0100", pref: 1, features: { mobile: true }, label: "Mobile A" },
			phone2: { number: "+1 555 0100", pref: 2, contexts: { work: true }, label: "Work B" },
		},
		addresses: {
			address1: { full: "Same Street 1", pref: 1, contexts: { private: true }, label: "Home A" },
			address2: { full: "Same Street 1", pref: 2, contexts: { work: true }, label: "Work B" },
		},
		auto: "keep",
	});
	for (const date of [{ year: 1985 }, { year: 1985, month: 6 }, { year: 1985, month: 6, day: 7, time: "12:00:00Z" }]) {
		const card = partialBday(date);
		const fields = app.fieldsFromCard(card);
		const roundTrip = app.applyFieldsToCard(card, fields);
		assert.deepEqual(roundTrip, card, "unchanged fields never rewrite partial/timestamp birthdays or units");
		if (fields.birthday === "") assert.deepEqual(app.applyFieldsToCard(card, { birthday: "" }).anniversaries, card.anniversaries);
		else assert.deepEqual(app.applyFieldsToCard(card, { birthday: fields.birthday }).anniversaries, card.anniversaries);
		assert.deepEqual(app.applyFieldsToCard(card, { organization: "" }).organizations, card.organizations);
	}
	const units = partialBday({ year: 1985, month: 6, day: 7 });
	const named = app.applyFieldsToCard(units, { organization: "New Org" });
	assert.equal(named.organizations.organization1.name, "New Org");
	assert.deepEqual(named.organizations.organization1.units, [{ name: "R&D" }], "units survive a name change");
	const cleared = app.applyFieldsToCard(named, { organization: "" });
	assert.equal(cleared.organizations.organization1.name, undefined);
	assert.deepEqual(cleared.organizations.organization1.units, [{ name: "R&D" }], "units-only organization stays");

	const phones = partialBday({ year: 1985, month: 6, day: 7 });
	const unchangedPhones = app.applyFieldsToCard(phones, app.fieldsFromCard(phones));
	assert.deepEqual(unchangedPhones.phones, phones.phones, "equal phone values with different kinds never collapse");
	assert.deepEqual(unchangedPhones.addresses, phones.addresses, "equal address values with different kinds never collapse");
	const oneChangedPhone = app.applyFieldsToCard(phones, { phones: [{ kind: "mobile", value: "+1 555 0100" }, { kind: "work", value: "+1 555 0199" }] });
	assert.equal(oneChangedPhone.phones.phone1.pref, 1);
	assert.equal(oneChangedPhone.phones.phone1.label, "Mobile A");
	assert.equal(oneChangedPhone.phones.phone2.number, "+1 555 0199");
	assert.equal(oneChangedPhone.phones.phone2.pref, 2);
	assert.equal(oneChangedPhone.phones.phone2.label, "Work B");
	const swapped = app.applyFieldsToCard(phones, { phones: [{ kind: "work", value: "+1 555 0100" }, { kind: "mobile", value: "+1 555 0100" }] });
	assert.equal(app.phoneEntries(swapped).length, 2);
	assert.equal(swapped.phones.phone1.pref, 1);
	assert.equal(swapped.phones.phone1.label, "Mobile A");
	assert.equal(swapped.phones.phone2.pref, 2);
	assert.equal(swapped.phones.phone2.label, "Work B");
	const oneChangedAddress = app.applyFieldsToCard(phones, { addresses: [{ kind: "home", value: "Same Street 1" }, { kind: "work", value: "Other Street 9" }] });
	assert.equal(oneChangedAddress.addresses.address1.pref, 1);
	assert.equal(oneChangedAddress.addresses.address2.pref, 2);
	assert.equal(oneChangedAddress.addresses.address2.label, "Work B");
	const renamed = app.applyFieldsToCard(phones, {
		name: { full: "Dr. Anna Silva Costa Jr.", given: "Anna", family: "Silva", additional: "", prefix: "Dr.", suffix: "" },
	});
	const kinds = renamed.name.components.map((part) => `${part.kind}:${part.value}`);
	assert.ok(kinds.includes("surname2:Costa"), "surname2 is kept");
	assert.ok(kinds.includes("generation:Jr."), "generation is kept");
	assert.ok(kinds.includes("given:Anna"));
	assert.equal(renamed.name.full, "Dr. Anna Silva Costa Jr.");
	const encoded = app.encodeCardUpdate(app.decodeCard([
		"BEGIN:VCARD", "VERSION:4.0", "UID:edge", "FN:Ana Silva Costa Jr.", "N:Silva;Ana;;Dr.;;Costa;Jr.", "END:VCARD", "",
	].join("\r\n")), renamed);
	const decoded = app.decodeCard(encoded).card;
	assert.ok(decoded.name.components.some((part) => part.kind === "surname2" && part.value === "Costa"));
	assert.ok(decoded.name.components.some((part) => part.kind === "generation" && part.value === "Jr."));
});

test("the More fields view hides technical lines, filters X- props and links related cards", () => {
	const card = {
		"@type": "Card", version: "1.0", id: "x", uid: "uid-secret", prodId: "-//Test//EN", created: "2024-01-01T00:00:00Z", updated: "2024-02-02T00:00:00Z",
		vCardParams: { TYPE: ["work"] },
		media: { photo1: { kind: "photo", uri: "data:image/png;base64,AAAA", mediaType: "image/png" }, logo1: { kind: "logo", uri: "data:image/png;base64,BBBB", mediaType: "image/png" } },
		vCardProps: [["UID", {}, "text", "uid-2"], ["X-UNKNOWN", {}, "text", "hidden"], ["ADR-LABEL", {}, "text", "show me"]],
		relatedTo: {
			"urn:uuid:friend": { relation: { colleague: true } },
			"urn:uuid:gone": { relation: { friend: true } },
			"urn:uuid:empty": { relation: {} },
		},
	};
	const extras = app.extraFields(card, (key) => key);
	const serialized = JSON.stringify(extras);
	assert.ok(!serialized.includes("uid-secret"));
	assert.ok(!serialized.includes("PRODID"));
	assert.ok(!serialized.includes("-//Test//EN"));
	assert.ok(!serialized.includes("uid-2"));
	assert.ok(!serialized.includes("X-UNKNOWN"));
	assert.ok(!serialized.includes("photo1"));
	assert.ok(serialized.includes("logo1"), "non-photo media stays visible");
	assert.ok(serialized.includes("show me"), "meaningful vCard props stay visible");
	assert.ok(!extras.some((field) => field.key === "relatedTo"));
	const relations = app.relationRows(card, { "urn:uuid:friend": { id: "card_friend", name: "Friend Card" } });
	assert.deepEqual(relations.map((row) => [row.id, row.name]), [["card_friend", "Friend Card"], [null, "friend"]]);
});
