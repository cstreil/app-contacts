"use client";

import { useState } from "react";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@mailflare/plugin-sdk/host/design-system";
import type { ContactDetail } from "./contacts-book-types";
import { deleteContactLegacy, deletePerson } from "./contacts-book-api";

export function ContactDeleteDialog({
  mailboxId,
  detail,
  delegate,
  onClose,
  onDeleted,
}: {
  mailboxId: string;
  detail: ContactDetail;
  delegate: boolean;
  onClose: () => void;
  onDeleted: (detail: ContactDetail) => void;
}) {
  const { t } = useLanguage();
  const [alsoFromMail, setAlsoFromMail] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasCard = detail.hasCard && !delegate;

  async function confirm() {
    setDeleting(true);
    setError(null);
    try {
      if (delegate) {
        await deleteContactLegacy(mailboxId, detail.primaryEmail);
      } else {
        const result = await deletePerson({ mailboxId, id: detail.id, alsoFromMail: hasCard && alsoFromMail });
        if (!result.ok) throw new Error(result.error);
      }
      onDeleted(detail);
    } catch {
      setError(t("contacts.deleteFailed"));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !deleting) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("contacts.deleteTitle")}</DialogTitle>
          <DialogDescription>
            {hasCard
              ? t("contacts.deleteCardDescription", { name: detail.name })
              : t("contacts.deleteDescription", { name: detail.name })}
          </DialogDescription>
        </DialogHeader>
        {hasCard && (
          <label className="flex cursor-pointer items-start gap-2.5 rounded-row border border-line-subtle p-3 text-sm text-fg">
            <Checkbox checked={alsoFromMail} onChange={(event) => setAlsoFromMail(event.target.checked)} disabled={deleting} className="mt-0.5" />
            <span className="min-w-0 font-medium">{t("contacts.deleteAlsoFromMail")}</span>
          </label>
        )}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex justify-end gap-2 border-t border-line-subtle pt-4">
          <Button type="button" variant="outline" onClick={onClose} disabled={deleting}>{t("common.cancel")}</Button>
          <Button type="button" variant="destructive" onClick={() => void confirm()} disabled={deleting}>
            {deleting ? t("contacts.deleting") : t("common.delete")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
