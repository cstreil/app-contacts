import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { davCards } from "@mailflare/plugin-sdk/host/db/schema";
import { addressBookCollectionId as collectionFor, etagSeqs } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { areaChangesSince } from "@mailflare/plugin-sdk/host/lib/jmap/changes";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { decodeCard } from "./card-decode";
import { cardForOutput } from "./media-blob";
import { contactsStateToken } from "./state";
import { seedOnRead, addressBookId } from "./address-book";
import { CONTACTS_LIMITS } from "./types";
import type { CardMeta } from "../dav/card-store";
import { countCards, listCards, loadCardBodies, planCardChunks } from "../dav/card-store";

export const CONTACT_CARD_PROPERTIES = new Set([
	"@type", "version", "id", "addressBookIds", "uid", "created", "updated", "kind", "language", "members", "prodId", "relatedTo",
	"name", "nicknames", "organizations", "speakToAs", "titles", "emails", "onlineServices", "phones", "preferredLanguages",
	"calendars", "schedulingAddresses", "addresses", "cryptoKeys", "directories", "links", "media", "localizations",
	"anniversaries", "keywords", "notes", "personalInfo", "vCardProps", "vCardParams", "vCardName",
]);

type FullRow = typeof davCards.$inferSelect;

const utcSeconds = (value: unknown): string => {
	const date = value instanceof Date ? value : new Date(typeof value === "number" && value < 1e12 ? value * 1000 : String(value));
	return new Date(Math.floor(date.getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z");
};

export function contactCardFromRow(ctx: JmapAreaContext, row: FullRow, seq: number): Record<string, unknown> {
	const decoded = decodeCard(row.body);
	const base = cardForOutput(decoded.card, row.id, seq);
	const { "@type": _type, version: _version, id: _id, addressBookIds: _books, ...rest } = base;
	return {
		id: row.id,
		"@type": "Card",
		version: "1.0",
		uid: row.uid,
		addressBookIds: { [addressBookId(ctx.userId)]: true },
		created: utcSeconds(row.createdAt),
		updated: utcSeconds(row.updatedAt),
		...rest,
	};
}

function pickProperties(card: Record<string, unknown>, properties: unknown): Record<string, unknown> | string {
	if (properties === undefined || properties === null) return card;
	if (!Array.isArray(properties) || properties.some((item) => typeof item !== "string")) return "properties must be an array of property names or null";
	const names = [...new Set(properties as string[])];
	for (const name of names) if (!CONTACT_CARD_PROPERTIES.has(name)) return `Unknown ContactCard property ${name}`;
	const out: Record<string, unknown> = { id: card.id };
	for (const name of names) if (Object.hasOwn(card, name)) out[name] = card[name];
	return out;
}

async function loadByIds(ctx: JmapAreaContext, ids: string[]): Promise<Map<string, FullRow>> {
	const found = new Map<string, FullRow>();
	const db = getDb(ctx.env);
	const cid = collectionFor(ctx.userId);
	for (let i = 0; i < ids.length; i += 80) {
		const chunk = ids.slice(i, i + 80);
		const rows = await db
			.select()
			.from(davCards)
			.where(and(eq(davCards.userId, ctx.userId), eq(davCards.collectionId, cid), inArray(davCards.id, chunk)));
		for (const row of rows) found.set(row.id, row);
	}
	return found;
}

export async function contactCardGet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	await seedOnRead(ctx);
	const rawIds = args.ids;
	if (rawIds !== undefined && rawIds !== null && (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== "string"))) {
		return { type: "invalidArguments", description: "ids must be an array of ids or null" };
	}
	const properties = args.properties;
	if (properties !== undefined && properties !== null && (!Array.isArray(properties) || properties.some((item) => typeof item !== "string"))) {
		return { type: "invalidArguments", description: "properties must be an array of property names or null" };
	}
	if (Array.isArray(properties)) {
		for (const name of properties as string[]) {
			if (!CONTACT_CARD_PROPERTIES.has(name)) return { type: "invalidArguments", description: `Unknown ContactCard property ${name}` };
		}
	}
	const requested = rawIds === undefined || rawIds === null ? null : [...new Set(rawIds as string[])];
	if (requested && requested.length > CONTACTS_LIMITS.maxObjectsInGet) return { type: "requestTooLarge" };
	const state = await contactsStateToken(ctx);
	let rows: FullRow[] = [];
	let notFound: string[] = [];
	if (requested === null) {
		let total: number;
		try {
			total = await countCards(ctx.env, ctx.userId);
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
			total = 0;
		}
		if (total > CONTACTS_LIMITS.maxObjectsInGet) return { type: "requestTooLarge", description: "ContactCard/get needs an explicit list of ids" };
		if (total > 0) {
			let metas: CardMeta[];
			try {
				metas = (await listCards(ctx.env, ctx.userId, CONTACTS_LIMITS.maxObjectsInGet)).slice(0, CONTACTS_LIMITS.maxObjectsInGet);
			} catch (error) {
				if (!isMissingTableError(error)) throw error;
				metas = [];
			}
			const loaded: FullRow[] = [];
			const cid = collectionFor(ctx.userId);
			for (const plan of planCardChunks(metas)) {
				const cards = await loadCardBodies(ctx.env, ctx.userId, plan);
				if (!cards.length) continue;
				const bodies = new Map(cards.map((card) => [card.id, card.body]));
				const chunkIds = cards.map((card) => card.id);
				const fullRows = await getDb(ctx.env)
					.select()
					.from(davCards)
					.where(and(eq(davCards.userId, ctx.userId), eq(davCards.collectionId, cid), inArray(davCards.id, chunkIds)));
				for (const row of fullRows) {
					const body = bodies.get(row.id);
					if (body !== undefined) loaded.push({ ...row, body });
				}
			}
			rows = loaded.sort((a, b) => a.name.localeCompare(b.name));
		}
	} else if (requested.length > 0) {
		let found: Map<string, FullRow>;
		try {
			found = await loadByIds(ctx, requested);
		} catch (error) {
			if (!isMissingTableError(error)) throw error;
			found = new Map();
		}
		rows = [];
		notFound = [];
		for (const id of requested) {
			const row = found.get(id);
			if (row) rows.push(row);
			else notFound.push(id);
		}
	}
	const seqs = rows.length ? await etagSeqs(ctx.env, collectionFor(ctx.userId), rows.map((row) => row.id)) : new Map<string, number>();
	const list: Record<string, unknown>[] = [];
	for (const row of rows) {
		const card = contactCardFromRow(ctx, row, seqs.get(row.id) ?? 0);
		const picked = pickProperties(card, properties);
		if (typeof picked === "string") return { type: "invalidArguments", description: picked };
		list.push(picked);
	}
	return { accountId: ctx.accountId, state, list, notFound };
}

function parseMaxChanges(value: unknown): number | "invalid" {
	if (value === undefined || value === null) return CONTACTS_LIMITS.maxChanges;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return "invalid";
	return Math.min(value, CONTACTS_LIMITS.maxChangesMax);
}

export async function contactCardChanges(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	await seedOnRead(ctx);
	if (typeof args.sinceState !== "string") return { type: "invalidArguments", description: "sinceState must be a string" };
	const maxChanges = parseMaxChanges(args.maxChanges);
	if (maxChanges === "invalid") return { type: "invalidArguments", description: "maxChanges must be a positive integer" };
	const result = await areaChangesSince(ctx.env, "contacts", ctx.userId, args.sinceState, maxChanges, { kind: "object" });
	if (result === "cannotCalculateChanges") return { type: "cannotCalculateChanges" };
	return {
		accountId: ctx.accountId,
		oldState: args.sinceState,
		newState: result.newState,
		hasMoreChanges: result.hasMoreChanges,
		created: result.created,
		updated: result.updated,
		destroyed: result.destroyed,
	};
}
