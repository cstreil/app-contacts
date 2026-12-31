import type { ContactRow } from "./store";
import { contactPersonId } from "./ids";

export type PersonListItem = {
	id: string;
	kind: "card" | "contact";
	name: string;
	primaryEmail: string;
	emails: string[];
	hasCard: boolean;
	blocked: boolean;
	hasAvatar: boolean;
	source?: string | null;
	lastSeenAt?: string | null;
	updatedAt?: string | null;
};

export type CardMetaLite = { id: string; fn: string; emails: string[]; updatedAt: Date };

/** Section letter for a list name; accents sort under their base letter (Ä under A, not a second A block). */
export function letterOf(name: string): string {
	const first = name.trim().normalize("NFD").charAt(0).toUpperCase() || "#";
	return /\p{L}/u.test(first) ? first : "#";
}

export function comparePeople(a: PersonListItem, b: PersonListItem): number {
	const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
	if (byName !== 0) return byName;
	return a.primaryEmail.localeCompare(b.primaryEmail) || a.id.localeCompare(b.id);
}

/** One row per card (all its addresses together) plus one row per collected contact address. */
export function buildOwnerPeople(cards: CardMetaLite[], contactRows: ContactRow[]): PersonListItem[] {
	const cardIds = new Set(cards.map((card) => card.id));
	const cardByEmail = new Map<string, string>();
	for (const card of cards) for (const email of card.emails) if (email && !cardByEmail.has(email.toLowerCase())) cardByEmail.set(email.toLowerCase(), card.id);
	const linkedByCard = new Map<string, ContactRow[]>();
	const collected: ContactRow[] = [];
	for (const contact of contactRows) {
		const cardId = contact.davCardId && cardIds.has(contact.davCardId) ? contact.davCardId : cardByEmail.get(contact.email.trim().toLowerCase());
		if (cardId) {
			const list = linkedByCard.get(cardId) ?? [];
			list.push(contact);
			linkedByCard.set(cardId, list);
		} else collected.push(contact);
	}
	const people: PersonListItem[] = [];
	for (const card of cards) {
		const linked = linkedByCard.get(card.id) ?? [];
		const emails = [...new Set([...card.emails, ...linked.map((contact) => contact.email.toLowerCase())].filter(Boolean))];
		const name = card.fn.trim() || linked.find((contact) => contact.displayName?.trim())?.displayName?.trim() || emails[0] || card.id;
		people.push({
			id: card.id,
			kind: "card",
			name,
			primaryEmail: emails[0] ?? "",
			emails,
			hasCard: true,
			blocked: linked.some((contact) => contact.blocked),
			hasAvatar: linked.some((contact) => !!contact.avatarKey),
			updatedAt: card.updatedAt ? new Date(card.updatedAt).toISOString() : null,
		});
	}
	for (const contact of collected) {
		const email = contact.email.trim();
		people.push({
			id: contactPersonId(contact.id),
			kind: "contact",
			name: contact.displayName?.trim() || email,
			primaryEmail: email,
			emails: [email],
			hasCard: false,
			blocked: contact.blocked,
			hasAvatar: !!contact.avatarKey,
			source: contact.source,
			lastSeenAt: contact.lastSeenAt ? new Date(contact.lastSeenAt).toISOString() : null,
		});
	}
	return people;
}

export function filterAndPagePeople(people: PersonListItem[], q: string, scope: "mine" | "all", offset: number, limit: number): { rows: PersonListItem[]; total: number; counts: { mine: number; all: number } } {
	const needle = q.trim().toLowerCase();
	const matches = (person: PersonListItem) => !needle || person.name.toLowerCase().includes(needle) || person.emails.some((email) => email.toLowerCase().includes(needle));
	const matching = people.filter(matches);
	const mine = matching.filter((person) => person.hasCard).sort(comparePeople);
	const all = [...mine, ...matching.filter((person) => !person.hasCard)].sort(comparePeople);
	const rows = scope === "mine" ? mine : all;
	return { rows: rows.slice(offset, offset + limit), total: rows.length, counts: { mine: mine.length, all: all.length } };
}
