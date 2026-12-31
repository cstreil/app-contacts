"use client";

import Link from "next/link";
import { useMemo } from "react";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useCompose } from "@mailflare/plugin-sdk/host/components/compose/compose-context";
import { ContactAvatar } from "@mailflare/plugin-sdk/host/components/contacts/contact-avatar";
import { ArrowLeft, Ban, CheckCircle2, Edit04, Globe2, Mail, MapPin, MessageCircle, Phone, Trash2, UsersRound } from "@mailflare/plugin-sdk/host/components/icons";
import { Button, Skeleton, ToolbarButton } from "@mailflare/plugin-sdk/host/design-system";
import { formatEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";
import { formatUserDate } from "@mailflare/plugin-sdk/host/lib/time/utils";
import type { ContactDetail } from "./contacts-book-types";
import {
	birthdayDisplayParts,
	chatHref,
	extraFields,
	mapSearchUrl,
	personSummary,
	telHref,
	emailEntries,
	phoneEntries,
	addressEntries,
	linkEntries,
	firstOrganizationName,
	firstTitleName,
	firstBirthday,
	firstNote,
	relationRows,
} from "./contact-detail-utils";
import { phoneKindLabelKey } from "../../routes/book/card-fields";

function DetailSection({ title, children }: { title: string; children: React.ReactNode }) {
	return (
		<section className="space-y-2">
			<h2 className="text-sm font-semibold text-fg">{title}</h2>
			<div className="space-y-2 text-sm text-fg">{children}</div>
		</section>
	);
}

export function ContactDetailPane({
  mailboxId,
  detail,
  loading,
  error,
  mobile,
  mailAvailable,
  busyAction,
  canManage,
  onBack,
  onEdit,
  onDelete,
  onBlock,
  onUnblock,
  onPromote,
  onOpenPerson,
}: {
  mailboxId: string;
  detail: ContactDetail | null;
  loading: boolean;
  error: string | null;
  mobile: boolean;
  mailAvailable: boolean;
  busyAction: string | null;
  canManage: boolean;
  onBack: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onBlock: () => void;
  onUnblock: () => void;
  onPromote: () => void;
  onOpenPerson: (id: string) => void;
}) {
  const { t, locale } = useLanguage();
  const { openComposer } = useCompose();

  const card = detail?.card ?? null;
  const summary = useMemo(() => (card ? personSummary(card) : null), [card]);
  const extras = useMemo(() => (card ? extraFields(card, t as (key: string) => string) : []), [card, t]);
  const relations = useMemo(() => (card ? relationRows(card, detail?.related) : []), [card, detail?.related]);
  const emails = useMemo(() => (card ? emailEntries(card).map((entry) => ({ address: entry.address, key: entry.key })) : detail ? detail.emails.map((address, index) => ({ address, key: String(index) })) : []), [card, detail]);
  const phones = useMemo(() => (card ? phoneEntries(card) : []), [card]);
  const addresses = useMemo(() => (card ? addressEntries(card) : []), [card]);
  const websites = useMemo(() => (card ? linkEntries(card).filter((entry) => entry.website) : []), [card]);
  const birthday = useMemo(() => (card ? firstBirthday(card) : null), [card]);
  const note = useMemo(() => (card ? firstNote(card) : ""), [card]);
  const organization = card ? firstOrganizationName(card) : "";
  const title = card ? firstTitleName(card) : "";
  const chat = card ? chatHref(card) : null;

  if (loading && !detail) {
    return (
      <div className="flex h-full min-h-0 flex-col" aria-busy="true" aria-label={t("common.loading")}>
        <div className="h-[52px] shrink-0" />
        <div className="min-h-0 flex-1 overflow-hidden px-5 pt-3 md:px-8 md:pt-9">
          <div className="mx-auto w-full max-w-[640px] space-y-4">
            <div className="flex items-center gap-4">
              <Skeleton className="size-16 rounded-full" />
              <div className="space-y-2">
                <Skeleton className="h-6 w-48" />
                <Skeleton className="h-4 w-32" />
              </div>
            </div>
            <Skeleton className="h-9 w-64 rounded-control" />
            <div className="space-y-2.5 pt-3">
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-4/5" />
              <Skeleton className="h-4 w-3/5" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-[52px] shrink-0 items-center px-2 md:px-3">
          {mobile && <Button type="button" variant="ghost" size="sm" onClick={onBack} className="gap-1.5"><ArrowLeft size={16} className="rtl:rotate-180" />{t("common.back")}</Button>}
        </div>
        <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-fg-muted" role="alert">{error}</div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="h-[52px] shrink-0" />
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-7 pb-16 text-center">
          <div className="mb-4 grid size-16 shrink-0 place-items-center rounded-full bg-field text-fg-muted">
            <UsersRound size={28} aria-hidden="true" />
          </div>
          <h2 className="m-0 mb-1.5 text-[16px] font-semibold tracking-[-0.012em] text-fg">{t("contacts.noneSelected")}</h2>
          <p className="m-0 max-w-[264px] text-[13.5px] leading-[1.5] text-fg-muted">{t("contacts.selectHint")}</p>
        </div>
      </div>
    );
  }

  const displayName = summary?.name || detail.name;
  const primaryEmail = detail.primaryEmail || summary?.primaryEmail || "";
  const avatarUrl = detail.hasAvatar && primaryEmail
    ? `/api/contacts/avatar?${new URLSearchParams({ mailboxId, address: primaryEmail, ...(detail.updatedAt ? { v: detail.updatedAt } : {}) }).toString()}`
    : undefined;
  const birthdayParts = birthday ? birthdayDisplayParts(birthday.value, locale) : null;
  const birthdayText = birthdayParts
    ? [
        birthdayParts.formatted,
        birthdayParts.age !== null ? t("contacts.age", { count: birthdayParts.age }) : null,
        birthdayParts.daysUntil === 0 ? t("contacts.birthdayToday") : birthdayParts.nextDate !== null && birthdayParts.daysUntil !== null ? t("contacts.nextBirthday", { date: birthdayParts.nextDate, days: birthdayParts.daysUntil }) : null,
      ].filter(Boolean).join(" · ")
    : "";
  const searchQuery = primaryEmail ? `from:${primaryEmail}` : displayName;
  const lastMails = detail.lastMails;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 px-2 md:px-3">
        <div className="flex min-w-0 items-center gap-0.5">
          {mobile && (
            <Button type="button" variant="ghost" size="sm" onClick={onBack} className="gap-1.5">
              <ArrowLeft size={16} className="rtl:rotate-180" aria-hidden="true" />
              {t("common.back")}
            </Button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 text-fg-secondary">
          {canManage && <ToolbarButton label={t("contacts.edit")} icon={<Edit04 size={17} aria-hidden="true" />} onClick={onEdit} />}
          {canManage && primaryEmail && (detail.blocked ? (
            <ToolbarButton label={t("contacts.unblock")} icon={<CheckCircle2 size={17} aria-hidden="true" />} onClick={onUnblock} disabled={busyAction === "block"} />
          ) : (
            <ToolbarButton label={t("message.blockContact")} icon={<Ban size={17} aria-hidden="true" />} onClick={onBlock} disabled={busyAction === "block"} />
          ))}
          {canManage && <ToolbarButton label={t("contacts.delete")} destructive icon={<Trash2 size={17} aria-hidden="true" />} onClick={onDelete} disabled={busyAction === "delete"} />}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain scrollbar-gutter-stable">
        <div className="px-5 pb-24 pt-2 md:px-8 md:pb-14 md:pt-5">
          <div className="mx-auto w-full max-w-[640px] space-y-6">
            <div className="flex items-start gap-4">
              <div className="relative size-16 shrink-0">
                {detail.hasAvatar && primaryEmail ? (
                  <ContactAvatar mailboxId={mailboxId} address={primaryEmail} name={displayName} hasManagedAvatar managedAvatarUrl={avatarUrl} className="size-16 text-2xl" />
                ) : detail.photoUri ? (
                  <img src={detail.photoUri} alt="" className="size-16 rounded-full object-cover" />
                ) : (
                  <ContactAvatar mailboxId={mailboxId} address={primaryEmail || displayName} name={displayName} className="size-16 text-2xl" />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-1 pt-0.5">
                <h1 dir="auto" className="m-0 break-words text-[24px] font-semibold leading-[30px] tracking-[-0.02em] text-fg">{displayName}</h1>
                {(organization || title) && (
                  <p dir="auto" className="break-words text-sm leading-5 text-fg-secondary">{[organization, title].filter(Boolean).join(" · ")}</p>
                )}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {!detail.hasCard && !detail.delegate && (
                    <>
                      <span className="rounded bg-field px-1.5 py-0.5 text-2xs font-medium text-fg-muted">{t("contacts.collected")}</span>
                      <Button type="button" variant="outline" size="sm" className="h-7 rounded-control px-2.5 text-xs" onClick={onPromote} disabled={busyAction === "promote"}>
                        {busyAction === "promote" ? t("common.loading") : t("contacts.promote")}
                      </Button>
                    </>
                  )}
                  {detail.blocked && <span className="rounded bg-danger-tint px-1.5 py-0.5 text-2xs font-medium text-danger">{t("contact.blocked")}</span>}
                  {detail.delegate && <span className="text-xs text-fg-muted">{t("contacts.delegateNotice")}</span>}
                </div>
              </div>
            </div>

            {(primaryEmail || phones.length > 0 || chat) && (
              <div className="flex flex-wrap items-center gap-2">
                {primaryEmail && (
                  <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => openComposer({ to: [formatEmailAddress(primaryEmail, displayName)] })}>
                    <Mail size={15} aria-hidden="true" />{t("contact.email")}
                  </Button>
                )}
                {phones.length > 0 && (
                  <Button asChild variant="outline" size="sm" className="gap-1.5">
                    <a href={telHref(phones[0].number)}>
                      <Phone size={15} aria-hidden="true" />{t("contacts.action.call")}
                    </a>
                  </Button>
                )}
                {chat && (
                  <Button asChild variant="outline" size="sm" className="gap-1.5">
                    <a href={chat} target="_blank" rel="noopener noreferrer">
                      <MessageCircle size={15} aria-hidden="true" />{t("contacts.action.chat")}
                    </a>
                  </Button>
                )}
              </div>
            )}

            {(!detail.hasCard || detail.delegate) && detail.contact?.lastSeenAt && (
              <p className="text-xs text-fg-muted">
                {t("contact.lastSeen")}: {formatUserDate(detail.contact.lastSeenAt, { month: "short", day: "numeric", year: "numeric" })}
              </p>
            )}

            {emails.length > 0 && (
              <DetailSection title={t("contact.email")}>
                {emails.map((email) => (
                  <div key={email.key} className="flex min-w-0 items-center gap-2">
                    <Mail size={15} className="shrink-0 text-fg-muted" aria-hidden="true" />
                    <a dir="ltr" href={`mailto:${email.address}`} className="min-w-0 break-all text-sm text-fg hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">{email.address}</a>
                  </div>
                ))}
              </DetailSection>
            )}

            {detail.delegate && (
              <p className="text-sm text-fg-muted">{t("contacts.delegateDetailsHidden")}</p>
            )}

            {card && phones.length > 0 && (
              <DetailSection title={t("contact.phones")}>
                {phones.map((phone) => (
                  <div key={phone.key} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    <a dir="ltr" href={telHref(phone.number)} className="break-all text-sm text-fg hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">{phone.number}</a>
                    <span className="text-xs text-fg-muted">{t(phoneKindLabelKey(phone.kind) as never)}</span>
                  </div>
                ))}
              </DetailSection>
            )}

            {card && addresses.length > 0 && (
              <DetailSection title={t("contact.addresses")}>
                {addresses.map((address) => (
                  <div key={address.key} className="space-y-1">
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <p dir="auto" className="whitespace-pre-wrap break-words text-sm text-fg">{address.value}</p>
                      <span className="text-xs text-fg-muted">{t(phoneKindLabelKey(address.kind) as never)}</span>
                    </div>
                    <a
                      href={mapSearchUrl(address.value)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-accent-strong underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                      <MapPin size={13} aria-hidden="true" />{t("contacts.openMap")}
                    </a>
                  </div>
                ))}
              </DetailSection>
            )}

            {card && birthday && birthdayText && (
              <DetailSection title={t("contact.birthday")}>
                <p className="text-sm text-fg">{birthdayText}</p>
              </DetailSection>
            )}

            {card && websites.length > 0 && (
              <DetailSection title={t("contacts.field.websites")}>
                {websites.map((link) => (
                  <a key={link.key} dir="ltr" href={link.uri} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center gap-2 break-all text-sm text-accent-strong underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
                    <Globe2 size={15} className="shrink-0" aria-hidden="true" />
                    <span className="break-all">{link.uri}</span>
                  </a>
                ))}
              </DetailSection>
            )}

            {card && note && (
              <DetailSection title={t("contact.note")}>
                <p dir="auto" className="whitespace-pre-wrap break-words text-sm leading-relaxed text-fg">{note}</p>
              </DetailSection>
            )}

            {card && (extras.length > 0 || relations.length > 0) && (
              <DetailSection title={t("contacts.section.more")}>
                <dl className="grid gap-3 sm:grid-cols-2">
                  {relations.length > 0 && (
                    <div>
                      <dt className="text-xs font-medium text-fg-muted">{t("contacts.prop.relatedTo")}</dt>
                      <dd className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-sm text-fg">
                        {relations.map((row) => row.id ? (
                          <Link
                            key={row.key}
                            href={`/contacts?person=${encodeURIComponent(row.id)}`}
                            onClick={(event) => { event.preventDefault(); onOpenPerson(row.id as string); }}
                            className="text-accent-strong underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                          >
                            {row.name}
                          </Link>
                        ) : <span key={row.key}>{row.name}</span>)}
                      </dd>
                    </div>
                  )}
                  {extras.map((field) => (
                    <div key={field.key} className={field.value.includes("\n") || field.value.length > 80 ? "sm:col-span-2" : undefined}>
                      <dt className="text-xs font-medium text-fg-muted">{field.label}</dt>
                      <dd dir="auto" className={`mt-0.5 whitespace-pre-wrap break-words text-sm text-fg ${field.key === "vCardProps" ? "font-mono text-xs leading-relaxed" : ""}`}>{field.value}</dd>
                    </div>
                  ))}
                </dl>
              </DetailSection>
            )}

            {mailAvailable && lastMails !== undefined && lastMails.length > 0 && (
              <DetailSection title={t("contacts.lastMails")}>
                {(
                  <div className="space-y-1">
                    {lastMails.map((mail) => (
                      <a
                        key={mail.id}
                        href={`/inbox/${encodeURIComponent(mail.id)}`}
                        className="flex min-w-0 items-center justify-between gap-3 rounded-row px-2 py-1.5 text-sm text-fg hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
                      >
                        <span className="min-w-0 flex-1 truncate">{mail.subject || t("list.noSubject")}</span>
                        <span className="shrink-0 text-xs tabular-nums text-fg-muted">{mail.createdAt ? formatUserDate(mail.createdAt, { month: "short", day: "numeric", year: "numeric" }) : ""}</span>
                      </a>
                    ))}
                  </div>
                )}
                <a
                  href={`/inbox?q=${encodeURIComponent(searchQuery)}`}
                  className="inline-flex items-center gap-1 text-xs font-medium text-accent-strong underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                  {t("contacts.searchMail")}
                </a>
              </DetailSection>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
