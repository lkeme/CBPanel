import { useState } from "react";
import type React from "react";
import { X } from "lucide-react";

import type { TranslationKey } from "../../i18n";
import { useExtensionAcquisitionDialogFocus } from "../registry/extensionAcquisitionDialogFocus";

export function DialogShell({
  actions,
  bodyClassName,
  children,
  close,
  closeDisabled = false,
  description,
  dirty = false,
  labelledBy,
  panelClassName = "",
  showCloseButton = false,
  t,
  title,
  asForm = false,
  onSubmit,
}: {
  actions?: React.ReactNode;
  bodyClassName?: string;
  children: React.ReactNode;
  close: () => void;
  closeDisabled?: boolean;
  description?: React.ReactNode;
  /** The form holds input that closing loses. Escape is pressed too easily for that, so it asks first. */
  dirty?: boolean;
  labelledBy: string;
  panelClassName?: string;
  showCloseButton?: boolean;
  t: (key: TranslationKey) => string;
  title: React.ReactNode;
  asForm?: boolean;
  onSubmit?: React.FormEventHandler<HTMLFormElement>;
}) {
  const [askingDiscard, setAskingDiscard] = useState(false);
  const { handleKeyDown, layerRef, panelRef } = useExtensionAcquisitionDialogFocus({
    closeDisabled,
    onClose: dirty ? () => setAskingDiscard(true) : close,
  });
  const panelClasses = `modal-panel ${panelClassName}`.trim();
  const bodyClasses = bodyClassName ?? "modal-body";
  const panel = (
    <>
      <header className={`modal-header ${showCloseButton ? "with-close" : ""}`}>
        <div className="modal-title-block">
          <h2 id={labelledBy}>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        {showCloseButton && (
          <button
            className="icon-button modal-close-button"
            disabled={closeDisabled}
            aria-label={t("actions.close")}
            title={t("actions.close")}
            onClick={closeDisabled ? undefined : close}
            type="button"
          >
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </header>
      <div className={bodyClasses}>{children}</div>
      {actions && <footer className="modal-footer">{actions}</footer>}
    </>
  );

  return (
    <>
      <div className="modal-layer" role="dialog" aria-modal="true" aria-labelledby={labelledBy} onKeyDown={handleKeyDown} ref={layerRef}>
        <button className="modal-scrim" aria-label={t("actions.close")} onClick={closeDisabled ? undefined : close} type="button" />
        {asForm ? (
          <form className={panelClasses} onSubmit={onSubmit} ref={(node) => { panelRef.current = node; }} tabIndex={-1}>
            {panel}
          </form>
        ) : (
          <section className={panelClasses} ref={panelRef} tabIndex={-1}>{panel}</section>
        )}
      </div>
      {askingDiscard && (
        <DialogShell
          actions={
            <>
              <button className="command subtle" onClick={() => setAskingDiscard(false)} type="button">
                {t("confirm.discardNewProfileKeep")}
              </button>
              <button className="command danger" onClick={close} type="button">
                {t("confirm.discardNewProfileConfirm")}
              </button>
            </>
          }
          close={() => setAskingDiscard(false)}
          labelledBy={`${labelledBy}-discard`}
          panelClassName="confirm-panel"
          t={t}
          title={t("confirm.discardInputTitle")}
        >
          <p>{t("confirm.discardInputBody")}</p>
        </DialogShell>
      )}
    </>
  );
}
