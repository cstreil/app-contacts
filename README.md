# plugin-app-contacts

Contacts: a [Mailflare](https://github.com/coworkinc/mailflare) plugin.

List it in Mailflare's `mailflare.config.json`; the build downloads it:

```json
{ "plugins": { "app-contacts": "1.1.0" } }
```

To work on it, clone this repository into `extensions/plugin-app-contacts` of a Mailflare checkout (a folder with `.git` is never replaced). Tests run from Mailflare's folder with `npm test`.

The app provides the Contacts screens and recipient lookup, CardDAV (one address book per user in `dav_cards`), and — when the Email app is on — JMAP Contacts (`urn:ietf:params:jmap:contacts`, RFC 9610) with JSContact (RFC 9553) and vCard conversion (RFC 9555). Manual and imported contacts become cards; imported details (phones, addresses, organisation, title, birthday, note) and avatars/photos are kept in the card. A web avatar and a card PHOTO are one picture. Card bodies stay at most 1 MiB as in CardDAV.

Data lives in `contacts`, `contact_details`, `contact_card_state` (automatically carded/deleted state and avatar origin), and the shared DAV tables `dav_collections` and `dav_cards`; it has no own migration beyond the baseline. Contacts belong to the user, not to a shared mailbox: shared-mailbox delegates never see the owner's cards over JMAP or CardDAV. Cards Mailflare writes are plain vCard 3.0; a deleted card or removed address is never recreated automatically, and only person-uploaded pictures are copied into cards.
