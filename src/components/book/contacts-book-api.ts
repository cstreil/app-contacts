import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { appendOptimizedAvatar } from "@mailflare/plugin-sdk/host/lib/avatar-upload-client";
import type { ContactDetail, PersonListResponse, SaveResponse } from "./contacts-book-types";
import type { ContactFields } from "../../routes/book/card-fields";

export async function fetchPeople(input: { mailboxId: string; scope: "mine" | "all"; query: string; offset: number; limit: number; signal?: AbortSignal }): Promise<PersonListResponse> {
	const params = new URLSearchParams({
		mailboxId: input.mailboxId,
		scope: input.scope,
		offset: String(input.offset),
		limit: String(input.limit),
	});
	if (input.query.trim()) params.set("q", input.query.trim());
	const response = await authFetch(`/api/contacts/book?${params.toString()}`, { signal: input.signal });
	const data = (await response.json().catch(() => ({}))) as PersonListResponse;
	if (!response.ok) throw new Error(data.error ?? "Unable to load contacts");
	return data;
}

export async function fetchPersonDetail(mailboxId: string, id: string, signal?: AbortSignal): Promise<ContactDetail> {
	const params = new URLSearchParams({ mailboxId });
	const response = await authFetch(`/api/contacts/book/${encodeURIComponent(id)}?${params.toString()}`, { signal });
	const data = (await response.json().catch(() => ({}))) as ContactDetail & { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Unable to load contact");
	return data;
}

export async function createPerson(mailboxId: string, fields: ContactFields): Promise<SaveResponse> {
	const response = await authFetch("/api/contacts/book", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mailboxId, fields }),
	});
	return (await response.json().catch(() => ({ ok: false, error: "Unable to save contact" }))) as SaveResponse;
}

export async function savePerson(input: { mailboxId: string; id: string; fields: ContactFields; expectedVersion?: string | null; force?: boolean }): Promise<{ status: number; data: SaveResponse }> {
	const params = new URLSearchParams({ mailboxId: input.mailboxId });
	const response = await authFetch(`/api/contacts/book/${encodeURIComponent(input.id)}?${params.toString()}`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mailboxId: input.mailboxId, fields: input.fields, expectedVersion: input.expectedVersion ?? null, force: input.force === true }),
	});
	return { status: response.status, data: (await response.json().catch(() => ({ ok: false, error: "Unable to save contact" }))) as SaveResponse };
}

export async function deletePerson(input: { mailboxId: string; id: string; alsoFromMail: boolean }): Promise<{ ok: boolean; error?: string }> {
	const params = new URLSearchParams({ mailboxId: input.mailboxId, ...(input.alsoFromMail ? { alsoFromMail: "1" } : {}) });
	const response = await authFetch(`/api/contacts/book/${encodeURIComponent(input.id)}?${params.toString()}`, { method: "DELETE" });
	const data = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
	return { ok: response.ok && !!data.ok, error: data.error };
}

export async function promotePerson(mailboxId: string, id: string): Promise<SaveResponse> {
	const response = await authFetch(`/api/contacts/book/${encodeURIComponent(id)}/promote`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mailboxId }),
	});
	return (await response.json().catch(() => ({ ok: false, error: "Unable to save contact" }))) as SaveResponse;
}

/** Blocks or unblocks every address of a person (a card can hold more than one). */
export async function setPersonBlocked(mailboxId: string, id: string, blocked: boolean): Promise<void> {
	const response = await authFetch(`/api/contacts/book/${encodeURIComponent(id)}/block`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mailboxId, blocked }),
	});
	if (!response.ok) {
		const data = (await response.json().catch(() => ({}))) as { error?: string };
		throw new Error(data.error ?? "Unable to block contact");
	}
}

/** Renames a single contact through the old Contacts API (delegates keep the rights they had there). */
export async function renameContactLegacy(mailboxId: string, address: string, displayName: string): Promise<void> {
	const response = await authFetch("/api/contacts", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mailboxId, address, displayName }),
	});
	if (!response.ok) {
		const data = (await response.json().catch(() => ({}))) as { error?: string };
		throw new Error(data.error ?? "Unable to save contact");
	}
}

export async function deleteContactLegacy(mailboxId: string, address: string): Promise<void> {
	const params = new URLSearchParams({ mailboxId, address });
	const response = await authFetch(`/api/contacts?${params.toString()}`, { method: "DELETE" });
	if (!response.ok) {
		const data = (await response.json().catch(() => ({}))) as { error?: string };
		throw new Error(data.error ?? "Unable to delete contact");
	}
}

export async function uploadPhoto(mailboxId: string, address: string, file: File): Promise<void> {
	const body = new FormData();
	body.append("mailboxId", mailboxId);
	body.append("address", address);
	await appendOptimizedAvatar(body, file);
	const response = await authFetch("/api/contacts/avatar", { method: "POST", body });
	if (!response.ok) {
		const data = (await response.json().catch(() => ({}))) as { error?: string };
		throw new Error(data.error ?? "Upload failed");
	}
}

export async function removePhoto(mailboxId: string, address: string): Promise<void> {
	const params = new URLSearchParams({ mailboxId, address });
	const response = await authFetch(`/api/contacts/avatar?${params.toString()}`, { method: "DELETE" });
	if (!response.ok) {
		const data = (await response.json().catch(() => ({}))) as { error?: string };
		throw new Error(data.error ?? "Unable to remove profile picture");
	}
}
