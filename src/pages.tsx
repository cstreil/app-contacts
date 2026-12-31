"use client";

import { ContactsBookPage } from "./components/book/contacts-book-page";
import ContactsSettingsPage from "./components/admin/general-settings";
import ContactsLayout from "./pages/(contacts)/layout";

/** Screens by the name the thin page files in src/app ask for. */
export default { contacts: ContactsBookPage, layout: ContactsLayout, "admin/general": ContactsSettingsPage };
