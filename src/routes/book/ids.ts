/** Opaque ids for collected contacts: never put an email address into URLs, history or logs. */
export function contactPersonId(contactId: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let index = 0; index < contactId.length; index++) {
		const code = contactId.charCodeAt(index);
		h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
	}
	return `contact_${h1.toString(36)}${h2.toString(36)}`;
}
