import React from "react";
import { flushSync } from "react-dom";
import { HelpCircle, X } from "lucide-react";

import type { TranslationKey } from "../../i18n";
import { DraftInput, DraftNumberInput } from "./DraftInput";
import { LinesTextarea } from "./LinesTextarea";
import { useModalLayer } from "./modalLayers";
import { Switch } from "./switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

export function Drawer({
  title,
  close,
  children,
  actions,
  contentClassName,
  subtitle,
  t,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
  actions?: React.ReactNode;
  contentClassName?: string;
  subtitle?: string;
  t: (key: TranslationKey) => string;
}) {
  // role="dialog" takes its name from the author, so the heading has to be linked explicitly:
  // an unassociated <h2> leaves the drawer announced as a bare dialog.
  const titleId = React.useId();
  const panelRef = React.useRef<HTMLElement>(null);
  const closeRef = React.useRef(close);
  closeRef.current = close;
  // Fields commit on blur, which Escape does not cause. Flushing it renders the committed value first,
  // so the `close` called below decides about the draft as it is on screen.
  function requestClose() {
    const active = document.activeElement;
    if (active instanceof HTMLElement && panelRef.current?.contains(active)) flushSync(() => active.blur());
    closeRef.current();
  }
  // Escape closes, matching the scrim and the header button. Nested popovers stopPropagation while they
  // are open and dialogs register above the drawer, so Escape dismisses the innermost first.
  useModalLayer("drawer", requestClose);
  return (
    <div className="drawer-layer" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <button className="drawer-scrim" aria-label={t("actions.close")} onClick={requestClose} type="button" />
      <section className="drawer-panel" ref={panelRef}>
        <header className="drawer-header">
          <div className="drawer-title-block">
            <h2 id={titleId}>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          {actions}
          <button className="icon-button" aria-label={t("actions.close")} title={t("actions.close")} onClick={requestClose} type="button">
            <X size={18} />
          </button>
        </header>
        <div className={contentClassName ?? "drawer-scroll"}>{children}</div>
      </section>
    </div>
  );
}

export function FormSection({
  children,
  description,
  title,
}: {
  children: React.ReactNode;
  description?: string;
  title: string;
}) {
  return (
    <section className="form-section wide">
      <header className="form-section-header">
        <h3>{title}</h3>
        {description && <p>{description}</p>}
      </header>
      <div className="form-grid two compact-section">{children}</div>
    </section>
  );
}

export function Field({
  children,
  error,
  help,
  label,
  wide = false,
}: {
  children: React.ReactNode;
  error?: string;
  help?: string;
  label: string;
  wide?: boolean;
}) {
  const labelId = React.useId();
  const generatedControlId = React.useId();
  const labelledControl = labelSingleNativeControl(children, labelId, generatedControlId);
  const labelContent = labelledControl.controlId
    ? <label htmlFor={labelledControl.controlId} id={labelId}>{label}</label>
    : <span id={labelId}>{label}</span>;
  const labelNode = (
    <span className="field-label">
      {labelContent}
      {help && <InfoTip text={help} />}
    </span>
  );
  const rootClassName = `field ${wide ? "wide" : ""}`;

  return (
    <div aria-labelledby={labelId} className={rootClassName} role="group">
      {labelNode}
      {labelledControl.children}
      {error && <span className="field-error">{error}</span>}
    </div>
  );
}

/** A switch laid out like an input, so a section of toggles keeps the same rows as its fields. */
export function SwitchField({
  checked,
  disabled = false,
  help,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  help?: string;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Field label={label} help={help}>
      <div className="switch-field-row">
        <Switch checked={checked} className="toggle-switch" disabled={disabled} onCheckedChange={onChange} />
      </div>
    </Field>
  );
}

export function NumberField({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <Field label={label}>
      <DraftNumberInput min={min} max={max} value={value} onCommit={onChange} />
    </Field>
  );
}

export function ToggleField({
  label,
  checked,
  disabled = false,
  help,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  help?: string;
  onChange: (checked: boolean) => void;
}) {
  const labelId = React.useId();

  return (
    <div className={`toggle-field ${disabled ? "disabled" : ""}`}>
      <span id={labelId}>
        {label}
        {help && <InfoTip text={help} />}
      </span>
      <Switch aria-labelledby={labelId} checked={checked} className="toggle-switch" disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}

export function InfoTip({ text }: { text: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button className="info-tip" aria-label={text} onClick={(event) => event.preventDefault()} type="button">
          <HelpCircle size={14} aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipContent>{text}</TooltipContent>
    </Tooltip>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className={disabled ? "segmented disabled" : "segmented"} role="group">
      {options.map((option) => (
        <button
          aria-pressed={option.value === value}
          className={option.value === value ? "active" : ""}
          disabled={disabled}
          key={option.value}
          onClick={() => onChange(option.value)}
          type="button"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** A two-state segmented control for booleans, so toggle rows can match the tab-style controls around them. */
export function BooleanSegmented({
  value,
  onChange,
  disabled = false,
  onLabel,
  offLabel,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  onLabel: string;
  offLabel: string;
}) {
  return (
    <Segmented
      disabled={disabled}
      value={value ? "on" : "off"}
      options={[
        { value: "on", label: onLabel },
        { value: "off", label: offLabel },
      ]}
      onChange={(next) => onChange(next === "on")}
    />
  );
}

/** Elements that are, or pass their props on to, exactly one native control. */
const LABELLED_CONTROLS = new Set<unknown>(["input", "select", "textarea", DraftInput, DraftNumberInput, LinesTextarea]);

function labelSingleNativeControl(
  children: React.ReactNode,
  labelId: string,
  generatedControlId: string,
): { children: React.ReactNode; controlId?: string } {
  if (!React.isValidElement(children)) return { children };
  if (!LABELLED_CONTROLS.has(children.type)) return { children };
  const child = children as React.ReactElement<Record<string, unknown>>;
  const props = child.props as {
    "aria-label"?: string;
    "aria-labelledby"?: string;
    id?: unknown;
  };
  const existingId = typeof props.id === "string" ? props.id.trim() : "";
  const controlId = existingId || generatedControlId;
  const labelledProps: Record<string, string> = {};
  if (!existingId) labelledProps.id = controlId;
  if (!props["aria-label"] && !props["aria-labelledby"]) labelledProps["aria-labelledby"] = labelId;
  return {
    children: Object.keys(labelledProps).length > 0 ? React.cloneElement(child, labelledProps) : children,
    controlId,
  };
}
