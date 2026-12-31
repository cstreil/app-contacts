import { and, eq } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { davCards } from "@mailflare/plugin-sdk/host/db/schema";
import { UPLOAD_PREFIX } from "@mailflare/plugin-sdk/host/lib/email/jmap-shared";
import { decodeContactPhoto } from "@mailflare/plugin-sdk/host/lib/contacts/vcard";
import type { JmapAreaContext } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { decodeDataUri, encodeBase64, isObject } from "./codec-utils";
import { decodeCard } from "./card-decode";
import { addressBookCollectionId, etagSeqs } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import type { JsContactCard } from "./types";

/** Contact photo blobs: `cm~<cardId>~<seq>~<mediaKey>` (RFC 9610 section 3). */
const CONTACT_BLOB = /^cm~([A-Za-z0-9_-]+)~(\d+)~([A-Za-z0-9_-]+)$/;
const UPLOAD_BLOB = /^up~upl_([A-Za-z0-9_-]+)$/;
const UPLOAD_ID = /^upl_[A-Za-z0-9_-]+$/;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export const contactBlobId = (cardId: string, seq: number, mediaKey: string) => `cm~${cardId}~${seq}~${mediaKey}`;

export function parseContactBlobId(blobId: string): { cardId: string; seq: number; mediaKey: string } | null {
	const match = CONTACT_BLOB.exec(blobId);
	if (!match) return null;
	return { cardId: match[1], seq: Number(match[2]), mediaKey: match[3] };
}

/** Turns data: URI media into `blobId` output form (RFC 9610: blobId instead of uri, mediaType set). */
export function mediaForOutput(media: Record<string, unknown>, cardId: string, seq: number, key: string): Record<string, unknown> {
	const copy = { ...media };
	const uri = copy.uri;
	if (typeof uri === "string" && /^data:/i.test(uri)) {
		delete copy.uri;
		copy.blobId = contactBlobId(cardId, seq, key);
		if (typeof copy.mediaType !== "string") {
			const match = /^data:([^;,]+)/i.exec(uri);
			if (match) copy.mediaType = match[1].toLowerCase();
		}
	}
	return copy;
}

export function cardForOutput(card: JsContactCard, cardId: string, seq: number): JsContactCard {
	if (!isObject(card.media)) return card;
	const media: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(card.media)) {
		media[key] = isObject(entry) ? mediaForOutput(entry, cardId, seq, key) : entry;
	}
	return { ...card, media };
}

function mediaTypeAllowed(mime: string): boolean {
	return IMAGE_TYPES.has(mime.toLowerCase());
}

async function readUploadImage(ctx: JmapAreaContext, uploadId: string): Promise<{ ok: true; uri: string; mime: string } | { ok: false; description: string }> {
	if (!UPLOAD_ID.test(uploadId)) return { ok: false, description: "Unknown upload" };
	const object = await ctx.env.BUCKET.get(`${UPLOAD_PREFIX}/${ctx.userId}/${uploadId}`);
	if (!object) return { ok: false, description: "Unknown upload" };
	const declared = (object.httpMetadata?.contentType ?? "").split(";")[0].trim().toLowerCase();
	const normalized = declared === "image/jpg" ? "image/jpeg" : declared;
	if (!mediaTypeAllowed(normalized)) return { ok: false, description: "The file is not a supported image (JPEG, PNG, GIF or WebP)" };
	const content = await object.arrayBuffer();
	const bytes = new Uint8Array(content);
	if (bytes.byteLength === 0 || bytes.byteLength > 1_048_576) return { ok: false, description: bytes.byteLength > 1_048_576 ? "The image is too large for a card" : "The file is empty" };
	const base64 = encodeBase64(bytes);
	const decoded = decodeContactPhoto({ kind: "inline", base64 });
	if (!decoded || decoded.mime !== normalized) return { ok: false, description: "The image content does not match its type" };
	return { ok: true, uri: `data:${normalized};base64,${base64}`, mime: normalized };
}

/** Resolves a Media blobId (upload or a blob of this card) into an inline data: URI on the canonical card. */
export async function canonicalizeMedia(
	ctx: JmapAreaContext,
	card: JsContactCard,
	cardId: string,
	oldCard: JsContactCard | null,
): Promise<{ ok: true; card: JsContactCard } | { ok: false; description: string }> {
	if (!isObject(card.media)) return { ok: true, card };
	const media: Record<string, unknown> = {};
	for (const [key, raw] of Object.entries(card.media)) {
		if (!isObject(raw)) {
			media[key] = raw;
			continue;
		}
		const entry: Record<string, unknown> = { ...raw };
		const blobId = typeof entry.blobId === "string" ? entry.blobId : undefined;
		const uri = typeof entry.uri === "string" ? entry.uri : undefined;
		if (uri) {
			// An explicit uri wins; a client echoing both keeps the uri.
			delete entry.blobId;
			if (/^data:/i.test(uri)) {
				const data = decodeDataUri(uri, 1_048_576);
				if (!data || !mediaTypeAllowed(data.mime) || data.bytes.byteLength === 0) return { ok: false, description: "The image must be a JPEG, PNG, GIF or WebP under 1 MiB" };
				const decoded = decodeContactPhoto({ kind: "inline", base64: encodeBase64(data.bytes) });
				if (!decoded || decoded.mime !== data.mime) return { ok: false, description: "The image content does not match its type" };
				entry.mediaType = data.mime;
			} else if (!entry.mediaType) {
				const detected = /^data:([^;,]+)/i.exec(uri)?.[1];
				if (detected) entry.mediaType = detected.toLowerCase();
			}
			media[key] = entry;
			continue;
		}
		if (!blobId) return { ok: false, description: "A media entry needs a uri or a blobId" };
		const upload = UPLOAD_BLOB.exec(blobId);
		if (upload) {
			const result = await readUploadImage(ctx, `upl_${upload[1]}`);
			if (!result.ok) return result;
			entry.uri = result.uri;
			if (!entry.mediaType) entry.mediaType = result.mime;
			delete entry.blobId;
			media[key] = entry;
			continue;
		}
		const existing = parseContactBlobId(blobId);
		if (existing && existing.cardId === cardId && existing.mediaKey === key && oldCard && isObject(oldCard.media) && isObject(oldCard.media[key]) && typeof oldCard.media[key].uri === "string") {
			const oldUri = oldCard.media[key].uri as string;
			entry.uri = oldUri;
			if (!entry.mediaType) {
				entry.mediaType = isObject(oldCard.media[key]) && typeof oldCard.media[key].mediaType === "string" ? (oldCard.media[key].mediaType as string) : /^data:([^;,]+)/i.exec(oldUri)?.[1]?.toLowerCase();
			}
			delete entry.blobId;
			media[key] = entry;
			continue;
		}
		return { ok: false, description: "Unknown or foreign media blob" };
	}
	return { ok: true, card: { ...card, media } };
}

/** Serves a contact photo blob: owner, current seq and media key must all match. */
export async function readContactBlob(ctx: JmapAreaContext, blobId: string): Promise<{ body: ArrayBuffer; type: string; name: string | null; size: number } | null> {
	const parsed = parseContactBlobId(blobId);
	if (!parsed) return null;
	const db = getDb(ctx.env);
	const cid = addressBookCollectionId(ctx.userId);
	const [row] = await db
		.select({ id: davCards.id, body: davCards.body, uid: davCards.uid, name: davCards.name })
		.from(davCards)
		.where(and(eq(davCards.id, parsed.cardId), eq(davCards.userId, ctx.userId), eq(davCards.collectionId, cid)))
		.limit(1);
	if (!row) return null;
	const seq = await currentCardSeq(ctx, parsed.cardId);
	if (seq !== parsed.seq) return null;
	const decoded = decodeCard(row.body);
	const mediaMap = decoded.card.media;
	if (!isObject(mediaMap)) return null;
	const mediaEntry = mediaMap[parsed.mediaKey];
	if (!isObject(mediaEntry)) return null;
	const uri = mediaEntry.uri;
	if (typeof uri !== "string") return null;
	const data = decodeDataUri(uri, 1_048_576);
	if (!data || !mediaTypeAllowed(data.mime)) return null;
	const decodedPhoto = decodeContactPhoto({ kind: "inline", base64: encodeBase64(data.bytes) });
	if (!decodedPhoto) return null;
	const type = data.mime;
	const buffer = data.bytes.buffer.slice(data.bytes.byteOffset, data.bytes.byteOffset + data.bytes.byteLength) as ArrayBuffer;
	const ext = type.split("/")[1] ?? "bin";
	return { body: buffer, type, name: `${parsed.mediaKey}.${ext}`, size: buffer.byteLength };
}

async function currentCardSeq(ctx: JmapAreaContext, cardId: string): Promise<number> {
	const seqs = await etagSeqs(ctx.env, addressBookCollectionId(ctx.userId), [cardId]);
	return seqs.get(cardId) ?? 0;
}
