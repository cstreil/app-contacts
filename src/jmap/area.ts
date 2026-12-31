import type { JmapAreaAdapter } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { addressBookChanges, addressBookGet, addressBookSet, seedOnRead } from "./address-book";
import { contactCardChanges, contactCardGet } from "./card-read";
import { contactCardCopy, contactCardSet } from "./card-write";
import { contactCardQuery, contactCardQueryChanges } from "./query";
import { contactsStates } from "./state";
import { readContactBlob } from "./media-blob";
import { CONTACTS_CAPABILITY } from "./types";

/** The contacts area: AddressBook and ContactCard methods backed by dav_cards / dav_collections. */
const adapter: JmapAreaAdapter = {
	area: "contacts",
	capability: CONTACTS_CAPABILITY,
	eventTypes: ["AddressBook", "ContactCard"],
	accountCapability: async () => ({ maxAddressBooksPerCard: 1, mayCreateAddressBook: false }),
	methods: {
		"AddressBook/get": addressBookGet,
		"AddressBook/changes": addressBookChanges,
		"AddressBook/set": addressBookSet,
		"ContactCard/get": contactCardGet,
		"ContactCard/changes": contactCardChanges,
		"ContactCard/query": contactCardQuery,
		"ContactCard/queryChanges": contactCardQueryChanges,
		"ContactCard/set": contactCardSet,
		"ContactCard/copy": contactCardCopy,
	},
	collectionId: (ctx) => `card:${ctx.userId}`,
	states: contactsStates,
	beforeRead: seedOnRead,
	readBlob: (ctx, blobId) => readContactBlob(ctx, blobId),
};

export default adapter;
