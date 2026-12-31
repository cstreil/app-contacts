import type { ContactFields } from "../../routes/book/card-fields";

export type PersonItem = {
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

export type PersonListResponse = {
	people?: PersonItem[];
	total?: number;
	offset?: number;
	limit?: number;
	scope?: "mine" | "all";
	counts?: { mine: number; all: number };
	delegate?: boolean;
	canManage?: boolean;
	error?: string;
};

export type LastMail = {
	id: string;
	subject: string | null;
	fromAddr: string;
	createdAt: string | null;
	direction: string;
};

export type ContactDetail = {
	id: string;
	kind: "card" | "contact";
	hasCard: boolean;
	delegate: boolean;
	canManage: boolean;
	name: string;
	emails: string[];
	primaryEmail: string;
	blocked: boolean;
	hasAvatar: boolean;
	photoUri: string | null;
	version: string | null;
	updatedAt: string | null;
	contactId: string | null;
	contact?: { id: string; email: string; displayName: string | null; source: string | null; blocked: boolean; hasAvatar: boolean; lastSeenAt: string | null } | null;
	card: Record<string, unknown> | null;
	related?: Record<string, { id: string; name: string }>;
	lastMails?: LastMail[];
};

export type SaveResponse = {
	ok?: boolean;
	id?: string;
	detail?: ContactDetail;
	error?: string;
	conflict?: boolean;
	current?: ContactDetail;
	properties?: string[];
	duplicate?: boolean;
	existing?: { id: string; name: string };
};

export type ContactFormState = {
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

export type ContactFormFields = ContactFields;
