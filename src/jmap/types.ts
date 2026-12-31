import type { JmapAreaContext, JmapMethodError, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";

/** The standard capability URI of RFC 9610. */
export const CONTACTS_CAPABILITY = "urn:ietf:params:jmap:contacts";
export const CONTACTS_LIMITS = {
	maxQueryLimit: 500,
	maxCards: 5000,
	maxCardBytes: 20 * 1024 * 1024,
	maxCardBody: 1_048_576,
	maxUid: 191,
	maxEmails: 20,
	maxAddressBookName: 255,
	maxObjectsInGet: 200,
	maxObjectsInSet: 100,
	maxChanges: 500,
	maxChangesMax: 5000,
} as const;

/** A JSContact Card plus the JMAP additions of RFC 9610. Values are validated in validate-card.ts. */
export type JsonObject = Record<string, unknown>;
export type JsContactCard = Record<string, unknown>;
export type JmapSetError = { type: string; properties?: string[]; description?: string };
export type JmapHandler = (ctx: JmapAreaContext, args: Record<string, unknown>) => Promise<JmapMethodResult>;

/** A decoded content line, kept so untouched lines can be written back byte for byte. */
export type VCardParam = { name: string; rawName: string; values: string[]; rawValue: string };
export type VCardLine = {
	/** Physical lines with their line terminators. */
	raw: string;
	/** The unfolded logical line without its terminator. */
	text: string;
	eol: string;
	/** Property group (`item1`) or empty. */
	group: string;
	/** Upper-case property name. */
	name: string;
	params: VCardParam[];
	/** Raw value part (still escaped). */
	value: string;
};

export type CardEntry = { raw: string; text: string; eol: string; line: VCardLine | null };
export type EntrySource = { line: number; group: string; labelIndex: number | null };
export type DecodedCard = {
	version: "3.0" | "4.0";
	entries: CardEntry[];
	card: JsContactCard;
	/** Indices owned by each top-level JSContact property (including JSPROP lines). */
	sources: Map<string, Set<number>>;
	/** For map entries: the line each key came from and its group/label line. */
	entrySources: Map<string, Map<string, EntrySource>>;
	/** vCardProps entries and the line they came from. */
	rawProps: { prop: unknown; index: number }[];
	/** JSPROP lines: top-level property, parsed value and line index. */
	jsprops: { top: string; ptr: string; value: unknown; index: number }[];
	/** JSPROP lines that no longer match their native lines; ignored on read and removed by the next write. */
	staleJsprops?: { index: number }[];
	/** Indices of BEGIN, END and VERSION lines that are never touched. */
	fixed: Set<number>;
};

export type EncodeResult = { body: string; size: number };
export type CardRow = {
	id: string;
	uid: string;
	name: string;
	body: string;
	version: "3.0" | "4.0";
	fn: string;
	emails: string;
	size: number;
	createdAt: Date;
	updatedAt: Date;
};
export type SetResult = { created?: Record<string, JsonObject>; updated?: Record<string, JsonObject | null>; destroyed?: string[]; notCreated?: Record<string, JmapSetError>; notUpdated?: Record<string, JmapSetError>; notDestroyed?: Record<string, JmapSetError> };
export type JmapErrorLike = JmapMethodError;
