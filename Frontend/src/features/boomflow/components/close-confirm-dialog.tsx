import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useAppStore } from "@/features/boomflow/store";

type CloseChoice = "tray" | "quit";

export function CloseConfirmDialog() {
  const { t } = useTranslation(["header-footer", "common"]);
  const open = useAppStore((s) => s.closeConfirmOpen);
  const setCloseConfirmOpen = useAppStore((s) => s.setCloseConfirmOpen);
  const confirmCloseAction = useAppStore((s) => s.confirmCloseAction);

  const [choice, setChoice] = useState<CloseChoice>("tray");
  const [remember, setRemember] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setChoice("tray");
      setRemember(false);
      setSubmitting(false);
    }
  }, [open]);

  async function handleConfirm() {
    if (submitting) return;
    setSubmitting(true);
    try {
      await confirmCloseAction(choice, remember);
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void handleConfirm();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) {
          setCloseConfirmOpen(nextOpen);
        }
      }}
    >
      <DialogContent className="w-[calc(100vw-2rem)] max-w-[360px]">
        <DialogHeader>
          <DialogTitle>{t("closeConfirmTitle")}</DialogTitle>
          <DialogDescription>{t("closeConfirmDesc")}</DialogDescription>
        </DialogHeader>

        <form className="contents" onSubmit={handleSubmit}>
          <FieldGroup>
            <RadioGroup
              value={choice}
              onValueChange={(value) => setChoice(value === "quit" ? "quit" : "tray")}
              disabled={submitting}
            >
              <FieldLabel htmlFor="close-choice-tray">
                <Field orientation="horizontal">
                  <FieldContent>
                    <FieldTitle>{t("closeConfirmTrayTitle")}</FieldTitle>
                    <FieldDescription>{t("closeConfirmTrayDesc")}</FieldDescription>
                  </FieldContent>
                  <RadioGroupItem value="tray" id="close-choice-tray" />
                </Field>
              </FieldLabel>

              <FieldLabel htmlFor="close-choice-quit">
                <Field orientation="horizontal">
                  <FieldContent>
                    <FieldTitle>{t("closeConfirmQuitTitle")}</FieldTitle>
                    <FieldDescription>{t("closeConfirmQuitDesc")}</FieldDescription>
                  </FieldContent>
                  <RadioGroupItem value="quit" id="close-choice-quit" />
                </Field>
              </FieldLabel>
            </RadioGroup>

            <Field orientation="horizontal">
              <Checkbox
                id="close-confirm-remember"
                checked={remember}
                onCheckedChange={(checked) => setRemember(checked === true)}
                disabled={submitting}
              />
              <FieldContent>
                <FieldLabel htmlFor="close-confirm-remember">
                  {t("closeConfirmRemember")}
                </FieldLabel>
                <FieldDescription>{t("closeConfirmRememberDesc")}</FieldDescription>
              </FieldContent>
            </Field>
          </FieldGroup>

          <DialogFooter className="grid grid-cols-2 sm:flex sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              onClick={() => setCloseConfirmOpen(false)}
              disabled={submitting}
            >
              {t("common:cancel")}
            </Button>
            <Button
              type="submit"
              variant={choice === "quit" ? "destructive" : "default"}
              disabled={submitting}
            >
              {choice === "tray"
                ? t("closeConfirmTrayAction")
                : t("closeConfirmQuitAction")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
