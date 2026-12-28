import {
  cloneElement, forwardRef, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState,
  type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactElement, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes,
} from 'react';
import { Link } from 'react-router';
import { errorMessage } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { cn } from '../lib/cn';
import { Icon, type IconName } from './icons';
import { useToast } from './toast';

/**
 * GitVault's UI primitives: Tailwind only, no component library.
 * Every colour comes from the semantic tokens in index.css, so light and dark themes stay in step.
 */
export { cn };

/* ------------------------------------------------------------------ buttons */

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-ghost';
const VARIANTS: Record<Variant, string> = {
  primary: 'bg-accent text-accent-fg shadow-[inset_0_1px_0_rgb(255_255_255/0.2),0_1px_2px_rgb(0_0_0/0.1),0_6px_16px_-6px_color-mix(in_srgb,var(--accent)_70%,transparent)] hover:bg-accent-hover',
  secondary: 'border border-line-strong bg-surface text-fg shadow-sm backdrop-blur-md hover:bg-[color-mix(in_srgb,var(--surface)_60%,var(--hover-strong))] hover:border-[color-mix(in_srgb,var(--line-strong)_60%,var(--fg))]',
  ghost: 'text-muted hover:bg-hover-strong hover:text-fg',
  danger: 'bg-[#c45151] text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_1px_2px_rgb(0_0_0/0.1),0_6px_16px_-6px_rgb(196_81_81/0.6)] hover:bg-[#ad4444]',
  'danger-ghost': 'text-danger-text hover:bg-danger-soft',
};
const SIZES = { sm: 'h-8 px-2.5 text-[13px] gap-1.5 touch:h-10 touch:px-3.5 touch:text-sm', md: 'h-9 px-3.5 text-sm gap-2 touch:h-11', lg: 'h-10 px-4 text-sm gap-2 touch:h-12 touch:text-base' } as const;

export function buttonClass(variant: Variant = 'primary', size: keyof typeof SIZES = 'md', className?: string): string {
  return cn(
    'press inline-flex shrink-0 cursor-pointer select-none items-center justify-center whitespace-nowrap rounded-lg font-semibold tracking-[-0.005em]',
    'disabled:cursor-not-allowed disabled:opacity-55 disabled:shadow-none',
    SIZES[size], VARIANTS[variant], className,
  );
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: keyof typeof SIZES;
  loading?: boolean;
}

/** While `loading`, the button is disabled (no duplicate submits) and shows a spinner in place of its icon. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'primary', size = 'md', loading, disabled, className, children, type = 'button', ...rest }, ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={buttonClass(variant, size, className)}
      {...rest}
    >
      {loading && <Spinner className="h-3.5 w-3.5" />}
      {children}
    </button>
  );
});

/** A router link that looks like a button (for navigation, never nest a <button> in a link). */
export function LinkButton({ to, variant = 'primary', size = 'md', className, children }: { to: string; variant?: Variant; size?: keyof typeof SIZES; className?: string; children: ReactNode }) {
  return <Link to={to} className={buttonClass(variant, size, className)}>{children}</Link>;
}

/** Square icon-only button. `label` becomes the accessible name and the hover tooltip. */
export const IconButton = forwardRef<HTMLButtonElement, Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & { icon: IconName; label: string; size?: 'sm' | 'md'; tone?: 'default' | 'danger' }>(
  function IconButton({ icon, label, size = 'md', tone = 'default', className, type = 'button', ...rest }, ref) {
    return (
      <button
        ref={ref}
        type={type}
        aria-label={label}
        title={label}
        className={cn(
          'inline-flex shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40',
          size === 'sm' ? 'h-8 w-8 touch:h-10 touch:w-10' : 'h-9 w-9 touch:h-11 touch:w-11',
          tone === 'danger' ? 'hover:bg-danger-soft hover:text-danger-text' : 'hover:bg-hover-strong hover:text-fg',
          className,
        )}
        {...rest}
      >
        <Icon name={icon} className="h-4 w-4" />
      </button>
    );
  },
);

/* ------------------------------------------------------------------- inputs */

const inputBase = cn(
  'rounded-lg border border-line-strong bg-surface px-3 text-base text-fg shadow-sm transition-[border-color,box-shadow] duration-150 sm:text-sm touch:text-base',
  'placeholder:text-subtle hover:border-[color-mix(in_srgb,var(--line-strong)_65%,var(--fg))]',
  'focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent/20 focus-visible:outline-none',
  'disabled:cursor-not-allowed disabled:bg-sunken disabled:text-muted',
  'aria-invalid:border-danger aria-invalid:focus:ring-danger/20',
);

/** Full width unless the caller sets its own width. */
const width = (className?: string) => (/(^|\s)(w-|max-w-|flex-1)/.test(className ?? '') ? '' : 'w-full');

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  // Paths, URLs, branch names and searches: phone keyboards must not capitalise or "correct" them.
  const literal = rest.type === 'search' || /(^|\s)font-mono(\s|$)/.test(className ?? '');
  return <input ref={ref} {...(literal ? { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false } : {})} className={cn(inputBase, width(className), 'h-9 touch:h-11', className)} {...rest} />;
});
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...rest }, ref) {
  return <textarea ref={ref} className={cn(inputBase, width(className), 'py-2 leading-relaxed', className)} {...rest} />;
});
/** Native select (keyboard and screen-reader friendly) with a consistent chevron. */
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select({ className, children, ...rest }, ref) {
  return (
    <span className={cn('relative inline-flex', width(className), className?.match(/(^|\s)(w-\S+|max-w-\S+)/g)?.join(' '))}>
      <select ref={ref} className={cn(inputBase, 'h-9 w-full cursor-pointer appearance-none pr-8 touch:h-11', className?.replace(/(^|\s)(w-\S+|max-w-\S+)/g, ''))} {...rest}>{children}</select>
      <Icon name="chevronDown" className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
    </span>
  );
});

/**
 * Label + control + hint or error. When the child control's id matches `htmlFor`, it is wired
 * to the hint/error with aria-describedby and marked aria-invalid on error.
 */
export function Field({ label, htmlFor, error, hint, optional, children, className }: {
  label: ReactNode; htmlFor?: string; error?: string | undefined; hint?: ReactNode; optional?: boolean; children: ReactNode; className?: string;
}) {
  const msgId = htmlFor ? `${htmlFor}-msg` : undefined;
  const control = htmlFor && isValidElement(children) && (children.props as { id?: string }).id === htmlFor
    ? cloneElement(children as ReactElement<Record<string, unknown>>, {
      'aria-describedby': error || hint ? msgId : undefined,
      'aria-invalid': error ? true : (children.props as Record<string, unknown>)['aria-invalid'],
    })
    : children;
  return (
    <div className={cn('space-y-1.5', className)}>
      <label htmlFor={htmlFor} className="flex items-baseline gap-1.5 text-[13px] font-medium text-fg">
        {label}{optional && <span className="text-xs font-normal text-muted">(optional)</span>}
      </label>
      {control}
      {error
        ? <p id={msgId} className="flex items-start gap-1.5 text-[13px] text-danger-text" role="alert"><Icon name="alert" className="mt-0.5 h-3.5 w-3.5 shrink-0" />{error}</p>
        : hint ? <p id={msgId} className="text-xs leading-relaxed text-muted">{hint}</p> : null}
    </div>
  );
}

/** Checkbox or radio with a label and an optional description underneath. */
export function Check({ type = 'checkbox', checked, onChange, label, description, disabled, name }: {
  type?: 'checkbox' | 'radio'; checked: boolean; onChange: (checked: boolean) => void; label: ReactNode; description?: ReactNode; disabled?: boolean; name?: string;
}) {
  return (
    <label className={cn('flex cursor-pointer items-start gap-2.5 text-sm touch:gap-3 touch:py-2.5', disabled && 'cursor-not-allowed opacity-60')}>
      <input type={type} name={name} className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer touch:mt-0 touch:h-5 touch:w-5" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0">
        <span className="text-fg">{label}</span>
        {description && <span className="mt-0.5 block text-[13px] leading-relaxed text-muted">{description}</span>}
      </span>
    </label>
  );
}

/** Selectable card (radio semantics) for choices that need a sentence of explanation. */
export function ChoiceCard({ checked, onChange, title, children, name, icon }: { checked: boolean; onChange: () => void; title: ReactNode; children?: ReactNode; name: string; icon?: IconName }) {
  return (
    <label className={cn(
      'flex cursor-pointer gap-3 rounded-xl border p-3.5 text-sm transition-[background-color,border-color,box-shadow] duration-200',
      checked ? 'border-accent bg-accent-soft shadow-[0_0_0_3px_color-mix(in_srgb,var(--accent)_14%,transparent)]' : 'border-line bg-surface hover:border-line-strong',
    )}>
      <input type="radio" name={name} className="mt-0.5 h-4 w-4 shrink-0 touch:mt-0 touch:h-5 touch:w-5" checked={checked} onChange={onChange} />
      {icon && <Icon name={icon} className="mt-0.5 h-4 w-4 shrink-0 text-muted" />}
      <span className="min-w-0">
        <span className="font-semibold text-fg">{title}</span>
        {children && <span className="mt-0.5 block text-[13px] leading-relaxed text-muted">{children}</span>}
      </span>
    </label>
  );
}

/* ----------------------------------------------------------------- surfaces */

/** Glass content panel. `flush` removes the body padding (tables run edge to edge). */
export function Card({ title, description, actions, children, className, flush, footer, id }: {
  title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; flush?: boolean; footer?: ReactNode; id?: string;
}) {
  return (
    <section id={id} className={cn('glass animate-rise-in min-w-0 rounded-card', className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-3.5 sm:px-5">
          <div className="min-w-0">
            {title && <h2 className="text-[15px] font-semibold leading-6 tracking-[-0.012em] text-fg">{title}</h2>}
            {description && <p className="mt-0.5 text-[13px] text-muted">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2 max-sm:has-[input]:w-full">{actions}</div>}
        </header>
      )}
      <div className={flush ? '' : 'p-4 sm:p-5'}>{children}</div>
      {footer && <footer className="flex flex-wrap items-center justify-end gap-2 rounded-b-card border-t border-line bg-elevated px-4 py-3 sm:px-5">{footer}</footer>}
    </section>
  );
}

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';
export const TONE_SOFT: Record<Tone, string> = {
  neutral: 'bg-sunken text-muted',
  accent: 'bg-accent-soft text-accent-text',
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  danger: 'bg-danger-soft text-danger-text',
  info: 'bg-info-soft text-info',
};

export function Badge({ tone = 'neutral', children, icon, title, className }: { tone?: Tone; children: ReactNode; icon?: IconName | ReactNode; title?: string; className?: string }) {
  return (
    <span title={title} className={cn('inline-flex h-[22px] max-w-full items-center gap-1 whitespace-nowrap rounded-[7px] px-2 text-xs font-medium', TONE_SOFT[tone], className)}>
      {typeof icon === 'string' ? <Icon name={icon as IconName} className="h-3.5 w-3.5 shrink-0" /> : icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

const ALERT: Record<'info' | 'warn' | 'error' | 'success', { box: string; icon: IconName; iconClass: string }> = {
  info: { box: 'border-[color-mix(in_srgb,var(--info)_25%,transparent)] bg-info-soft', icon: 'info', iconClass: 'text-info' },
  warn: { box: 'border-[color-mix(in_srgb,var(--warning)_28%,transparent)] bg-warning-soft', icon: 'alert', iconClass: 'text-warning' },
  error: { box: 'border-[color-mix(in_srgb,var(--danger)_28%,transparent)] bg-danger-soft', icon: 'xCircle', iconClass: 'text-danger-text' },
  success: { box: 'border-[color-mix(in_srgb,var(--success)_28%,transparent)] bg-success-soft', icon: 'checkCircle', iconClass: 'text-success' },
};
export function Alert({ kind = 'info', title, children, action }: { kind?: keyof typeof ALERT; title?: ReactNode; children?: ReactNode; action?: ReactNode }) {
  const a = ALERT[kind];
  return (
    <div className={cn('flex gap-3 rounded-xl border px-3.5 py-3 text-sm text-fg backdrop-blur-md', a.box)} role={kind === 'error' ? 'alert' : 'status'}>
      <Icon name={a.icon} className={cn('mt-0.5 h-4 w-4 shrink-0', a.iconClass)} />
      <div className="min-w-0 flex-1 leading-relaxed">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className={cn('break-words', title ? 'mt-0.5 text-[13px]' : '')}>{children}</div>}
      </div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  );
}

/* ------------------------------------------------------- loading and empty */

export function Spinner({ className }: { className?: string }) {
  return (
    <svg className={cn('animate-spin', className ?? 'h-4 w-4')} viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="9.5" stroke="currentColor" strokeOpacity=".22" strokeWidth="3" />
      <path d="M21.5 12A9.5 9.5 0 0 0 12 2.5" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function Loading({ label = 'Loading…', className }: { label?: string; className?: string }) {
  return <div className={cn('flex items-center gap-2.5 py-8 text-sm text-muted', className)} role="status"><Spinner className="h-4 w-4 text-accent" /> {label}</div>;
}

/** Placeholder rows shown while a table or list loads (keeps the layout from jumping). */
export function SkeletonRows({ rows = 4, label = 'Loading…' }: { rows?: number; label?: string }) {
  return (
    <div className="divide-y divide-line" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 px-4 py-3.5 sm:px-5">
          <div className="skeleton h-3.5 w-1/4 rounded" />
          <div className="skeleton h-3.5 w-1/3 rounded" />
          <div className="skeleton ml-auto h-5 w-16 rounded-md" />
        </div>
      ))}
    </div>
  );
}

export function Empty({ title, children, icon = 'circleDashed', action, compact }: { title: string; children?: ReactNode; icon?: IconName; action?: ReactNode; compact?: boolean }) {
  return (
    <div className={cn('flex flex-col items-center px-6 text-center', compact ? 'py-8' : 'py-12')}>
      <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-line bg-accent-soft text-accent-text"><Icon name={icon} className="h-5 w-5" /></span>
      <p className="mt-3.5 text-[15px] font-semibold tracking-[-0.01em] text-fg">{title}</p>
      {children && <div className="mt-1 max-w-md text-[13px] leading-relaxed text-muted">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** A failed request, with a retry button. */
export function ErrorState({ title = 'Could not load this', error, onRetry, retrying }: { title?: string; error: unknown; onRetry?: () => void; retrying?: boolean }) {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center" role="alert">
      <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-danger-soft text-danger-text"><Icon name="xCircle" className="h-5 w-5" /></span>
      <p className="mt-3.5 text-[15px] font-semibold tracking-[-0.01em] text-fg">{title}</p>
      <p className="mt-1 max-w-md text-[13px] text-muted">{errorMessage(error)}</p>
      {onRetry && <Button variant="secondary" size="sm" className="mt-4" loading={retrying} onClick={onRetry}><Icon name="refresh" className="h-3.5 w-3.5" />Try again</Button>}
    </div>
  );
}

/* ------------------------------------------------------------------- modals */

const MODAL_WIDTH = { sm: 'sm:max-w-[380px]', md: 'sm:max-w-[520px]', lg: 'sm:max-w-[720px]', xl: 'sm:max-w-[900px]' } as const;

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof MODAL_WIDTH;
  /** Close on a backdrop click. Off for destructive confirmations. Escape and the close button always work. */
  dismissible?: boolean;
  /** An operation is running: nothing closes the dialog until it finishes. */
  busy?: boolean;
  /** Unsaved input: closing asks "Discard changes?" first. */
  dirty?: boolean;
}

/**
 * Modal built on the native <dialog> with showModal(): it renders in the browser's top layer (above
 * every z-index), makes the page behind it inert (focus trap, no background interaction), closes on
 * Escape, and is announced as a dialog. On top of that: sizes, a scrollable body with a footer that
 * stays visible, backdrop-click handling, a busy lock, an unsaved-changes guard, page scroll lock
 * (index.css) and focus restoration to the control that opened it.
 */
export function Modal({ open, onClose, title, description, children, footer, size = 'md', dismissible = true, busy = false, dirty = false }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const pressedBackdrop = useRef(false);
  const [askDiscard, setAskDiscard] = useState(false);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descId = useId();
  const state = useRef({ open, busy, dirty });
  state.current = { open, busy, dirty };

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      d.showModal();
    }
    if (!open && d.open) d.close();
    if (!open) setAskDiscard(false);
  }, [open]);

  // Give focus back to whatever opened the dialog, also when the dialog unmounts while open.
  useEffect(() => {
    if (!open) return;
    return () => {
      const el = opener.current;
      if (el?.isConnected) setTimeout(() => el.focus({ preventScroll: true }), 0);
    };
  }, [open]);

  useEffect(() => { if (!dirty) setAskDiscard(false); }, [dirty]);
  useEffect(() => { if (askDiscard) keepEditing.current?.focus(); }, [askDiscard]);

  const requestClose = () => {
    if (busy) return;
    if (dirty) { setAskDiscard(true); return; }
    onClose();
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onCancel={(e) => { e.preventDefault(); requestClose(); }}
      onClose={() => {
        // The browser can force-close (e.g. Escape pressed twice). Re-open if that would lose work.
        // The close event is queued: ignore it if we closed the dialog ourselves or it has been reopened since.
        const s = state.current;
        if (!s.open || ref.current?.open) return;
        if (s.busy || s.dirty) { ref.current?.showModal(); if (s.dirty && !s.busy) setAskDiscard(true); return; }
        onClose();
      }}
      onMouseDown={(e) => { pressedBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (dismissible && pressedBackdrop.current && e.target === e.currentTarget) requestClose(); pressedBackdrop.current = false; }}
      className="m-0 h-dvh max-h-none w-screen max-w-none items-center justify-center overflow-hidden bg-transparent p-0 text-fg open:flex max-sm:items-end sm:p-6"
    >
      {open && (
        <div className={cn(
          'glass-strong animate-modal-in flex max-h-[85vh] w-full flex-col overflow-hidden rounded-modal max-sm:max-h-[92dvh] max-sm:rounded-b-none',
          MODAL_WIDTH[size],
          (size === 'lg' || size === 'xl') && 'max-sm:h-[92dvh]',
        )}>
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-line px-5 py-4 sm:px-6 sm:py-4.5">
            <div className="min-w-0">
              <h2 id={titleId} className="text-[17px] font-semibold leading-6 tracking-[-0.018em] text-fg">{title}</h2>
              {description && <p id={descId} className="mt-0.5 text-[13px] leading-relaxed text-muted">{description}</p>}
            </div>
            <IconButton icon="close" label="Close dialog" size="sm" className="-mr-1.5 -mt-1" disabled={busy} onClick={requestClose} />
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6">{children}</div>
          {askDiscard ? (
            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line bg-warning-soft px-5 py-3.5 sm:px-6 max-sm:pb-[max(0.875rem,env(safe-area-inset-bottom))]" role="alertdialog" aria-label="Discard unsaved changes?">
              <p className="flex items-center gap-2 text-sm font-medium text-fg"><Icon name="alert" className="h-4 w-4 text-warning" />Discard your unsaved changes?</p>
              <div className="flex gap-2 max-sm:w-full max-sm:[&>*]:flex-1">
                <Button ref={keepEditing} variant="secondary" size="sm" onClick={() => setAskDiscard(false)}>Keep editing</Button>
                <Button variant="danger" size="sm" onClick={() => { setAskDiscard(false); onClose(); }}>Discard</Button>
              </div>
            </footer>
          ) : footer && (
            <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line bg-elevated px-5 py-3.5 sm:px-6 max-sm:[&>button]:flex-1 max-sm:pb-[max(0.875rem,env(safe-area-inset-bottom))]">{footer}</footer>
          )}
        </div>
      )}
    </dialog>
  );
}

/**
 * Yes/no confirmation. The action runs inside the dialog: the confirm button shows progress,
 * the dialog can't be dismissed meanwhile, and a failure is shown in place (nothing closes on error).
 */
export function ConfirmDialog({ open, onClose, title, children, confirmLabel, tone = 'danger', onConfirm, icon }: {
  open: boolean; onClose: () => void; title: string; children: ReactNode; confirmLabel: string; tone?: 'danger' | 'primary'; onConfirm: () => Promise<unknown> | void; icon?: IconName;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (open) setError(null); }, [open]);
  const run = async () => {
    setBusy(true); setError(null);
    try { await onConfirm(); onClose(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <Modal open={open} onClose={onClose} title={title} size="sm" dismissible={false} busy={busy}
      footer={<>
        <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant={tone === 'danger' ? 'danger' : 'primary'} loading={busy} onClick={() => void run()}>{icon && !busy && <Icon name={icon} className="h-4 w-4" />}{confirmLabel}</Button>
      </>}>
      <div className="space-y-3 text-sm leading-relaxed text-fg">
        {error && <Alert kind="error">{error}</Alert>}
        {children}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------ text helpers */

export function CopyButton({ text, label = 'Copy', iconOnly, className }: { text: string; label?: string; iconOnly?: boolean; className?: string }) {
  const [done, setDone] = useState(false);
  const toast = useToast();
  const copy = () => {
    copyText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }, () => toast.error('Could not copy. Select the text and copy it manually.'));
  };
  if (iconOnly) {
    return (
      <button type="button" onClick={copy} aria-label={label} title={done ? 'Copied' : label}
        className={cn('tap inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted transition-[color,background-color,opacity] hover:bg-hover-strong hover:text-fg', done && 'text-success', className)}>
        <Icon name={done ? 'check' : 'copy'} className="h-3.5 w-3.5" />
        <span className="sr-only" aria-live="polite">{done ? 'Copied' : ''}</span>
      </button>
    );
  }
  return (
    <Button variant="ghost" size="sm" onClick={copy} className={className}>
      <Icon name={done ? 'check' : 'copy'} className="h-3.5 w-3.5" />
      <span aria-live="polite">{done ? 'Copied' : label}</span>
    </Button>
  );
}

/**
 * A path, URL or branch in monospace that never widens its container: it truncates with an ellipsis,
 * shows the full value on hover (title) and offers a copy button.
 */
export function PathText({ value, label = 'path', copy = true, className, strong }: { value: string; label?: string; copy?: boolean; className?: string; strong?: boolean }) {
  return (
    <span className={cn('group/path flex min-w-0 max-w-full items-center gap-0.5', className)}>
      <span className={cn('min-w-0 truncate font-mono text-[12.5px]', strong ? 'text-fg' : 'text-muted')} title={value}>{value}</span>
      {copy && (
        <CopyButton text={value} iconOnly label={`Copy ${label}`}
          className="opacity-0 focus-visible:opacity-100 group-hover/path:opacity-100 [@media(hover:none)]:opacity-100" />
      )}
    </span>
  );
}

export function CodeBlock({ code }: { code: string }) {
  return (
    <div className="relative overflow-hidden rounded-xl border border-line bg-log-bg">
      <pre className="overflow-x-auto px-4 py-3 pr-12 font-mono text-[12.5px] leading-relaxed text-log-fg">{code}</pre>
      <div className="absolute right-1.5 top-1.5"><CopyButton text={code} iconOnly label="Copy commands" className="text-[#a9b1aa] hover:bg-white/10 hover:text-white" /></div>
    </div>
  );
}

/* ------------------------------------------------------------- page layout */

export function PageHeader({ title, description, actions, back, meta }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; back?: { to: string; label: string }; meta?: ReactNode }) {
  return (
    <div className="animate-rise-in mb-7 flex flex-wrap items-end justify-between gap-x-6 gap-y-4 max-md:mb-5">
      <div className="min-w-0 flex-1 max-md:basis-full">
        {back && <Link to={back.to} className="tap mb-2 inline-flex items-center gap-1 rounded text-[13px] touch:mb-3 touch:text-sm text-muted transition-colors hover:text-fg"><Icon name="chevronLeft" className="h-3.5 w-3.5" />{back.label}</Link>}
        <h1 className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[26px] font-bold leading-[1.15] tracking-[-0.028em] text-fg sm:text-[28px]">{title}</h1>
        {description && <div className="mt-2 max-w-3xl text-[14.5px] leading-relaxed text-muted">{description}</div>}
        {meta && <div className="mt-2.5 flex flex-wrap items-center gap-2">{meta}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 max-md:w-full max-md:[&>a]:flex-1 max-md:[&>button]:flex-1">{actions}</div>}
    </div>
  );
}

/** Simple auto-layout table for short, fixed content (branch lists, audit log). */
export function Table({ head, children, className }: { head: ReactNode[]; children: ReactNode; className?: string }) {
  return (
    <div className={cn('relative overflow-x-auto', className)}>
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr>{head.map((h, i) => <th key={i} scope="col" className="h-10 whitespace-nowrap border-b border-line bg-elevated px-4 text-xs font-semibold text-muted first:pl-4 sm:first:pl-5">{h}</th>)}</tr>
        </thead>
        <tbody className="[&>tr]:border-b [&>tr]:border-line [&>tr]:transition-colors [&>tr:hover]:bg-hover [&>tr:last-child]:border-0">{children}</tbody>
      </table>
    </div>
  );
}

/**
 * Fixed-layout data table: every column has a declared width, so long paths truncate instead of
 * stretching the table. Below `minWidth` it scrolls horizontally inside its own container.
 */
export function DataTable({ columns, children, minWidth, label }: { columns: { label: ReactNode; width: string; align?: 'right' }[]; children: ReactNode; minWidth: number; label: string }) {
  return (
    // `relative` keeps absolutely positioned (screen-reader) text inside the scroll area, so it can't widen the page.
    <div className="relative overflow-x-auto">
      <table className="w-full table-fixed border-collapse text-left text-sm" style={{ minWidth }} aria-label={label}>
        <colgroup>{columns.map((c, i) => <col key={i} style={{ width: c.width }} />)}</colgroup>
        <thead>
          <tr>
            {columns.map((c, i) => (
              <th key={i} scope="col" className={cn('h-10 truncate border-b border-line bg-elevated px-3 text-xs font-semibold text-muted first:pl-4 last:pr-4 sm:first:pl-5 sm:last:pr-5', c.align === 'right' && 'text-right')}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="[&>tr]:border-b [&>tr]:border-line [&>tr]:transition-colors [&>tr:hover]:bg-hover [&>tr:last-child]:border-0">{children}</tbody>
      </table>
    </div>
  );
}

export const Td = ({ children, className, colSpan }: { children?: ReactNode; className?: string; colSpan?: number }) => (
  <td colSpan={colSpan} className={cn('min-w-0 px-3 py-3 align-middle first:pl-4 last:pr-4 sm:first:pl-5 sm:last:pr-5', className)}>{children}</td>
);

/* ---------------------------------------------------------------- toolbars */

export function SearchInput({ value, onChange, placeholder = 'Search…', label = 'Search', className }: { value: string; onChange: (v: string) => void; placeholder?: string; label?: string; className?: string }) {
  return (
    <div className={cn('relative', className)}>
      <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-subtle" />
      <Input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={label}
        onKeyDown={(e) => { if (e.key === 'Escape' && value) { e.preventDefault(); onChange(''); } }}
        className="w-full pl-9 pr-9 touch:pr-11 [&::-webkit-search-cancel-button]:hidden" />
      {value && (
        <button type="button" onClick={() => onChange('')} aria-label="Clear search"
          className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 touch:h-10 touch:w-10 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-hover-strong hover:text-fg">
          <Icon name="close" className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

/* ------------------------------------------------------ sliding indicators */

interface IndicatorBox { x: number; y: number; w: number; h: number }

/**
 * Tracks where the active child sits inside a `relative` container, so one indicator element can
 * glide from the old choice to the new one. Uses offsetLeft/Top (layout positions, unaffected by the
 * page-transition transform) and re-measures on resize and font load. Only a change of `activeKey`
 * animates; resizes snap, so the indicator never lags behind its container.
 */
export function useSlidingIndicator<T extends HTMLElement>(activeKey: unknown, selector = '[data-active="true"]') {
  const ref = useRef<T>(null);
  const [state, setState] = useState<{ box: IndicatorBox | null; animate: boolean }>({ box: null, animate: false });
  const lastKey = useRef<unknown>(undefined);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const measure = (animate: boolean) => {
      const el = root.querySelector<HTMLElement>(selector);
      const box = el ? { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight } : null;
      setState((s) => (s.box && box && s.box.x === box.x && s.box.y === box.y && s.box.w === box.w && s.box.h === box.h && s.animate === animate) ? s : { box, animate });
    };
    // Animate only when the selection moved (not on first paint).
    measure(lastKey.current !== undefined && lastKey.current !== activeKey);
    lastKey.current = activeKey;
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(root);
    root.querySelectorAll(':scope [data-active]').forEach((el) => ro.observe(el));
    let alive = true;
    void document.fonts?.ready.then(() => { if (alive) measure(false); });
    return () => { alive = false; ro.disconnect(); };
  }, [activeKey, selector]);

  return { ref, ...state };
}

/** The moving element itself: absolutely positioned over the active child. */
export function SlidingIndicator({ box, animate, className, children }: { box: IndicatorBox | null; animate: boolean; className?: string; children?: ReactNode }) {
  if (!box) return null;
  return (
    <span aria-hidden
      className={cn('pointer-events-none absolute left-0 top-0', animate && 'transition-[transform,width,height] duration-[380ms] ease-[cubic-bezier(0.3,1.15,0.4,1)]', className)}
      style={{ transform: `translate3d(${box.x}px, ${box.y}px, 0)`, width: box.w, height: box.h }}>
      {children}
    </span>
  );
}

/** Segmented control: pick one filter value. The selected pill slides to the new choice. */
export function FilterPills<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: { value: T; label: string; count?: number }[]; label: string }) {
  const ind = useSlidingIndicator<HTMLDivElement>(value);
  return (
    <div ref={ind.ref} role="group" aria-label={label} className="relative inline-flex max-w-full flex-wrap gap-0.5 max-md:flex max-md:w-full rounded-[11px] border border-line bg-sunken p-[3px] backdrop-blur-md">
      <SlidingIndicator box={ind.box} animate={ind.animate} className="glass rounded-lg" />
      {options.map((o) => {
        const on = value === o.value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={on}
            data-active={on}
            onClick={() => onChange(o.value)}
            className={cn('relative inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-[13px] max-md:flex-auto max-md:gap-1 max-md:px-1.5 touch:h-10 transition-colors duration-200',
              on ? 'font-semibold text-fg' : 'font-medium text-muted hover:text-fg')}
          >
            {o.label}
            {o.count !== undefined && <span className={cn('tabular-nums text-xs', on ? 'text-muted' : 'text-subtle')}>{o.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Tabs (WAI-ARIA tabs pattern, arrow-key navigation). The underline slides between tabs. */
export function Tabs<T extends string>({ value, onChange, tabs, label, idBase }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: string }[]; label: string; idBase: string }) {
  const ind = useSlidingIndicator<HTMLDivElement>(value);
  return (
    <div ref={ind.ref} role="tablist" aria-label={label} className="relative flex gap-1"
      onKeyDown={(e) => {
        const i = tabs.findIndex((t) => t.value === value);
        const next = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i - 1 + tabs.length) % tabs.length : -1;
        if (next >= 0) { e.preventDefault(); onChange(tabs[next]!.value); document.getElementById(`${idBase}-tab-${tabs[next]!.value}`)?.focus(); }
      }}>
      {tabs.map((t) => {
        const on = value === t.value;
        return (
          <button key={t.value} id={`${idBase}-tab-${t.value}`} type="button" role="tab" aria-selected={on} aria-controls={`${idBase}-panel`} tabIndex={on ? 0 : -1}
            data-active={on}
            onClick={() => onChange(t.value)}
            className={cn('relative h-9 cursor-pointer px-2.5 text-sm touch:h-10 transition-colors duration-200', on ? 'font-semibold text-fg' : 'font-medium text-muted hover:text-fg')}>
            {t.label}
          </button>
        );
      })}
      {/* Sits on the card header's bottom border (header padding 14px + 1px border). */}
      <SlidingIndicator box={ind.box} animate={ind.animate}>
        <span className="absolute inset-x-2 -bottom-[15px] h-[2px] rounded-full bg-accent" />
      </SlidingIndicator>
    </div>
  );
}

/** One figure in a compact metrics strip. */
export function Metric({ label, value, sub, tone, icon }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'danger' | 'warning' | 'success'; icon?: IconName }) {
  return (
    <div className="min-w-0 px-4 py-4 max-sm:px-3.5 max-sm:py-3.5 sm:px-5">
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-muted">{icon && <Icon name={icon} className="h-3.5 w-3.5" />}{label}</div>
      <div className={cn('mt-1.5 truncate text-[22px] font-bold leading-7 max-sm:text-[18px] tabular-nums tracking-[-0.025em]', tone === 'danger' ? 'text-danger-text' : tone === 'warning' ? 'text-warning' : tone === 'success' ? 'text-success' : 'text-fg')}>{value}</div>
      {sub && <div className="mt-0.5 truncate text-xs text-muted max-sm:line-clamp-2 max-sm:whitespace-normal">{sub}</div>}
    </div>
  );
}

/** Definition list row used in detail panels. */
/** Label + value row for <dl>. `stacked` puts the value under the label, for sentences that would wrap ragged on the right. */
export function DetailRow({ label, children, stacked }: { label: string; children: ReactNode; stacked?: boolean }) {
  if (stacked) {
    return (
      <div className="space-y-0.5 py-2 text-sm">
        <dt className="text-muted">{label}</dt>
        <dd className="break-words leading-relaxed text-fg">{children}</dd>
      </div>
    );
  }
  return (
    <div className="flex items-baseline justify-between gap-4 py-2 text-sm">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-right text-fg">{children}</dd>
    </div>
  );
}
