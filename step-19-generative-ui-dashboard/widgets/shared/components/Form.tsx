import type { ReactNode } from "react";

// Form parts: a labelled field, a warning notice, and the footer with the
// running total and the one button that saves.
//
// The rule every form in this library follows: the save button is a plain
// button that calls the form's own submit function. A host that sandboxes the
// iframe without "allow-forms" silently blocks native form submission, so a
// <form onSubmit> would never fire there. Wrap fields in <form> for structure
// and prevent its default submit.

/** A label above one control. The label text is the control's accessible name. */
export function Field({
  label,
  hideLabel,
  grow,
  className,
  children,
}: {
  label: string;
  /** Keep the label for screen readers only (repeated rows after the first). */
  hideLabel?: boolean;
  /** Take the remaining width in a FieldRow. */
  grow?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={["sr-field", grow ? "grow" : "", className].filter(Boolean).join(" ")}>
      <span className={hideLabel ? "visually-hidden" : undefined}>{label}</span>
      {children}
    </label>
  );
}

/** Fields side by side, wrapping on narrow hosts. */
export function FieldRow({ children }: { children: ReactNode }) {
  return <div className="sr-field-row">{children}</div>;
}

/** A warning above the form: something the model passed that couldn't be used. */
export function Notice({ children }: { children: ReactNode }) {
  return <p className="sr-notice">{children}</p>;
}

/**
 * The bottom of a form: what will be saved (a total) on the left, the save
 * button on the right, and the reason it can't be pressed yet, or the
 * server's error, read out as they change.
 */
export function FormFooter({
  summary,
  action,
  onAction,
  disabled,
  busy,
  busyText = "Saving…",
  hint,
  hintId,
  error,
}: {
  summary: ReactNode;
  action: string;
  onAction: () => void;
  disabled?: boolean;
  busy?: boolean;
  busyText?: string;
  /** Why the button is disabled, in a sentence. */
  hint?: string | null;
  /** The id the button's aria-describedby points at while there's a hint. */
  hintId: string;
  error?: string | null;
}) {
  return (
    <>
      <div className="sr-form-foot">
        <div>{summary}</div>
        <button type="button" onClick={onAction} className="sr-button sr-button--primary" disabled={disabled} aria-describedby={hint ? hintId : undefined}>
          {busy ? busyText : action}
        </button>
      </div>
      <div aria-live="polite">
        {hint ? (
          <p className="sr-muted" id={hintId}>
            {hint}
          </p>
        ) : null}
        {error ? (
          <p className="sr-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </>
  );
}
