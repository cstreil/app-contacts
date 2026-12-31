"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useCurrentUser } from "@mailflare/plugin-sdk/host/hooks/use-current-user";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { useIsMobile } from "@mailflare/plugin-sdk/host/components/sidebar-mobile-utils";
import { useVisibleApps } from "@mailflare/plugin-sdk/host/plugins/use-visible-apps";
import { alertDialog, confirmDestructive } from "@mailflare/plugin-sdk/host/design-system";
import { ContactsList } from "./contacts-list";
import { ContactDetailPane } from "./contact-detail";
import { ContactEditPane } from "./contact-edit";
import { ContactDeleteDialog } from "./contact-delete-dialog";
import type { ContactDetail, PersonItem } from "./contacts-book-types";
import { fetchPeople, fetchPersonDetail, promotePerson, setPersonBlocked } from "./contacts-book-api";

const PAGE_SIZE = 200;
const SEARCH_DEBOUNCE_MS = 250;
const SCOPE_STORAGE_KEY = "mailflare.contacts.scope";

function setUrlPerson(id: string | null) {
	if (typeof window === "undefined") return;
	const url = new URL(window.location.href);
	if (id) url.searchParams.set("person", id);
	else url.searchParams.delete("person");
	window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

export function ContactsBookPage() {
	const { t } = useLanguage();
	const currentUser = useCurrentUser();
	const { selectedMailbox } = useSelectedMailbox();
	const mobile = useIsMobile();
	const visibleApps = useVisibleApps();
	const mailAvailable = !!visibleApps?.some((app) => app.id === "app-email");
	const mailboxId = selectedMailbox?.id ?? "";
	const userId = currentUser?.id ?? "";
	const scopeKey = mailboxId && userId ? `${SCOPE_STORAGE_KEY}:${userId}:${mailboxId}` : "";

	const [scope, setScope] = useState<"mine" | "all">("mine");
	const [scopeReady, setScopeReady] = useState(false);
	const savedScopeRef = useRef(false);
	const [input, setInput] = useState("");
	const [query, setQuery] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const [people, setPeople] = useState<PersonItem[]>([]);
	const [total, setTotal] = useState(0);
	const [counts, setCounts] = useState({ mine: 0, all: 0 });
	const [delegate, setDelegate] = useState(false);
	const [canManage, setCanManage] = useState(false);
	const [loading, setLoading] = useState(true);
	const [loadingMore, setLoadingMore] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [refreshKey, setRefreshKey] = useState(0);
	const requestGeneration = useRef(0);

	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [activeId, setActiveId] = useState<string | null>(null);
	const [mode, setMode] = useState<"view" | "edit" | "create">("view");
	const [detail, setDetail] = useState<ContactDetail | null>(null);
	const [detailLoading, setDetailLoading] = useState(false);
	const [detailError, setDetailError] = useState<string | null>(null);
	const [detailRefreshKey, setDetailRefreshKey] = useState(0);
	const [deleting, setDeleting] = useState<ContactDetail | null>(null);
	const [busyAction, setBusyAction] = useState<string | null>(null);
	const [editDirty, setEditDirty] = useState(false);

	useEffect(() => {
		if (!scopeKey) return;
		let saved: string | null = null;
		try { saved = localStorage.getItem(scopeKey); } catch { /* storage can be blocked */ }
		const next = saved === "all" ? "all" : "mine";
		savedScopeRef.current = saved === "mine" || saved === "all";
		// eslint-disable-next-line react/set-state-in-effect -- the saved scope lives in localStorage and is only readable on the client
		setScope(next);
		// eslint-disable-next-line react/set-state-in-effect -- mark the client-only localStorage read as done
		setScopeReady(true);
	}, [scopeKey]);

	useEffect(() => {
		const timer = setTimeout(() => setQuery(input.trim()), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [input]);

	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		const person = params.get("person");
		if (person) {
			// eslint-disable-next-line react/set-state-in-effect -- the initial person comes from the URL, which is client-only
			setSelectedId(person);
			setActiveId(person);
		}
		function onPop() {
			const next = new URLSearchParams(window.location.search).get("person");
			setSelectedId(next);
			setActiveId(next);
			setMode("view");
		}
		window.addEventListener("popstate", onPop);
		return () => window.removeEventListener("popstate", onPop);
	}, []);

	const reloadList = useCallback(() => setRefreshKey((key) => key + 1), []);

	useEffect(() => {
		if (!scopeReady || !mailboxId) return;
		const generation = ++requestGeneration.current;
		const controller = new AbortController();
		// eslint-disable-next-line react/set-state-in-effect -- loading state starts a network request
		setLoading(true);
		setError(null);
		setLoadingMore(false);
		fetchPeople({ mailboxId, scope, query, offset: 0, limit: PAGE_SIZE, signal: controller.signal })
			.then((data) => {
				if (generation !== requestGeneration.current) return;
				const nextPeople = data.people ?? [];
				setPeople(nextPeople);
				setTotal(data.total ?? 0);
				setCounts(data.counts ?? { mine: 0, all: 0 });
				setDelegate(!!data.delegate);
				setCanManage(data.canManage ?? !data.delegate);
				setLoading(false);
				const isDelegate = !!data.delegate;
				if (query === "" && scope === "mine" && (data.counts?.mine ?? 0) === 0 && (data.counts?.all ?? 0) > 0 && (!savedScopeRef.current || isDelegate)) {
					savedScopeRef.current = true;
					if (scopeKey) { try { localStorage.setItem(scopeKey, "all"); } catch { /* not remembered */ } }
					setScope("all");
				}
			})
			.catch(() => {
				if (controller.signal.aborted || generation !== requestGeneration.current) return;
				setError(t("contacts.loadFailed"));
				setLoading(false);
			});
		return () => controller.abort();
	}, [mailboxId, scope, query, refreshKey, scopeReady, scopeKey, t]);

	const loadMore = useCallback(() => {
		if (loading || loadingMore || !mailboxId || people.length >= total) return;
		const generation = requestGeneration.current;
		const offset = people.length;
		setLoadingMore(true);
		fetchPeople({ mailboxId, scope, query, offset, limit: PAGE_SIZE })
			.then((data) => {
				if (generation !== requestGeneration.current) return;
				const added = data.people ?? [];
				setPeople((current) => {
					const seen = new Set(current.map((person) => person.id));
					return [...current, ...added.filter((person) => !seen.has(person.id))];
				});
				setTotal(data.total ?? total);
				setCounts(data.counts ?? { mine: 0, all: 0 });
			})
			.catch(() => undefined)
			.finally(() => {
				if (generation === requestGeneration.current) setLoadingMore(false);
			});
	}, [loading, loadingMore, mailboxId, people.length, total, scope, query]);

	const confirmDiscard = useCallback(async (): Promise<boolean> => {
		if ((mode !== "edit" && mode !== "create") || !editDirty) return true;
		const ok = await confirmDestructive({ message: t("contacts.discardChanges"), confirmLabel: t("contacts.discardConfirm") });
		if (ok) setEditDirty(false);
		return ok;
	}, [mode, editDirty, t]);

	const selectPerson = useCallback((id: string, skipDirtyCheck = false) => {
		if (!skipDirtyCheck && (mode === "edit" || mode === "create") && editDirty) {
			void confirmDiscard().then((ok) => {
				if (!ok) return;
				setMode("view");
				setSelectedId(id);
				setActiveId(id);
				setUrlPerson(id);
			});
			return;
		}
		setEditDirty(false);
		setMode("view");
		setSelectedId(id);
		setActiveId(id);
		setUrlPerson(id);
	}, [mode, editDirty, confirmDiscard]);

	const backToList = useCallback(() => {
		setMode("view");
		setSelectedId(null);
		setDetail(null);
		setDetailError(null);
		setUrlPerson(null);
	}, []);

	const openCreate = useCallback(() => {
		if (!canManage) return;
		if (mode !== "view" && editDirty) {
			void confirmDiscard().then((ok) => {
				if (ok) setMode("create");
			});
			return;
		}
		setEditDirty(false);
		setMode("create");
	}, [canManage, mode, editDirty, confirmDiscard]);

	const changeScope = useCallback((next: "mine" | "all") => {
		savedScopeRef.current = true;
		setScope(next);
		if (scopeKey) { try { localStorage.setItem(scopeKey, next); } catch { /* not remembered */ } }
		if (mobile) { setSelectedId(null); setDetail(null); setUrlPerson(null); }
	}, [mobile, scopeKey]);

	// Keep one row reachable by Tab even when the selected person is on a later page.
	useEffect(() => {
		if (!people.length) return;
		if (activeId && people.some((person) => person.id === activeId)) return;
		const next = selectedId && people.some((person) => person.id === selectedId) ? selectedId : people[0].id;
		// eslint-disable-next-line react/set-state-in-effect -- keep one row tabbable after the page changed
		setActiveId(next);
	}, [people, selectedId, activeId]);

	// Desktop starts with the first person open, like the mail reader.
	useEffect(() => {
		if (mobile || loading || selectedId || mode !== "view" || people.length === 0) return;
		const first = people[0];
		// eslint-disable-next-line react/set-state-in-effect -- desktop opens the first person like the mail reader
		setSelectedId(first.id);
		setActiveId(first.id);
		setUrlPerson(first.id);
	}, [mobile, loading, selectedId, mode, people]);

	useEffect(() => {
		if (mode !== "view") return;
		if (!selectedId) {
			// eslint-disable-next-line react/set-state-in-effect -- clear the reader when no person is selected
			setDetail(null); setDetailError(null); return;
		}
		const controller = new AbortController();
		let cancelled = false;
		setDetailLoading(true);
		setDetailError(null);
		fetchPersonDetail(mailboxId, selectedId, controller.signal)
			.then((data) => {
				if (cancelled) return;
				setDetail(data);
				if (data.id !== selectedId) {
					setSelectedId(data.id);
					setActiveId(data.id);
					setUrlPerson(data.id);
				}
				setDetailLoading(false);
			})
			.catch(() => {
				if (cancelled || controller.signal.aborted) return;
				setDetailError(t("contacts.loadFailed"));
				setDetail(null);
				setDetailLoading(false);
			});
		return () => { cancelled = true; controller.abort(); };
	}, [mailboxId, selectedId, detailRefreshKey, mode, t]);

	const handleSaved = useCallback((saved: ContactDetail | null) => {
		setEditDirty(false);
		setMode("view");
		reloadList();
		if (saved) {
			setDetail(saved);
			setSelectedId(saved.id);
			setActiveId(saved.id);
			setUrlPerson(saved.id);
			setDetailRefreshKey((key) => key + 1);
		} else if (selectedId) {
			setDetailRefreshKey((key) => key + 1);
		}
	}, [reloadList, selectedId]);

	const handleDetailSync = useCallback((updated: ContactDetail) => {
		setDetail(updated);
		setSelectedId(updated.id);
		setActiveId(updated.id);
		setUrlPerson(updated.id);
		reloadList();
	}, [reloadList]);

	const handlePromote = useCallback(async (person: PersonItem) => {
		if (busyAction) return;
		setBusyAction(`promote:${person.id}`);
		try {
			const result = await promotePerson(mailboxId, person.id);
			if (!result.ok || !result.id) throw new Error(result.error);
			if (result.detail) setDetail(result.detail);
			setSelectedId(result.id);
			setActiveId(result.id);
			setMode("view");
			setUrlPerson(result.id);
			reloadList();
		} catch {
			void alertDialog(t("contacts.saveFailed"));
		} finally {
			setBusyAction(null);
		}
	}, [busyAction, mailboxId, reloadList, t]);

	const handleBlock = useCallback(async (blocked: boolean) => {
		if (!detail) return;
		setBusyAction("block");
		try {
			await setPersonBlocked(mailboxId, detail.id, blocked);
			reloadList();
			setDetailRefreshKey((key) => key + 1);
		} catch {
			void alertDialog(t("contacts.blockFailed"));
		} finally {
			setBusyAction(null);
		}
	}, [detail, mailboxId, reloadList, t]);

	const handleDeleted = useCallback(() => {
		setEditDirty(false);
		setDeleting(null);
		setSelectedId(null);
		setActiveId(null);
		setDetail(null);
		setDetailError(null);
		setMode("view");
		setUrlPerson(null);
		if (!mobile) {
			setPeople([]);
			setTotal(0);
			setLoading(true);
		}
		reloadList();
	}, [mobile, reloadList]);

	// Keyboard: arrows move the active row, Enter opens it, Escape goes back, / searches, n creates.
	useEffect(() => {
		function onKeyDown(event: KeyboardEvent) {
			if (event.metaKey || event.ctrlKey || event.altKey) return;
			const target = event.target as HTMLElement | null;
			const typing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
			const dialogOpen = !!document.querySelector('[role="dialog"]');
			if (event.key === "Escape") {
				// The shell also handles Escape for its dialogs and marks it consumed; the contact page still needs it.
				if (dialogOpen) return;
				if (mode === "edit" || mode === "create") {
					event.preventDefault();
					if (typing) { (target as HTMLElement).blur(); return; }
					if (editDirty) {
						void confirmDiscard().then((ok) => {
							if (ok) setMode("view");
						});
						return;
					}
					setEditDirty(false);
					setMode("view");
					return;
				}
				if (target === searchRef.current) {
					event.preventDefault();
					if (input) { setInput(""); setQuery(""); } else (target as HTMLInputElement).blur();
					return;
				}
				if (typing) { (target as HTMLElement).blur(); return; }
				if (selectedId) { event.preventDefault(); backToList(); }
				return;
			}
			if (event.defaultPrevented || dialogOpen) return;
			if (event.key === "/" && !typing) {
				event.preventDefault();
				searchRef.current?.focus();
				return;
			}
			if ((event.key === "n" || event.key === "N") && !typing) {
				if (!canManage || mode !== "view") return;
				event.preventDefault();
				openCreate();
				return;
			}
			if (typing || mode !== "view" || !people.length) return;
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const currentIndex = people.findIndex((person) => person.id === (activeId ?? selectedId));
				const nextIndex = currentIndex < 0
					? (event.key === "ArrowDown" ? 0 : people.length - 1)
					: Math.min(people.length - 1, Math.max(0, currentIndex + (event.key === "ArrowDown" ? 1 : -1)));
				const next = people[nextIndex];
				if (!next) return;
				setActiveId(next.id);
				if (!mobile) selectPerson(next.id);
				requestAnimationFrame(() => {
					const element = document.querySelector<HTMLElement>(`[data-person-id="${CSS.escape(next.id)}"]`);
					element?.focus({ preventScroll: true });
				});
				if (nextIndex >= people.length - 2) loadMore();
				return;
			}
			if (event.key === "Enter") {
				if (target?.closest("button, a, [role='button'], [role='menuitem'], [role='option']")) return;
				const id = activeId ?? selectedId;
				if (!id) return;
				if (mobile || selectedId !== id) {
					event.preventDefault();
					selectPerson(id);
				}
			}
		}
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	});

	const mobilePaneVisible = mode !== "view" || selectedId !== null;
	const paneCanManage = detail?.canManage ?? canManage;
	const pane = mode === "create" && canManage ? (
		<ContactEditPane
			key="create"
			mailboxId={mailboxId}
			detail={null}
			delegate={delegate}
			onCancel={() => { setEditDirty(false); setMode("view"); }}
			onSaved={handleSaved}
			onDetailSync={handleDetailSync}
			onDirtyChange={setEditDirty}
			onOpenPerson={(id) => selectPerson(id, true)}
		/>
	) : mode === "edit" && detail ? (
		<ContactEditPane
			key={`edit:${detail.id}`}
			mailboxId={mailboxId}
			detail={detail}
			delegate={detail.delegate || delegate}
			onCancel={() => { setEditDirty(false); setMode("view"); }}
			onSaved={handleSaved}
			onDetailSync={handleDetailSync}
			onDirtyChange={setEditDirty}
			onOpenPerson={(id) => selectPerson(id, true)}
		/>
	) : (
		<ContactDetailPane
			mailboxId={mailboxId}
			detail={detail}
			loading={detailLoading}
			error={detailError}
			mobile={mobile}
			mailAvailable={mailAvailable}
			busyAction={busyAction}
			canManage={paneCanManage}
			onBack={backToList}
			onEdit={() => { if (detail && paneCanManage) { setEditDirty(false); setMode("edit"); } }}
			onDelete={() => { if (detail && paneCanManage) setDeleting(detail); }}
			onBlock={() => void handleBlock(true)}
			onUnblock={() => void handleBlock(false)}
			onPromote={() => { if (detail) void handlePromote({ id: detail.id, kind: detail.kind, name: detail.name, primaryEmail: detail.primaryEmail, emails: detail.emails, hasCard: detail.hasCard, blocked: detail.blocked, hasAvatar: detail.hasAvatar }); }}
			onOpenPerson={selectPerson}
		/>
	);

	return (
		<div className="flex h-full min-h-0 min-w-0 gap-2 bg-canvas md:pb-4 md:pe-4 md:ps-3">
			{(!mobile || !mobilePaneVisible) && (
				<div className={mobile ? "flex min-h-0 min-w-0 flex-1 flex-col" : "flex min-h-0 w-[384px] shrink-0 flex-col"}>
					<ContactsList
						mailboxId={mailboxId}
						people={people}
						total={total}
						scope={scope}
						query={query}
						input={input}
						onInputChange={setInput}
						searchRef={searchRef}
						onScopeChange={changeScope}
						selectedId={selectedId}
						activeId={activeId}
						onActiveIdChange={setActiveId}
						onSelect={selectPerson}
						onPromote={(person) => void handlePromote(person)}
						onCreate={openCreate}
						loading={loading || !mailboxId}
						loadingMore={loadingMore}
						error={error}
						hasMore={people.length < total}
						onLoadMore={loadMore}
						counts={counts}
						delegate={delegate}
						canManage={canManage}
						busyPersonId={busyAction?.startsWith("promote:") ? busyAction.slice("promote:".length) : null}
					/>
				</div>
			)}
			{(!mobile || mobilePaneVisible) && (
				<div className={mobile
					? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface"
					: "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface shadow-none md:rounded-panel md:shadow-panel"}>
					{pane}
				</div>
			)}
			{deleting && (
				<ContactDeleteDialog
					mailboxId={mailboxId}
					detail={deleting}
					delegate={deleting.delegate || delegate}
					onClose={() => setDeleting(null)}
					onDeleted={handleDeleted}
				/>
			)}
		</div>
	);
}
