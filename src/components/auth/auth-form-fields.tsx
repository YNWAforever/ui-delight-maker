import { useId, useState, type ComponentProps, type ReactNode } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { AuthNotice } from "@/lib/auth/auth-navigation";

type AuthFieldProps = Omit<ComponentProps<"input">, "value" | "onChange" | "ref"> & {
  label: string;
  name: string;
  value: string;
  error?: string;
  inputRef?: (element: HTMLInputElement | null) => void;
  onValueChange: (value: string) => void;
  /** Rendered at the end of the label row, e.g. the "Forgot your password?" link. */
  labelAction?: ReactNode;
  /** Adds a show/hide button; only meaningful for password fields. */
  enablePasswordToggle?: boolean;
};

export function AuthField({
  label,
  name,
  value,
  error,
  inputRef,
  onValueChange,
  labelAction,
  enablePasswordToggle = false,
  type = "text",
  className,
  ...inputProps
}: AuthFieldProps) {
  const id = useId();
  const inputId = `${id}-${name}`;
  const errorId = `${inputId}-error`;
  const [visible, setVisible] = useState(false);
  const inputType = enablePasswordToggle && visible ? "text" : type;

  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={inputId} className={cn(error && "text-destructive")}>
          {label}
        </Label>
        {labelAction}
      </div>
      <div className="relative">
        <Input
          {...inputProps}
          ref={inputRef}
          id={inputId}
          name={name}
          type={inputType}
          value={value}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => onValueChange(event.target.value)}
          className={cn(enablePasswordToggle && "pr-10", className)}
        />
        {enablePasswordToggle && (
          <button
            type="button"
            className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            aria-label={visible ? "Hide password" : "Show password"}
            aria-pressed={visible}
            aria-controls={inputId}
            disabled={inputProps.disabled || !value}
            onClick={() => setVisible((current) => !current)}
          >
            {visible ? (
              <Eye className="h-4 w-4" aria-hidden="true" />
            ) : (
              <EyeOff className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        )}
      </div>
      {error && (
        <p id={errorId} className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export function AuthNoticeMessage({ notice }: { notice: AuthNotice | null }) {
  if (!notice) return null;
  if (notice.variant === "error") {
    return (
      <p role="alert" className="text-sm text-destructive">
        {notice.message}
      </p>
    );
  }
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {notice.message}
    </p>
  );
}
