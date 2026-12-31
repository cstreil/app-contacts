import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-contacts-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { default as contactsArea } from "./extensions/plugin-app-contacts/src/jmap/area.ts";
			export { decodeCard } from "./extensions/plugin-app-contacts/src/jmap/card-decode.ts";
			export { encodeCardUpdate, encodeNewCard } from "./extensions/plugin-app-contacts/src/jmap/card-encode.ts";
			export { validateCard } from "./extensions/plugin-app-contacts/src/jmap/validate-card.ts";
			export { buildRichContactCard, buildPlainContactCard } from "./extensions/plugin-app-contacts/src/dav/contact-card-builder.ts";
			export { mergeDetailsIntoCard } from "./extensions/plugin-app-contacts/src/dav/contact-card-merge.ts";
			export { setAvatarUploaded, loadContactStates, unblockContacts } from "./extensions/plugin-app-contacts/src/dav/contact-state.ts";
			export { buildCard, renameCard, removeCardEmail } from "./extensions/plugin-app-contacts/src/dav/card-edit.ts";
			export { saveManualContact } from "./extensions/plugin-app-contacts/src/routes/utils.ts";
			export { applyPhotoToCard, cardBodyWithPhoto, mirrorAvatarToCard, mirrorAvatarDeletedToCard, photoDataUri, readAvatar, syncCardPhotoToContacts, loadLinkedContacts } from "./extensions/plugin-app-contacts/src/dav/contact-photo.ts";
			export { mirrorContactSaved, mirrorContactDeleted } from "./extensions/plugin-app-contacts/src/dav/contact-hooks.ts";
			export { seedStep, runContactSeeding, ensureSeeded, syncImportedContactsToCards, clearSeedingCache, SEED_CHUNK } from "./extensions/plugin-app-contacts/src/dav/contact-seed.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getDb } from "./src/db/index.ts";
			export { handleDavRequest } from "./src/lib/dav/handler.ts";
			export { generateAppPassword } from "./src/lib/api-keys.ts";
			export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
			export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
			export { loadJmapArea, clearJmapAreaCache } from "./src/lib/jmap/area.ts";
			export { isAppAvailable } from "./src/lib/apps/availability.ts";
			export { importContacts } from "./extensions/plugin-app-contacts/src/system/lib/contacts/import-store.ts";
			export { parseVcard } from "./src/lib/contacts/vcard.ts";
			export { parseCard } from "./extensions/plugin-app-contacts/src/dav/card-parse.ts";
			export { listBackupTables } from "./src/lib/backups/tables.ts";
			export { savePluginState, forgetPluginStates } from "./src/lib/plugins/state.ts";
		`,
		resolveDir: root,
		sourcefile: "jmap-contacts-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const app = await import(pathToFileURL(join(outDir, "entry.mjs")).href);
export const {
	contactsArea, decodeCard, encodeCardUpdate, encodeNewCard, validateCard, buildRichContactCard, buildPlainContactCard, mergeDetailsIntoCard, setAvatarUploaded, loadContactStates, unblockContacts, buildCard, renameCard, removeCardEmail, saveManualContact,
	applyPhotoToCard, cardBodyWithPhoto, mirrorAvatarToCard, mirrorAvatarDeletedToCard, photoDataUri, readAvatar, syncCardPhotoToContacts, loadLinkedContacts,
	mirrorContactSaved, mirrorContactDeleted, seedStep, runContactSeeding, ensureSeeded, syncImportedContactsToCards, clearSeedingCache, SEED_CHUNK,
	SqliteDatabase, applyMigrations, getDb, handleDavRequest, generateAppPassword, clearApiKeyVerificationCache, clearDavEnabledCache,
	loadJmapArea, clearJmapAreaCache, isAppAvailable, importContacts, parseVcard, parseCard, listBackupTables, savePluginState, forgetPluginStates,
} = app;

/** Minimal R2-like bucket for photo/avatar tests. */
export function memoryBucket() {
	const objects = new Map();
	return {
		objects,
		async put(key, value, options = {}) {
			let bytes;
			if (value instanceof ArrayBuffer) bytes = new Uint8Array(value.slice(0));
			else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
			else if (typeof value === "string") bytes = new TextEncoder().encode(value);
			else bytes = new Uint8Array(await new Response(value).arrayBuffer());
			objects.set(key, { bytes, type: options.httpMetadata?.contentType ?? "application/octet-stream", custom: options.customMetadata ?? {} });
		},
		async get(key) {
			const object = objects.get(key);
			if (!object) return null;
			return {
				key,
				size: object.bytes.byteLength,
				httpEtag: `"${object.bytes.byteLength}"`,
				httpMetadata: { contentType: object.type },
				customMetadata: object.custom,
				body: new Response(object.bytes.slice()).body,
				arrayBuffer: async () => object.bytes.slice().buffer,
			};
		},
		async delete(keys) {
			for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
		},
		async list() {
			return { objects: [...objects.entries()].map(([key, value]) => ({ key, size: value.bytes.byteLength })), truncated: false };
		},
	};
}

export const ROOT = root;
export const ORIGIN = "https://mail.example.test";
export const BOOK = "/dav/addressbooks/u1/default/";
export const basic = (password) => `Basic ${Buffer.from(`me@example.test:${password}`).toString("base64")}`;

/** Creates an isolated migrated database with one or two users, an address book optional. */
export async function makeFixture(t, options = {}) {
	clearApiKeyVerificationCache();
	clearDavEnabledCache();
	clearSeedingCache();
	const database = new SqliteDatabase(":memory:");
	t.after(() => {
		database.db.close();
		clearApiKeyVerificationCache();
		clearDavEnabledCache();
		clearSeedingCache();
	});
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	const insertUser = sql.prepare("INSERT INTO users (id, email, name, password_hash, role, calendar_enabled, time_zone, created_at) VALUES (?, ?, ?, 'x', 'user', ?, ?, 1)");
	insertUser.run("u1", "u1@one.test", "User One", 1, "Europe/Berlin");
	insertUser.run("u2", "u2@one.test", "User Two", 1, null);
	if (options.davEnabled !== false) sql.prepare("UPDATE app_settings SET dav_enabled = 1, dav_contacts_enabled = 1 WHERE id = 'default'").run();
	if (options.seededBook) {
		sql.prepare("INSERT INTO dav_collections (id, user_id, kind, dead_props, seeded_at, seed_started_at, created_at, updated_at) VALUES ('card:u1', 'u1', 'addressbook', '{}', 1, 1, 1, 1)").run();
	}
	const key = await generateAppPassword();
	sql.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\",\"jmap\"]', 1)").run(key.prefix, key.hash, key.sha256);
	const bucket = memoryBucket();
	const env = { DB: database, BUCKET: bucket };
	const session = { createdIds: {}, memo: {} };
	const ctxFor = (userId = "u1", memo = {}) => ({
		env,
		db: getDb(env),
		auth: { userId, email: `${userId}@one.test`, scopes: ["jmap", "dav"], user: { id: userId, email: `${userId}@one.test`, name: userId === "u1" ? "User One" : "User Two" } },
		accountId: userId,
		userId,
		origin: ORIGIN,
		using: [],
		createdIds: session.createdIds,
		memo,
	});
	const call = (method, args = {}, options = {}) => {
		const userId = options.userId ?? "u1";
		const ctx = ctxFor(userId, options.memo ?? {});
		if (options.createdIds) ctx.createdIds = options.createdIds;
		return contactsArea.methods[method](ctx, { accountId: userId, ...args });
	};
	const dav = (method, path, request = {}) => {
		const { key: useKey = key, body, headers = {} } = request;
		return handleDavRequest(new Request(`${ORIGIN}${path}`, { method, body, headers: { ...(useKey ? { Authorization: basic(useKey.fullKey) } : {}), ...headers } }), env);
	};
	const putCard = (name, body, headers = {}) => dav("PUT", `${BOOK}${name}`, { body, headers: { "Content-Type": "text/vcard; charset=utf-8", ...headers } });
	const getCard = (name) => dav("GET", `${BOOK}${name}`);
	const delCard = (name) => dav("DELETE", `${BOOK}${name}`);
	return { database, sql, key, bucket, env, ctxFor, call, dav, putCard, getCard, delCard, session, contactsArea, userId: "u1" };
}

export const vcard = (lines = [], { version = "3.0", uid = "card-1" } = {}) =>
	`BEGIN:VCARD\r\nVERSION:${version}\r\nUID:${uid}\r\n${lines.join("\r\n")}${lines.length ? "\r\n" : ""}END:VCARD\r\n`;

/** Wraps a SqliteDatabase so tests can count statements and the largest bound parameter list. */
export function counting(database) {
	const stats = { queries: 0, maxParams: 0, maxRows: 0, maxSql: 0, sqls: [], beforeBatch: null };
	const wrap = (statement, params = 0) => {
		const note = (result) => (
			Promise.resolve(result).then(
				(rows) => void (stats.maxRows = Math.max(stats.maxRows, Array.isArray(rows) ? rows.length : Array.isArray(rows?.results) ? rows.results.length : 0)),
				() => {},
			),
			result
		);
		const count = () => {
			stats.queries++;
			stats.maxParams = Math.max(stats.maxParams, params);
		};
		return {
			bind: (...values) => wrap(statement.bind(...values), values.length),
			run: () => (count(), statement.run()),
			all: () => (count(), note(statement.all())),
			raw: (options) => (count(), note(statement.raw(options))),
			first: (column) => (count(), statement.first(column)),
		};
	};
	const proxy = new Proxy(database, {
		get: (target, key) => {
			if (key === "prepare") {
				return (sql) => {
					const text = String(sql);
					stats.maxSql = Math.max(stats.maxSql, text.length);
					if (stats.sqls.length < 500) stats.sqls.push(text);
					return wrap(target.prepare(sql));
				};
			}
			if (key === "batch") {
				return async (statements) => {
					const hook = stats.beforeBatch;
					stats.beforeBatch = null;
					hook?.();
					return target.batch(statements);
				};
			}
			return typeof target[key] === "function" ? target[key].bind(target) : target[key];
		},
	});
	return { proxy, stats };
}
