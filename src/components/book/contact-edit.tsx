"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { ContactAvatar } from "@mailflare/plugin-sdk/host/components/contacts/contact-avatar";
import { ArrowLeft, Camera, ChevronDown, Plus, X } from "@mailflare/plugin-sdk/host/components/icons";
import { Alert, Button, confirmDestructive, Input, Label, Select, Textarea, Tooltip, alertDialog } from "@mailflare/plugin-sdk/host/design-system";
import { MAX_SOURCE_AVATAR_SIZE } from "@mailflare/plugin-sdk/host/lib/avatar-upload-client";
import type { ContactDetail, ContactFormState } from "./contacts-book-types";
import { buildFields, diffFields, EMPTY_CONTACT_FORM, formFromCard, summarizeFields, validateContactForm } from "./contact-form-utils";
import { createPerson, fetchPersonDetail, renameContactLegacy, removePhoto, savePerson, uploadPhoto } from "./contacts-book-api";
import { fieldsFromCard, phoneKindLabelKey, type ContactFields } from "../../routes/book/card-fields";

const PHONE_KINDS = ["mobile", "home", "work", "fax", "pager", "text", "video", "other"];
const ADDRESS_KINDS = ["home", "work", "other"];
const ACCEPTED_PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

function cloneForm(form: ContactFormState): ContactFormState {
	return {
		name: { ...form.name },
		emails: [...form.emails],
		phones: form.phones.map((item) => ({ ...item })),
		addresses: form.addresses.map((item) => ({ ...item })),
		organization: form.organization,
		title: form.title,
		birthday: form.birthday,
		websites: [...form.websites],
		note: form.note,
		nickname: form.nickname,
	};
}

function initialFormFor(detail: ContactDetail | null): ContactFormState {
	if (detail?.card) return cloneForm(formFromCard(detail.card));
	if (detail) {
		return {
			...cloneForm(EMPTY_CONTACT_FORM),
			name: { ...EMPTY_CONTACT_FORM.name, full: detail.name },
			emails: detail.emails.length ? [...detail.emails] : [""],
			nickname: "",
		};
	}
	return cloneForm(EMPTY_CONTACT_FORM);
}

function deriveName(name: ContactFormState["name"]): string {
	return [name.prefix, name.given, name.additional, name.family, name.suffix].map((part) => part.trim()).filter(Boolean).join(" ");
}

function shouldShowMoreNames(form: ContactFormState): boolean {
	const derived = deriveName(form.name);
	const full = form.name.full.trim();
	return Boolean(form.name.prefix.trim() || form.name.additional.trim() || form.name.suffix.trim() || form.nickname.trim() || (full && full !== derived));
}

export function ContactEditPane({
	mailboxId,
	detail,
	delegate = false,
	onCancel,
	onSaved,
	onDetailSync,
	onDirtyChange,
	onOpenPerson,
}: {
	mailboxId: string;
	detail: ContactDetail | null;
	delegate?: boolean;
	onCancel: () => void;
	onSaved: (detail: ContactDetail | null) => void;
	onDetailSync?: (detail: ContactDetail) => void;
	onDirtyChange?: (dirty: boolean) => void;
	onOpenPerson: (id: string) => void;
}) {
	const { t } = useLanguage();
	const editing = detail !== null;
	const [initialForm] = useState<ContactFormState>(() => initialFormFor(detail));
	const [form, setForm] = useState<ContactFormState>(() => cloneForm(initialForm));
	const [initialFields] = useState<ContactFields>(() => buildFields(initialForm));
	const [showMoreNames, setShowMoreNames] = useState(() => shouldShowMoreNames(initialForm));
	const [conflict, setConflict] = useState<ContactDetail | null>(null);
	const [duplicate, setDuplicate] = useState<{ id: string; name: string } | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [photoFile, setPhotoFile] = useState<File | null>(null);
	const [photoPreview, setPhotoPreview] = useState<string | null>(null);
	const [removeCurrentPhoto, setRemoveCurrentPhoto] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const dirty = JSON.stringify(buildFields(form)) !== JSON.stringify(initialFields) || Boolean(photoFile) || removeCurrentPhoto;

	useLayoutEffect(() => {
		onDirtyChange?.(dirty);
	}, [dirty, onDirtyChange]);

	useLayoutEffect(() => () => {
		onDirtyChange?.(false);
	}, [onDirtyChange]);

	useEffect(() => () => {
		if (photoPreview) URL.revokeObjectURL(photoPreview);
	}, [photoPreview]);

	function update<K extends keyof ContactFormState>(key: K, value: ContactFormState[K]) {
		setForm((current) => ({ ...current, [key]: value }));
		setDuplicate(null);
		setError(null);
	}

	function updateNamePart(key: "given" | "family" | "additional" | "prefix" | "suffix", value: string) {
		setForm((current) => {
			const nextName = { ...current.name, [key]: value };
			const previousDerived = deriveName(current.name);
			if (!current.name.full.trim() || current.name.full.trim() === previousDerived) nextName.full = deriveName(nextName);
			return { ...current, name: nextName };
		});
		setDuplicate(null);
		setError(null);
	}

	async function requestCancel() {
		if (saving) return;
		if (dirty && !(await confirmDestructive({ message: t("contacts.discardChanges"), confirmLabel: t("contacts.discardConfirm") }))) return;
		onCancel();
	}

	function pickPhoto(event: React.ChangeEvent<HTMLInputElement>) {
		const file = event.target.files?.[0] ?? null;
		event.target.value = "";
		if (!file) return;
		if (!ACCEPTED_PHOTO_TYPES.includes(file.type) || file.size > MAX_SOURCE_AVATAR_SIZE) {
			setError(t("contacts.error.photo"));
			return;
		}
		setError(null);
		if (photoPreview) URL.revokeObjectURL(photoPreview);
		setPhotoFile(file);
		setPhotoPreview(URL.createObjectURL(file));
		setRemoveCurrentPhoto(false);
	}

	function clearPhoto() {
		if (photoPreview) URL.revokeObjectURL(photoPreview);
		setPhotoPreview(null);
		setPhotoFile(null);
		if (detail?.hasAvatar || detail?.photoUri) setRemoveCurrentPhoto(true);
	}

	async function persistPhoto(address: string) {
		if (removeCurrentPhoto && detail && address) await removePhoto(mailboxId, address);
		if (photoFile && address) await uploadPhoto(mailboxId, address, photoFile);
	}

	async function freshDetail(id: string): Promise<ContactDetail> {
		return fetchPersonDetail(mailboxId, id);
	}

	async function saveExisting(force: boolean) {
		if (!detail || saving) return;
		if (conflict && !force) return;
		const validation = validateContactForm(form);
		if (validation) { setError(t(validation as never)); return; }
		const allFields = buildFields(form);
		if (photoFile && !(allFields.emails ?? []).length) { setError(t("contacts.error.photoEmail")); return; }
		const changedFields = diffFields(initialFields, allFields);
		const photoChange = Boolean(photoFile) || removeCurrentPhoto;
		if (!force && Object.keys(changedFields).length === 0 && !photoChange) {
			onSaved(detail);
			return;
		}
		setSaving(true);
		setError(null);
		try {
			let updated: ContactDetail = detail;
			if (force || Object.keys(changedFields).length > 0) {
				const result = await savePerson({ mailboxId, id: detail.id, fields: changedFields, expectedVersion: detail.version, force });
				if (!force && result.status === 409 && result.data.conflict && result.data.current) {
					setConflict(result.data.current);
					setSaving(false);
					return;
				}
				if (result.status < 200 || result.status >= 300 || !result.data.ok) {
					setError(t("contacts.saveFailed"));
					setSaving(false);
					return;
				}
				updated = result.data.detail ?? await freshDetail(detail.id);
			}
			const address = updated.primaryEmail || allFields.emails?.[0] || detail.primaryEmail;
			if (photoChange) {
				try {
					await persistPhoto(address);
					updated = await freshDetail(updated.id);
				} catch {
					// The fields are saved; keep the pane open with the new version so the person sees the photo error.
					onDetailSync?.(updated);
					setConflict(null);
					setError(t("contacts.error.photo"));
					setSaving(false);
					return;
				}
			}
			setConflict(null);
			onSaved(updated);
		} catch {
			setError(t("contacts.saveFailed"));
		} finally {
			setSaving(false);
		}
	}

	async function saveNew() {
		if (saving) return;
		const validation = validateContactForm(form);
		if (validation) { setError(t(validation as never)); return; }
		const fields = buildFields(form);
		if (delegate && fields.emails && fields.emails.length !== 1) { setError(t("contacts.invalidEmail")); return; }
		if (photoFile && !(fields.emails ?? []).length) { setError(t("contacts.error.photoEmail")); return; }
		setSaving(true);
		setError(null);
		try {
			const result = await createPerson(mailboxId, fields);
			if (!delegate && result.duplicate && result.existing) {
				setDuplicate(result.existing);
				return;
			}
			if (!result.ok || !result.detail) {
				setError(t("contacts.saveFailed"));
				return;
			}
			const created = result.detail;
			if (photoFile && !delegate) {
				try {
					await uploadPhoto(mailboxId, created.primaryEmail || fields.emails?.[0] || "", photoFile);
					onSaved(await freshDetail(created.id));
					return;
				} catch {
					onSaved(created);
					await alertDialog(t("contacts.error.photo"));
					return;
				}
			}
			onSaved(created);
		} catch {
			setError(t("contacts.saveFailed"));
		} finally {
			setSaving(false);
		}
	}

	async function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (saving || conflict) return;
		if (delegate && detail) {
			const name = form.name.full.trim();
			if (!name) { setError(t("contacts.error.nameOrEmail")); return; }
			setSaving(true);
			setError(null);
			try {
				await renameContactLegacy(mailboxId, detail.primaryEmail, name);
				onSaved({ ...detail, name });
			} catch {
				setError(t("contacts.saveFailed"));
			} finally {
				setSaving(false);
			}
			return;
		}
		if (editing) await saveExisting(false);
		else await saveNew();
	}

	function loadCurrent() {
		if (!conflict) return;
		const nextForm = cloneForm(conflict.card ? formFromCard(conflict.card) : EMPTY_CONTACT_FORM);
		setForm(nextForm);
		setShowMoreNames(shouldShowMoreNames(nextForm));
		setConflict(null);
		setError(null);
		setDuplicate(null);
		setPhotoFile(null);
		setRemoveCurrentPhoto(false);
		if (photoPreview) URL.revokeObjectURL(photoPreview);
		setPhotoPreview(null);
		onSaved(conflict);
	}

	const title = editing ? t("contacts.edit") : t("contacts.new");
	const primaryEmail = form.emails.map((value) => value.trim()).find(Boolean) ?? detail?.primaryEmail ?? "";
	const showPhotoControls = !delegate;
	const mySummary = conflict ? summarizeFields(buildFields(form)) : [];
	const currentSummary = conflict?.card ? summarizeFields(fieldsFromCard(conflict.card)) : [];
	const hasPhoto = Boolean(photoPreview || ((detail?.hasAvatar || detail?.photoUri) && !removeCurrentPhoto));

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-[52px] shrink-0 items-center gap-2 px-2 md:px-3">
				<Button type="button" variant="ghost" size="sm" onClick={() => void requestCancel()} className="gap-1.5">
					<ArrowLeft size={16} className="rtl:rotate-180" aria-hidden="true" />
					{t("common.back")}
				</Button>
				<h2 className="min-w-0 flex-1 truncate text-sm font-semibold tracking-[-0.005em] text-fg">{title}</h2>
				{!conflict && (
					<Button type="submit" form="contact-edit-form" size="sm" disabled={saving} className="h-8 rounded-control px-3 text-xs">
						{saving ? t("common.saving") : t("common.save")}
					</Button>
				)}
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain scrollbar-gutter-stable">
				<form id="contact-edit-form" onSubmit={onSubmit} noValidate className="px-5 pb-24 pt-2 md:px-8 md:pb-14 md:pt-4">
					<div className="mx-auto w-full max-w-[640px] space-y-6">
						{conflict && (
							<div className="space-y-3 rounded-panel border border-warning-line bg-warning-tint p-4">
								<p className="text-sm font-medium text-fg">{t("contacts.conflictTitle")}</p>
								<p className="text-sm text-fg-secondary">{t("contacts.conflictHint")}</p>
								<div className="grid gap-3 md:grid-cols-2">
									<div className="rounded-row bg-surface p-3">
										<p className="mb-2 text-xs font-semibold text-fg-muted">{t("contacts.conflictMine")}</p>
										<dl className="space-y-1.5 text-sm">
											{mySummary.length === 0 && <p className="text-fg-muted">—</p>}
											{mySummary.map((row) => (
												<div key={row.labelKey}>
													<dt className="text-xs text-fg-muted">{t(row.labelKey as never)}</dt>
													<dd className="break-words text-fg">{row.value}</dd>
												</div>
											))}
										</dl>
									</div>
									<div className="rounded-row bg-surface p-3">
										<p className="mb-2 text-xs font-semibold text-fg-muted">{t("contacts.conflictTheirs")}</p>
										<dl className="space-y-1.5 text-sm">
											{currentSummary.length === 0 && <p className="text-fg-muted">—</p>}
											{currentSummary.map((row) => (
												<div key={row.labelKey}>
													<dt className="text-xs text-fg-muted">{t(row.labelKey as never)}</dt>
													<dd className="break-words text-fg">{row.value}</dd>
												</div>
											))}
										</dl>
									</div>
								</div>
								<div className="flex flex-wrap gap-2 pt-1">
									<Button type="button" size="sm" onClick={() => void saveExisting(true)} disabled={saving}>
										{saving ? t("common.saving") : t("contacts.conflictSaveMine")}
									</Button>
									<Button type="button" size="sm" variant="outline" onClick={loadCurrent} disabled={saving}>{t("contacts.conflictLoadTheirs")}</Button>
								</div>
							</div>
						)}

						{duplicate && (
							<Alert tone="warning" role="alert" className="space-y-2">
								<p>{t("contacts.duplicateText", { name: duplicate.name })}</p>
								<Button type="button" size="sm" variant="outline" onClick={() => onOpenPerson(duplicate.id)}>{t("contacts.duplicateOpen")}</Button>
							</Alert>
						)}

						<fieldset disabled={saving || !!conflict} className="space-y-6">
							{showPhotoControls && (
								<div className="flex items-center gap-4">
									<div className="relative size-16 shrink-0">
										{photoPreview ? (
											<img src={photoPreview} alt="" className="size-16 rounded-full object-cover" />
										) : hasPhoto && (detail?.hasAvatar || detail?.photoUri) ? (
											detail.hasAvatar && primaryEmail ? (
												<ContactAvatar mailboxId={mailboxId} address={primaryEmail} name={form.name.full || detail.name} hasManagedAvatar className="size-16 text-2xl" />
											) : detail.photoUri ? (
												<img src={detail.photoUri} alt="" className="size-16 rounded-full object-cover" />
											) : (
												<ContactAvatar mailboxId={mailboxId} address={primaryEmail || detail.name} name={form.name.full || detail.name} className="size-16 text-2xl" />
											)
										) : (
											<ContactAvatar mailboxId={mailboxId} address={primaryEmail || form.name.full || detail?.name || "contact"} name={form.name.full || detail?.name || ""} className="size-16 text-2xl" />
										)}
									</div>
									<div className="min-w-0 space-y-1.5">
										<div className="flex flex-wrap items-center gap-2">
											<Input ref={fileInputRef} type="file" accept={ACCEPTED_PHOTO_TYPES.join(",")} className="hidden" onChange={pickPhoto} aria-label={t("contacts.photoChoose")} />
											<Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => fileInputRef.current?.click()} disabled={!primaryEmail}>
												<Camera size={15} aria-hidden="true" />{t("contacts.photoChoose")}
											</Button>
											{hasPhoto && (
												<Button type="button" variant="ghost" size="sm" onClick={clearPhoto}>{t("contacts.photoRemove")}</Button>
											)}
										</div>
										<p className="text-xs text-fg-muted">{primaryEmail ? t("contacts.photoHint") : t("contacts.error.photoEmail")}</p>
									</div>
								</div>
							)}

							{delegate ? (
								<div className="grid gap-3 sm:grid-cols-2">
									<div className="space-y-1.5">
										<Label htmlFor="contact-form-full">{t("contact.name")}</Label>
										<Input
											id="contact-form-full"
											value={form.name.full}
											onChange={(event) => update("name", { ...form.name, full: event.target.value })}
											autoFocus
										/>
									</div>
									{!editing && (
										<div className="space-y-1.5">
											<Label htmlFor="contact-form-email">{t("contact.email")}</Label>
											<Input
												id="contact-form-email"
												type="text"
												inputMode="email"
												autoComplete="email"
												value={form.emails[0] ?? ""}
												onChange={(event) => update("emails", [event.target.value])}
												placeholder={t("contacts.emailPlaceholder")}
											/>
										</div>
									)}
								</div>
							) : (
								<div className="space-y-3">
									<div className="grid gap-3 sm:grid-cols-2">
										<div className="space-y-1.5">
											<Label htmlFor="contact-form-given">{t("contacts.field.given")}</Label>
											<Input id="contact-form-given" value={form.name.given} onChange={(event) => updateNamePart("given", event.target.value)} />
										</div>
										<div className="space-y-1.5">
											<Label htmlFor="contact-form-family">{t("contacts.field.family")}</Label>
											<Input id="contact-form-family" value={form.name.family} onChange={(event) => updateNamePart("family", event.target.value)} />
										</div>
									</div>
									<div>
										<Button
											type="button"
											variant="ghost"
											size="sm"
											className="h-7 gap-1 px-0 text-xs text-fg-muted hover:text-fg"
											aria-expanded={showMoreNames}
											onClick={() => setShowMoreNames((open) => !open)}
										>
											{t("contacts.field.moreNames")}
											<ChevronDown size={14} className={showMoreNames ? "rotate-180 transition-transform" : "transition-transform"} aria-hidden="true" />
										</Button>
										{showMoreNames && (
											<div className="mt-3 grid gap-3 sm:grid-cols-2">
												<div className="space-y-1.5">
													<Label htmlFor="contact-form-prefix">{t("contacts.field.prefix")}</Label>
													<Input id="contact-form-prefix" value={form.name.prefix} onChange={(event) => updateNamePart("prefix", event.target.value)} />
												</div>
												<div className="space-y-1.5">
													<Label htmlFor="contact-form-additional">{t("contacts.field.additional")}</Label>
													<Input id="contact-form-additional" value={form.name.additional} onChange={(event) => updateNamePart("additional", event.target.value)} />
												</div>
												<div className="space-y-1.5">
													<Label htmlFor="contact-form-suffix">{t("contacts.field.suffix")}</Label>
													<Input id="contact-form-suffix" value={form.name.suffix} onChange={(event) => updateNamePart("suffix", event.target.value)} />
												</div>
												<div className="space-y-1.5">
													<Label htmlFor="contact-form-nickname">{t("contacts.field.nickname")}</Label>
													<Input id="contact-form-nickname" value={form.nickname} onChange={(event) => update("nickname", event.target.value)} />
												</div>
												<div className="space-y-1.5 sm:col-span-2">
													<Label htmlFor="contact-form-full">{t("contacts.field.displayName")}</Label>
													<Input id="contact-form-full" value={form.name.full} onChange={(event) => update("name", { ...form.name, full: event.target.value })} />
												</div>
											</div>
										)}
									</div>
								</div>
							)}

							{!delegate && (
								<>
									<div className="space-y-2.5">
										<div className="flex items-center justify-between gap-2">
											<h3 className="text-sm font-semibold text-fg">{t("contact.email")}</h3>
											<Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => update("emails", [...form.emails, ""])}>
												<Plus size={13} aria-hidden="true" />{t("contacts.addEmail")}
											</Button>
										</div>
										<div className="space-y-2">
											{form.emails.map((email, index) => (
												<div key={index} className="flex items-center gap-1.5">
													<Input
														id={index === 0 ? "contact-form-email" : undefined}
														type="text"
														inputMode="email"
														autoComplete="email"
														value={email}
														onChange={(event) => update("emails", form.emails.map((item, itemIndex) => (itemIndex === index ? event.target.value : item)))}
														aria-label={`${t("contact.email")} ${index + 1}`}
														placeholder={t("contacts.emailPlaceholder")}
													/>
													<Tooltip label={t("common.remove")}>
														<Button type="button" variant="ghost" size="icon" className="size-10 shrink-0" aria-label={t("common.remove")} onClick={() => update("emails", form.emails.filter((_, itemIndex) => itemIndex !== index))}>
															<X size={15} aria-hidden="true" />
														</Button>
													</Tooltip>
												</div>
											))}
										</div>
									</div>

									<div className="space-y-2.5">
										<div className="flex items-center justify-between gap-2">
											<h3 className="text-sm font-semibold text-fg">{t("contact.phones")}</h3>
											<Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => update("phones", [...form.phones, { kind: "mobile", value: "" }])}>
												<Plus size={13} aria-hidden="true" />{t("contacts.addPhone")}
											</Button>
										</div>
										<div className="space-y-2">
											{form.phones.map((phone, index) => (
												<div key={index} className="flex items-center gap-1.5">
													<Select
														value={phone.kind}
														onChange={(event) => update("phones", form.phones.map((item, itemIndex) => (itemIndex === index ? { ...item, kind: event.target.value } : item)))}
														aria-label={t("contact.phones")}
														containerClassName="w-36 shrink-0"
														className="min-h-10 py-2"
													>
														{PHONE_KINDS.map((kind) => <option key={kind} value={kind}>{t(phoneKindLabelKey(kind) as never)}</option>)}
													</Select>
													<Input
														type="tel"
														value={phone.value}
														onChange={(event) => update("phones", form.phones.map((item, itemIndex) => (itemIndex === index ? { ...item, value: event.target.value } : item)))}
														aria-label={`${t("contact.phones")} ${index + 1}`}
													/>
													<Tooltip label={t("common.remove")}>
														<Button type="button" variant="ghost" size="icon" className="size-10 shrink-0" aria-label={t("common.remove")} onClick={() => update("phones", form.phones.filter((_, itemIndex) => itemIndex !== index))}>
															<X size={15} aria-hidden="true" />
														</Button>
													</Tooltip>
												</div>
											))}
										</div>
									</div>

									<div className="space-y-2.5">
										<div className="flex items-center justify-between gap-2">
											<h3 className="text-sm font-semibold text-fg">{t("contact.addresses")}</h3>
											<Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => update("addresses", [...form.addresses, { kind: "home", value: "" }])}>
												<Plus size={13} aria-hidden="true" />{t("contacts.addAddress")}
											</Button>
										</div>
										<div className="space-y-2">
											{form.addresses.map((address, index) => (
												<div key={index} className="flex items-start gap-1.5">
													<Select
														value={address.kind}
														onChange={(event) => update("addresses", form.addresses.map((item, itemIndex) => (itemIndex === index ? { ...item, kind: event.target.value } : item)))}
														aria-label={t("contact.addresses")}
														containerClassName="w-36 shrink-0"
														className="min-h-10 py-2"
													>
														{ADDRESS_KINDS.map((kind) => <option key={kind} value={kind}>{t(phoneKindLabelKey(kind) as never)}</option>)}
													</Select>
													<Textarea
														rows={2}
														value={address.value}
														onChange={(event) => update("addresses", form.addresses.map((item, itemIndex) => (itemIndex === index ? { ...item, value: event.target.value } : item)))}
														aria-label={`${t("contact.addresses")} ${index + 1}`}
														className="min-h-10 leading-snug"
													/>
													<Tooltip label={t("common.remove")}>
														<Button type="button" variant="ghost" size="icon" className="size-10 shrink-0" aria-label={t("common.remove")} onClick={() => update("addresses", form.addresses.filter((_, itemIndex) => itemIndex !== index))}>
															<X size={15} aria-hidden="true" />
														</Button>
													</Tooltip>
												</div>
											))}
										</div>
									</div>

									<div className="grid gap-3 sm:grid-cols-2">
										<div className="space-y-1.5">
											<Label htmlFor="contact-form-org">{t("contact.organization")}</Label>
											<Input id="contact-form-org" value={form.organization} onChange={(event) => update("organization", event.target.value)} />
										</div>
										<div className="space-y-1.5">
											<Label htmlFor="contact-form-title">{t("contacts.field.title")}</Label>
											<Input id="contact-form-title" value={form.title} onChange={(event) => update("title", event.target.value)} />
										</div>
									</div>

									<div className="space-y-1.5">
										<Label htmlFor="contact-form-birthday">{t("contact.birthday")}</Label>
										<Input id="contact-form-birthday" value={form.birthday} onChange={(event) => update("birthday", event.target.value)} placeholder="1980-05-12" className="max-w-48" />
										<p className="text-xs text-fg-muted">{t("contacts.birthdayHint")}</p>
									</div>

									<div className="space-y-2.5">
										<div className="flex items-center justify-between gap-2">
											<h3 className="text-sm font-semibold text-fg">{t("contacts.field.websites")}</h3>
											<Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => update("websites", [...form.websites, ""])}>
												<Plus size={13} aria-hidden="true" />{t("contacts.addWebsite")}
											</Button>
										</div>
										<div className="space-y-2">
											{form.websites.map((website, index) => (
												<div key={index} className="flex items-center gap-1.5">
													<Input
														type="text"
														inputMode="url"
														value={website}
														onChange={(event) => update("websites", form.websites.map((item, itemIndex) => (itemIndex === index ? event.target.value : item)))}
														aria-label={`${t("contacts.field.websites")} ${index + 1}`}
														placeholder="https://example.com"
													/>
													<Tooltip label={t("common.remove")}>
														<Button type="button" variant="ghost" size="icon" className="size-10 shrink-0" aria-label={t("common.remove")} onClick={() => update("websites", form.websites.filter((_, itemIndex) => itemIndex !== index))}>
															<X size={15} aria-hidden="true" />
														</Button>
													</Tooltip>
												</div>
											))}
										</div>
									</div>

									<div className="space-y-1.5">
										<Label htmlFor="contact-form-note">{t("contact.note")}</Label>
										<Textarea id="contact-form-note" rows={4} value={form.note} onChange={(event) => update("note", event.target.value)} />
									</div>
								</>
							)}
						</fieldset>

						{delegate && (
							<p className="text-xs text-fg-muted">{editing ? t("contacts.delegateEditHint") : t("contacts.delegateNotice")}</p>
						)}
						{error && <Alert tone="danger" role="alert">{error}</Alert>}
						<div className="flex justify-end gap-2 border-t border-line-subtle pt-4">
							<Button type="button" variant="outline" onClick={() => void requestCancel()} disabled={saving}>{t("common.cancel")}</Button>
							{!conflict && (
								<Button type="submit" disabled={saving}>
									{saving ? t("common.saving") : t("common.save")}
								</Button>
							)}
						</div>
					</div>
				</form>
			</div>
		</div>
	);
}
