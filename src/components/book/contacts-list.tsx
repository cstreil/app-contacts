"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Plus, Search, UsersRound } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { ContactAvatar } from "@mailflare/plugin-sdk/host/components/contacts/contact-avatar";
import { Button, Input, SegmentedControl, Skeleton } from "@mailflare/plugin-sdk/host/design-system";
import type { PersonItem } from "./contacts-book-types";
import { letterOf } from "../../routes/book/list-logic";

const LETTER_HEIGHT = 28;
const ROW_HEIGHT = 64;
const OVERSCAN = 4;

type Segment = { kind: "letter"; letter: string; offset: number; height: number } | { kind: "person"; person: PersonItem; offset: number; height: number };


function buildSegments(people: PersonItem[]): { items: Segment[]; totalHeight: number; personIndex: Map<string, number> } {
	const items: Segment[] = [];
	const personIndex = new Map<string, number>();
	let offset = 0;
	let previousLetter = "";
	for (const person of people) {
		const letter = letterOf(person.name);
		if (letter !== previousLetter) {
			items.push({ kind: "letter", letter, offset, height: LETTER_HEIGHT });
			offset += LETTER_HEIGHT;
			previousLetter = letter;
		}
		personIndex.set(person.id, items.length);
		items.push({ kind: "person", person, offset, height: ROW_HEIGHT });
		offset += ROW_HEIGHT;
	}
	return { items, totalHeight: offset, personIndex };
}

export function ContactsList({
  mailboxId,
  people,
  total,
  scope,
  query,
  input,
  onInputChange,
  searchRef,
  onScopeChange,
  selectedId,
  activeId,
  onActiveIdChange,
  onSelect,
  onPromote,
  onCreate,
  loading,
  loadingMore,
  error,
  hasMore,
  onLoadMore,
  counts,
  delegate,
  canManage,
  busyPersonId,
}: {
  mailboxId: string;
  people: PersonItem[];
  total: number;
  scope: "mine" | "all";
  query: string;
  input: string;
  onInputChange: (value: string) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
  onScopeChange: (scope: "mine" | "all") => void;
  selectedId: string | null;
  activeId: string | null;
  onActiveIdChange: (id: string | null) => void;
  onSelect: (id: string) => void;
  onPromote: (person: PersonItem) => void;
  onCreate: () => void;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  onLoadMore: () => void;
  counts: { mine: number; all: number };
  delegate: boolean;
  canManage: boolean;
  busyPersonId: string | null;
}) {
  const { t } = useLanguage();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 800 });
  const { items, totalHeight, personIndex } = useMemo(() => buildSegments(people), [people]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const measure = () => setViewport((current) => (current.height === scroller.clientHeight ? current : { ...current, height: scroller.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  // Only follow the active row when it changes; loading another page must not pull the list back to the top.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !activeId) return;
    const index = personIndex.get(activeId);
    if (index === undefined) return;
    const segment = items[index];
    if (!segment) return;
    const top = segment.offset;
    const bottom = top + segment.height;
    const viewTop = scroller.scrollTop;
    const viewBottom = viewTop + scroller.clientHeight;
    if (top < viewTop + LETTER_HEIGHT) scroller.scrollTo({ top: Math.max(0, top - LETTER_HEIGHT) });
    else if (bottom > viewBottom) scroller.scrollTo({ top: bottom - scroller.clientHeight + 8 });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a change of the active row scrolls it into view, not a loaded page
  }, [activeId]);

  function onScroll(event: React.UIEvent<HTMLDivElement>) {
    const scroller = event.currentTarget;
    const top = Math.floor(scroller.scrollTop / 100) * 100;
    setViewport((current) => (current.top === top ? current : { ...current, top }));
    if (hasMore && !loadingMore && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 400) onLoadMore();
  }

  const start = useMemo(() => {
    let low = 0;
    let high = items.length - 1;
    let found = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const segment = items[mid];
      if (segment.offset + segment.height < viewport.top) low = mid + 1;
      else { found = mid; high = mid - 1; }
    }
    return Math.max(0, found - OVERSCAN);
  }, [items, viewport.top]);
  const end = useMemo(() => {
    let index = start;
    const limit = viewport.top + viewport.height;
    while (index < items.length && items[index].offset < limit) index += 1;
    return Math.min(items.length, index + OVERSCAN);
  }, [items, start, viewport.height, viewport.top]);
  const visible = items.slice(start, end);

  const emptyTitle = query.trim() ? t("contacts.emptySearch") : scope === "mine" ? t("contacts.empty") : t("contacts.emptyAll");
  const emptyText = query.trim() ? "" : scope === "mine" ? t("contacts.emptyHint") : t("contacts.emptyAllHint");

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden bg-surface shadow-none md:rounded-panel md:shadow-panel" aria-label={t("contacts.title")}>
      <div className="shrink-0 space-y-2.5 px-4 pb-2 pt-3">
        <div className="flex min-h-10 min-w-0 items-center gap-2">
          <h1 className="m-0 min-w-0 flex-1 truncate text-base font-semibold tracking-[-0.015em] text-fg">{t("contacts.title")}</h1>
          {canManage && (
            <Button type="button" onClick={onCreate} className="h-10 shrink-0 gap-1.5 rounded-field px-3.5 text-sm font-semibold">
              <Plus size={16} aria-hidden="true" />
              <span>{t("contacts.new")}</span>
            </Button>
          )}
        </div>
        <div className="relative">
          <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-muted" aria-hidden="true" />
          <Input
            ref={searchRef}
            type="search"
            data-mail-search-input=""
            value={input}
            onChange={(event) => onInputChange(event.target.value)}
            placeholder={t("contacts.search")}
            aria-label={t("contacts.search")}
            className="h-9 border-transparent bg-field ps-9 pe-9 shadow-none"
          />
          <kbd aria-hidden="true" className="pointer-events-none absolute end-3 top-1/2 hidden -translate-y-1/2 rounded border border-line bg-surface px-1.5 text-2xs font-medium text-fg-muted md:block">/</kbd>
        </div>
        <SegmentedControl<"mine" | "all">
          label={t("contacts.title")}
          size="sm"
          fill
          value={scope}
          onChange={onScopeChange}
          options={[
            { value: "mine", label: t("contacts.scopeMine") },
            { value: "all", label: t("contacts.scopeAll") },
          ]}
        />
      </div>

      <div ref={scrollerRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-stable" role="listbox" aria-label={t("contacts.title")}>
        {loading && people.length === 0 ? (
          <div aria-busy="true" aria-label={t("common.loading")} className="px-2 pt-2">
            {Array.from({ length: 8 }, (_, index) => (
              <div key={index} className="flex items-center gap-3 px-2 py-2.5">
                <Skeleton className="size-9 shrink-0 rounded-full" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-1/2" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="px-5 py-8 text-center">
            <p role="alert" className="text-sm text-danger">{error}</p>
          </div>
        ) : people.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-8 py-10 text-center">
            <span className="mb-4 grid size-16 shrink-0 place-items-center rounded-full bg-field text-fg-muted"><UsersRound size={28} aria-hidden="true" /></span>
            <h2 className="m-0 mb-1.5 text-[16px] font-semibold tracking-[-0.012em] text-fg">{emptyTitle}</h2>
            {emptyText && <p className="m-0 max-w-[264px] text-[13.5px] leading-[1.5] text-fg-muted">{emptyText}</p>}
            {!query.trim() && (
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {canManage && (
                  <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={onCreate}>
                    <Plus size={15} aria-hidden="true" />{t("contacts.new")}
                  </Button>
                )}
                {scope !== "all" && (
                  <Button type="button" variant="outline" size="sm" onClick={() => onScopeChange("all")}>{t("contacts.viewAll")}</Button>
                )}
              </div>
            )}
          </div>
        ) : (
          <div role="presentation" style={{ height: totalHeight, position: "relative" }}>
            {visible.map((segment) => {
              if (segment.kind === "letter") {
                return (
                  <div key={`letter:${segment.letter}:${segment.offset}`} role="presentation" style={{ position: "absolute", top: segment.offset, height: segment.height, left: 0, right: 0 }} className="flex items-end px-4 pb-1 text-xs font-semibold uppercase tracking-wide text-fg-muted">
                    {segment.letter}
                  </div>
                );
              }
              const person = segment.person;
              const selected = person.id === selectedId;
              const active = person.id === activeId;
              const extraEmails = person.emails.length > 1 ? person.emails.length - 1 : 0;
              return (
                <div key={person.id} role="presentation" style={{ position: "absolute", top: segment.offset, height: segment.height, left: 0, right: 0 }} className="px-1 py-0.5">
                  <div
                    role="option"
                    aria-selected={selected}
                    className={`group relative flex h-full w-full min-w-0 items-center rounded-row transition-colors duration-100 ${selected ? "bg-accent-selected text-fg" : "hover:bg-surface-muted"}`}
                  >
                    <a
                      href={`/contacts?person=${encodeURIComponent(person.id)}`}
                      tabIndex={active ? 0 : -1}
                      data-person-id={person.id}
                      aria-label={`${person.name}${person.primaryEmail ? `, ${person.primaryEmail}` : ""}`}
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                        event.preventDefault();
                        onSelect(person.id);
                      }}
                      onFocus={() => onActiveIdChange(person.id)}
                      className="absolute inset-0 z-[1] rounded-row outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
                    />
                    <div className="pointer-events-none relative z-[2] flex w-full min-w-0 items-center gap-3 px-2.5">
                      <ContactAvatar
                        mailboxId={mailboxId}
                        address={person.primaryEmail || person.name}
                        name={person.name}
                        hasManagedAvatar={person.hasAvatar}
                        className="size-9 text-sm"
                      />
                      <span className="flex min-w-0 flex-1 flex-col justify-center">
                        <span className={`flex min-w-0 items-center gap-1.5 truncate text-sm leading-5 tracking-[-0.003em] ${person.hasCard ? "font-medium text-fg" : "font-normal text-fg-secondary"}`}>
                          <span className="truncate">{person.name}</span>
                          {person.blocked && <span className="shrink-0 text-2xs font-medium text-danger">{t("contact.blocked")}</span>}
                        </span>
                        <span className={`truncate text-xs leading-4 ${person.hasCard ? "text-fg-secondary" : "text-fg-muted"}`}>
                          {person.primaryEmail || "—"}
                          {extraEmails > 0 && <span className="ms-1 text-fg-muted">+{extraEmails}</span>}
                        </span>
                      </span>
                      {!person.hasCard && !delegate && (
                        <>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busyPersonId === person.id}
                            className="pointer-events-auto absolute end-1.5 top-1/2 z-[3] hidden h-7 -translate-y-1/2 rounded-control bg-surface px-2 text-xs text-accent-strong opacity-0 shadow-field transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 pointer-fine:inline-flex"
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              onPromote(person);
                            }}
                          >
                            {busyPersonId === person.id ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : t("contacts.promote")}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={busyPersonId === person.id}
                            aria-label={t("contacts.promote")}
                            title={t("contacts.promote")}
                            className="pointer-events-auto relative z-[3] inline-flex size-8 shrink-0 rounded-control p-0 text-accent-strong pointer-fine:hidden"
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              onPromote(person);
                            }}
                          >
                            {busyPersonId === person.id ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {loadingMore && <div className="shrink-0 py-1 text-center text-xs text-fg-muted" aria-live="polite">{t("common.loading")}</div>}
      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-line-subtle px-4 py-2 text-xs text-fg-muted">
        <Link href="/settings/import-export" className="rounded-sm underline-offset-2 hover:text-fg hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">{t("contacts.importLink")}</Link>
        <Link href="/settings/app-passwords" className="rounded-sm underline-offset-2 hover:text-fg hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">{t("contacts.phoneSyncLink")}</Link>
      </div>
      <span className="sr-only" aria-live="polite">{t("contacts.count", { count: total })}</span>
    </section>
  );
}
