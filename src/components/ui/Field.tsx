"use client";

import {
  Children,
  cloneElement,
  forwardRef,
  isValidElement,
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  type WheelEvent,
} from "react";
import { cn } from "@/lib/cn";

export function Field({
  label,
  htmlFor,
  helper,
  error,
  children,
}: {
  label: string;
  htmlFor: string;
  helper?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
}) {
  const uid = useId();
  const helperId = `${uid}-helper`;
  const errorId = `${uid}-error`;
  const describedBy = error ? errorId : helper ? helperId : undefined;
  const control = Children.map(children, (child) =>
    isValidElement<{ "aria-describedby"?: string; "aria-invalid"?: boolean }>(child) && (describedBy || error)
      ? cloneElement(child, {
          "aria-describedby": [child.props["aria-describedby"], describedBy].filter(Boolean).join(" ") || undefined,
          ...(error ? { "aria-invalid": true } : {}),
        })
      : child,
  );
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-[12.5px] text-muted">
        {label}
      </label>
      {control}
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-absent">
          {error}
        </p>
      ) : helper ? (
        <p id={helperId} className="text-xs text-subtle">
          {helper}
        </p>
      ) : null}
    </div>
  );
}

const control =
  "w-full rounded-[10px] border border-line bg-ground px-3 text-sm text-text placeholder:text-subtle transition-colors duration-150 hover:border-subtle disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:border-absent";

/**
 * Browsers step a focused number input when the mouse wheel moves over it,
 * which silently changes values while the user is just scrolling the page.
 * Dropping focus first lets the wheel scroll the page and leaves the value alone.
 */
export function blurNumberInputOnWheel(e: WheelEvent<HTMLInputElement>) {
  const el = e.currentTarget;
  if (el.type === "number" && document.activeElement === el) el.blur();
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, onWheel, ...rest },
  ref,
) {
  return (
    <input
      ref={ref}
      className={cn(control, "h-10", className)}
      onWheel={(e) => {
        blurNumberInputOnWheel(e);
        onWheel?.(e);
      }}
      {...rest}
    />
  );
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, children, ...rest },
  ref,
) {
  return (
    <select ref={ref} className={cn(control, "h-10", className)} {...rest}>
      {children}
    </select>
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...rest }, ref) {
    return <textarea ref={ref} className={cn(control, "min-h-24 py-2", className)} {...rest} />;
  },
);
