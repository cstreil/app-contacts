import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "../../../tests/helpers/real-db.mjs";

const { app } = await loadApp("contacts-book-logic", `
	export { fieldsFromCard, applyFieldsToCard, synthesizeCardFromContact, parseBirthday, formatBirthdayValue, phoneEntries, addressEntries, emailEntries, scrubCardForClient } from "./extensions/plugin-app-contacts/src/routes/book/card-fields.ts";
	export { buildOwnerPeople, filterAndPagePeople, comparePeople } from "./extensions/plugin-app-contacts/src/routes/book/list-logic.ts";
	export { formFromCard, buildFields, validateContactForm, normalizeWebsite } from "./extensions/plugin-app-contacts/src/components/book/contact-form-utils.ts";
	export { decodeCard } from "./extensions/plugin-app-contacts/src/jmap/card-decode.ts";
	export { encodeCardUpdate, encodeNewCard } from "./extensions/plugin-app-contacts/src/jmap/card-encode.ts";
	export { validateCard } from "./extensions/plugin-app-contacts/src/jmap/validate-card.ts";
`);

let contactSeq = 0;
const card = (email, extra = {}) => ({ id: `admin:${email}`, email, displayName: null, blocked: false, avatarKey: null, davCardId: null, lastSeenAt: null, source: "inbound", ...extra });

test("one card is one person with all addresses; collected contacts stay out of mine and sort under all", () => {
	const people = app.buildOwnerPeople([
		{ id: "card_a", fn: "Zoe Card", emails: ["zoe@x.test", "zoe.work@x.test"], updatedAt: new Date(1) },
		{ id: "card_b", fn: "", emails: [], updatedAt: new Date(1) },
	], [
		card("zoe@x.test", { davCardId: "card_a", displayName: "Zoe Card", blocked: true }),
		card("bob@x.test", { displayName: "Bob", avatarKey: "k" }),
		card("anna@x.test"),
	]);
	assert.equal(people.length, 4);
	const zoe = people.find((person) => person.id === "card_a");
	assert.deepEqual(zoe.emails, ["zoe@x.test", "zoe.work@x.test"]);
	assert.equal(zoe.blocked, true);
	assert.equal(zoe.hasCard, true);
	assert.equal(people.find((person) => person.id === "card_b").name, "card_b");
	const bob = people.find((person) => person.primaryEmail === "bob@x.test");
	assert.equal(bob.hasCard, false);
	assert.equal(bob.hasAvatar, true);
	assert.match(bob.id, /^contact_/);
	assert.ok(!bob.id.includes("bob"));

	const mine = app.filterAndPagePeople(people, "", "mine", 0, 20);
	assert.deepEqual(mine.rows.map((person) => person.id), ["card_b", "card_a"]);
	assert.equal(mine.counts.mine, 2);
	assert.equal(mine.counts.all, 4);
	const all = app.filterAndPagePeople(people, "", "all", 0, 20);
	assert.deepEqual(all.rows.map((person) => person.name), ["anna@x.test", "Bob", "card_b", "Zoe Card"]);
	const search = app.filterAndPagePeople(people, "zoe.work", "all", 0, 20);
	assert.deepEqual(search.rows.map((person) => person.id), ["card_a"]);
	const page = app.filterAndPagePeople(people, "", "all", 2, 1);
	assert.equal(page.total, 4);
	assert.equal(page.rows.length, 1);
	assert.equal(page.rows[0].name, "card_b");
});

test("form fields round-trip through a JSContact card without touching unknown properties", () => {
	const original = {
		"@type": "Card",
		version: "1.0",
		uid: "uid-1",
		name: { full: "Dr Ada Lovelace", components: [{ kind: "title", value: "Dr" }, { kind: "given", value: "Ada" }, { kind: "surname", value: "Lovelace" }] },
		emails: { email1: { address: "ada@x.test", contexts: { work: true } } },
		phones: { phone1: { number: "+44 1", features: { mobile: true }, pref: 1 }, phone2: { number: "+44 2", contexts: { work: true }, label: "Office" } },
		addresses: { address1: { full: "1 Analytical Engine Way", contexts: { private: true } } },
		organizations: { organization1: { name: "Engines" }, organization2: { name: "Second" } },
		titles: { title1: { name: "Mathematician" } },
		anniversaries: { anniversary1: { kind: "birth", date: { year: 1815, month: 12, day: 10 } }, anniversary2: { kind: "wedding", date: { year: 1840, month: 7, day: 1 } } },
		links: { link1: { uri: "https://ada.example", vCardName: "url" }, link2: { uri: "mailto:ada@x.test", kind: "contact", vCardName: "contact-uri" } },
		notes: { note1: { note: "First note" } },
		nicknames: { nickname1: { name: "Enchantress" } },
		vCardProps: [["x-custom", {}, "text", "keep me"]],
		customField: { arbitrary: true },
	};
	const form = app.formFromCard(original);
	assert.equal(form.name.full, "Dr Ada Lovelace");
	assert.equal(form.name.given, "Ada");
	assert.equal(form.name.family, "Lovelace");
	assert.deepEqual(form.emails, ["ada@x.test"]);
	assert.deepEqual(form.phones, [{ kind: "mobile", value: "+44 1" }, { kind: "work", value: "+44 2" }]);
	assert.equal(form.addresses[0].value, "1 Analytical Engine Way");
	assert.equal(form.birthday, "1815-12-10");
	assert.equal(form.websites[0], "https://ada.example");
	assert.equal(form.note, "First note");

	form.name.full = "Ada Byron";
	form.name.family = "Byron";
	form.emails = ["ada@x.test", "ada.work@x.test"];
	form.phones = [{ kind: "home", value: "+44 3" }];
	form.addresses = [{ kind: "work", value: "New Address 2" }];
	form.organization = "New Engines";
	form.title = "Countess";
	form.birthday = "--12-10";
	form.websites = ["https://ada.example", "ada.example/new"];
	form.note = "Changed note";
	assert.equal(app.validateContactForm(form), null);
	const fields = app.buildFields(form);
	assert.equal(app.normalizeWebsite("ada.example/new"), "https://ada.example/new");
	const next = app.applyFieldsToCard(original, fields);
	assert.equal(next.name.full, "Ada Byron");
	assert.ok(next.name.components.some((part) => part.kind === "surname" && part.value === "Byron"));
	assert.deepEqual(app.emailEntries(next).map((entry) => entry.address), ["ada@x.test", "ada.work@x.test"]);
	assert.equal(next.emails.email1.contexts.work, true, "existing email entry keeps its properties");
	assert.deepEqual(app.phoneEntries(next).map((entry) => [entry.number, entry.kind]), [["+44 3", "home"]]);
	assert.equal(app.addressEntries(next)[0].value, "New Address 2");
	assert.equal(next.addresses.address1.contexts.work, true);
	assert.equal(next.organizations.organization1.name, "New Engines");
	assert.equal(next.organizations.organization2.name, "Second", "second organization stays");
	assert.equal(next.titles.title1.name, "Countess");
	assert.equal(app.formatBirthdayValue(next.anniversaries.anniversary1.date), "--12-10");
	assert.equal(next.anniversaries.anniversary2.kind, "wedding", "other anniversary stays");
	assert.deepEqual(app.emailEntries(next).length, 2);
	assert.equal(next.links.link2.kind, "contact", "contact links stay");
	assert.equal(next.links.link1.uri, "https://ada.example");
	assert.ok(next.links.link3, "new website added");
	assert.equal(next.notes.note1.note, "Changed note");
	assert.equal(next.nicknames.nickname1.name, "Enchantress");
	assert.deepEqual(next.vCardProps, original.vCardProps);
	assert.deepEqual(next.customField, original.customField);
	assert.equal(app.validateCard(next).length, 0);

	const oldDecoded = app.decodeCard(`BEGIN:VCARD\r\nVERSION:3.0\r\nUID:uid-1\r\nFN:Dr Ada Lovelace\r\nN:Lovelace;Ada;;;\r\nEMAIL:ada@x.test\r\nNOTE:First note\r\nX-UNKNOWN:keep me\r\nEND:VCARD\r\n`);
	const nextFromOld = app.applyFieldsToCard(oldDecoded.card, fields);
	const encoded = app.encodeCardUpdate(oldDecoded, nextFromOld);
	assert.ok(encoded.includes("X-UNKNOWN:keep me"));
	assert.ok(encoded.includes("FN:Ada Byron"));
	const decodedAgain = app.decodeCard(encoded);
	assert.equal(app.fieldsFromCard(decodedAgain.card).note, "Changed note");
	assert.equal(app.fieldsFromCard(decodedAgain.card).birthday, "--12-10");
});

test("a collected contact synthesizes a card keeping imported details and a photo is scrubbed out of the client card", () => {
	const synthesized = app.synthesizeCardFromContact({ email: "bob@x.test", displayName: "Bob" }, {
		emails: ["bob2@x.test"], phones: [{ type: "cell", value: "+1 555" }], addresses: [{ type: "home", formatted: "Street 1" }],
		organization: "Org", title: "Dev", birthday: "--05-12", note: "Hi",
	});
	assert.deepEqual(app.emailEntries(synthesized).map((entry) => entry.address), ["bob@x.test", "bob2@x.test"]);
	assert.equal(app.phoneEntries(synthesized)[0].kind, "mobile");
	assert.equal(app.addressEntries(synthesized)[0].value, "Street 1");
	assert.equal(synthesized.organizations.organization1.name, "Org");
	assert.equal(app.formatBirthdayValue(synthesized.anniversaries.anniversary1.date), "--05-12");
	assert.equal(synthesized.notes.note1.note, "Hi");
	assert.equal(app.parseBirthday("1980-02-30"), null);
	assert.equal(app.parseBirthday("1980-02-29")?.day, 29);
	assert.equal(app.parseBirthday("--02-29")?.month, 2);
	assert.equal(app.validateContactForm({ ...app.formFromCard({}), name: { full: "", given: "", family: "", additional: "", prefix: "", suffix: "" }, emails: [""], phones: [], addresses: [], organization: "", title: "", birthday: "", websites: [], note: "", nickname: "" }), "contacts.error.nameOrEmail");
	const scrubbed = app.scrubCardForClient({
		"@type": "Card",
		uid: "u",
		media: { media1: { kind: "photo", uri: "data:image/png;base64,AAAA", mediaType: "image/png" }, media2: { kind: "logo", uri: "data:image/png;base64,BBBB" } },
	});
	assert.equal(scrubbed.photoUri, "data:image/png;base64,AAAA");
	assert.equal(scrubbed.card.media.media1.uri, undefined);
	assert.equal(scrubbed.card.media.media2.uri, undefined);
	assert.equal(app.validateCard(app.applyFieldsToCard({ uid: "u" }, { name: { full: "Solo" } })).length, 0);
});
