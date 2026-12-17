"use client";

import { useState, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import type { FieldError, FieldErrors } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";

export function Field({
  label,
  htmlFor,
  error,
  hint,
  required,
  children,
  className,
}: {
  label: ReactNode;
  htmlFor?: string;
  error?: string;
  hint?: ReactNode;
  required?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const errId = htmlFor ? `${htmlFor}-error` : undefined;
  return (
    <div className={cn("grid gap-1.5", className)}>
      <Label htmlFor={htmlFor}>
        {label}
        {required && (
          <span className="text-destructive" aria-hidden>
            {" "}
            *
          </span>
        )}
      </Label>
      {children}
      {hint && !error && <p className="text-xs text-muted-foreground">{hint}</p>}
      {error && (
        <p id={errId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** Reads a nested react-hook-form error message by dotted path. */
export function errAt(errors: FieldErrors | undefined, path: string): string | undefined {
  let cur: unknown = errors;
  for (const seg of path.split(".")) {
    if (cur == null) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  const e = cur as (FieldError & { root?: FieldError }) | undefined;
  return e?.message ?? e?.root?.message;
}

/** Maps API validation details ("oauth.redirectUris.0") onto a flat record. */
export function apiFieldErrors(err: unknown): Record<string, string> {
  if (!(err instanceof ApiError)) return {};
  return Object.fromEntries(err.details.map((d) => [d.path, d.message]));
}

/** Editable list of strings (redirect URIs, origins, tenant IDs …). */
export function StringListInput({
  id,
  value,
  onChange,
  placeholder,
  errors = {},
  errorPrefix,
  addLabel = "Add",
  validate,
}: {
  id: string;
  value: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
  errors?: Record<string, string | undefined>;
  errorPrefix?: string;
  addLabel?: string;
  validate?: (v: string) => string | null;
}) {
  const [draft, setDraft] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  function add() {
    const v = draft.trim();
    if (!v) return;
    if (value.includes(v)) return setDraftError("Already in the list");
    const problem = validate?.(v) ?? null;
    if (problem) return setDraftError(problem);
    onChange([...value, v]);
    setDraft("");
    setDraftError(null);
  }
  return (
    <div className="grid gap-2">
      {value.length > 0 && (
        <ul className="grid gap-1.5">
          {value.map((v, i) => {
            const e = errorPrefix ? errors[`${errorPrefix}.${i}`] : undefined;
            return (
              <li key={`${v}-${i}`}>
                <div className={cn("flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-1.5", e && "border-destructive")}>
                  <span className="min-w-0 flex-1 break-all font-mono text-xs">{v}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6"
                    aria-label={`Remove ${v}`}
                    onClick={() => onChange(value.filter((_, j) => j !== i))}
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
                {e && <p className="mt-1 text-xs text-destructive">{e}</p>}
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex gap-2">
        <Input
          id={id}
          value={draft}
          placeholder={placeholder}
          onChange={(e) => {
            setDraft(e.target.value);
            setDraftError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          aria-invalid={!!draftError}
        />
        <Button type="button" variant="outline" onClick={add}>
          <Plus className="size-4" /> {addLabel}
        </Button>
      </div>
      {draftError && <p className="text-xs text-destructive">{draftError}</p>}
    </div>
  );
}
