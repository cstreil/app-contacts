import { diffFields, fieldsFromCard, parseBirthday, type ContactFields } from "../../routes/book/card-fields";
export { diffFields };
import type { ContactFormState } from "./contacts-book-types";

export const EMPTY_CONTACT_FORM: ContactFormState = {
	name: { full: "", given: "", family: "", additional: "", prefix: "", suffix: "" },
	emails: [""],
	phones: [],
	addresses: [],
	organization: "",
	title: "",
	birthday: "",
	websites: [],
	note: "",
	nickname: "",
};

type FullFields = {
	name: { full: string; given: string; family: string; additional: string; prefix: string; suffix: string };
	emails: string[];
	phones: { kind: string; value: string }[];
	addresses: { kind: string; value: string }[];
	organization: string;
	title: string;
	birthday: string;
	websites: string[];
	note: string;
	nickname: string;
};

export function formFromCard(card: Record<string, unknown> | null | undefined): ContactFormState {
	const fields = fieldsFromCard(card ?? {}) as FullFields;
	return {
		name: {
			full: fields.name.full,
			given: fields.name.given,
			family: fields.name.family,
			additional: fields.name.additional,
			prefix: fields.name.prefix,
			suffix: fields.name.suffix,
		},
		emails: fields.emails.length ? fields.emails : [""],
		phones: fields.phones,
		addresses: fields.addresses,
		organization: fields.organization,
		title: fields.title,
		birthday: fields.birthday,
		websites: fields.websites,
		note: fields.note,
		nickname: fields.nickname,
	};
}

export function isLikelyEmail(value: string): boolean {
	const trimmed = value.trim();
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

export function normalizeWebsite(value: string): string {
	const trimmed = value.trim();
	if (!trimmed) return "";
	if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
	return `https://${trimmed}`;
}

/** The ContactFields sent to the server: trimmed, empty rows dropped; websites keep what was typed and get a scheme on save. */
export function buildFields(form: ContactFormState): ContactFields {
	const emails = form.emails.map((value) => value.trim()).filter(Boolean);
	const phones = form.phones.map((item) => ({ kind: item.kind || "other", value: item.value.trim() })).filter((item) => item.value);
	const addresses = form.addresses.map((item) => ({ kind: item.kind || "other", value: item.value.trim() })).filter((item) => item.value);
	const websites = form.websites.map((value) => value.trim()).filter(Boolean);
	const nameParts = [form.name.prefix, form.name.given, form.name.additional, form.name.family, form.name.suffix].map((part) => part.trim());
	const derived = nameParts.filter(Boolean).join(" ");
	return {
		name: {
			full: form.name.full.trim() || derived,
			given: form.name.given.trim(),
			family: form.name.family.trim(),
			additional: form.name.additional.trim(),
			prefix: form.name.prefix.trim(),
			suffix: form.name.suffix.trim(),
		},
		emails,
		phones,
		addresses,
		organization: form.organization.trim(),
		title: form.title.trim(),
		birthday: form.birthday.trim(),
		websites,
		note: form.note,
		nickname: form.nickname.trim(),
	};
}

/** Client-side validation; returns a translation key or null. */
export function validateContactForm(form: ContactFormState): string | null {
	const fields = buildFields(form);
	const hasName = Boolean(fields.name?.full);
	const hasEmail = (fields.emails ?? []).length > 0;
	if (!hasName && !hasEmail) return "contacts.error.nameOrEmail";
	for (const email of fields.emails ?? []) if (!isLikelyEmail(email)) return "contacts.invalidEmail";
	if (fields.birthday && !parseBirthday(fields.birthday)) return "contacts.error.birthday";
	for (const website of fields.websites ?? []) {
		if (!/^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(normalizeWebsite(website))) return "contacts.error.website";
	}
	return null;
}

/** A short summary of the fields for the conflict view. */
export function summarizeFields(fields: ContactFields): { labelKey: string; value: string }[] {
	const rows: { labelKey: string; value: string }[] = [];
	const name = [fields.name?.prefix, fields.name?.given, fields.name?.additional, fields.name?.family, fields.name?.suffix].filter(Boolean).join(" ");
	if (fields.name?.full || name) rows.push({ labelKey: "contact.name", value: fields.name?.full || name });
	if (fields.emails?.length) rows.push({ labelKey: "contact.email", value: fields.emails.join(", ") });
	if (fields.phones?.length) rows.push({ labelKey: "contact.phones", value: fields.phones.map((phone) => `${phone.value} (${phone.kind})`).join(", ") });
	if (fields.addresses?.length) rows.push({ labelKey: "contact.addresses", value: fields.addresses.map((address) => address.value).join(", ") });
	if (fields.organization) rows.push({ labelKey: "contact.organization", value: fields.organization });
	if (fields.title) rows.push({ labelKey: "contacts.field.title", value: fields.title });
	if (fields.birthday) rows.push({ labelKey: "contact.birthday", value: fields.birthday });
	if (fields.websites?.length) rows.push({ labelKey: "contacts.field.websites", value: fields.websites.join(", ") });
	if (fields.note) rows.push({ labelKey: "contact.note", value: fields.note });
	if (fields.nickname) rows.push({ labelKey: "contacts.field.nickname", value: fields.nickname });
	return rows;
}
