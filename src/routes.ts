import * as contacts from "./routes/contacts";
import * as block from "./routes/block/route";
import * as avatar from "./routes/avatar/route";
import * as importContacts from "./routes/import-contacts";
import * as book from "./routes/book";
import * as bookItem from "./routes/book-item";
import * as bookPromote from "./routes/book-promote";
import * as bookBlock from "./routes/book-block";

/** Route handlers by the path they answer under /api, picked up by the build's generated app registry. */
export default {
	contacts,
	"contacts/block": block,
	"contacts/avatar": avatar,
	"import/contacts": importContacts,
	"contacts/book": book,
	"contacts/book/[id]": bookItem,
	"contacts/book/[id]/promote": bookPromote,
	"contacts/book/[id]/block": bookBlock,
};
