import { useCallback, useRef, useState, type FormEvent } from "react";
import type { z } from "zod";

type FieldErrors<T> = Partial<Record<keyof T & string, string>>;

/**
 * Controlled form state validated by a zod schema on submit, as the kit's react-hook-form
 * setup did: errors appear after the first submit and then track each edit.
 */
export function useAuthForm<T extends Record<string, string>>(
  schema: z.ZodType<T>,
  initialValues: T,
) {
  const [values, setValues] = useState<T>(initialValues);
  const [errors, setErrors] = useState<FieldErrors<T>>({});
  const [submitted, setSubmitted] = useState(false);
  const fieldRefs = useRef<Partial<Record<keyof T & string, HTMLInputElement | null>>>({});

  const validate = useCallback(
    (next: T) => {
      const result = schema.safeParse(next);
      if (result.success) return { data: result.data, errors: {} as FieldErrors<T> };
      const fieldErrors: FieldErrors<T> = {};
      for (const issue of result.error.issues) {
        const key = issue.path[0];
        if (typeof key !== "string" || key in fieldErrors) continue;
        fieldErrors[key as keyof T & string] = issue.message;
      }
      return { data: null, errors: fieldErrors };
    },
    [schema],
  );

  const setValue = useCallback(
    (name: keyof T & string, value: string) => {
      const next = { ...values, [name]: value };
      setValues(next);
      if (submitted) setErrors(validate(next).errors);
    },
    [submitted, validate, values],
  );

  /** Validates, focusing the first invalid field, and returns the parsed data or null. */
  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setSubmitted(true);
      const result = validate(values);
      setErrors(result.errors);
      if (!result.data) {
        const firstInvalid = Object.keys(values).find((key) => key in result.errors);
        if (firstInvalid) fieldRefs.current[firstInvalid as keyof T & string]?.focus();
      }
      return result.data;
    },
    [validate, values],
  );

  /** Empties the named fields, e.g. a password after the server rejects it. */
  const reset = useCallback((...names: (keyof T & string)[]) => {
    setValues((current) => {
      const next = { ...current };
      for (const name of names) next[name] = "" as T[typeof name];
      return next;
    });
  }, []);

  const register = useCallback(
    (name: keyof T & string) => ({
      name,
      value: values[name],
      error: errors[name],
      inputRef: (element: HTMLInputElement | null) => {
        fieldRefs.current[name] = element;
      },
      onValueChange: (value: string) => setValue(name, value),
    }),
    [errors, setValue, values],
  );

  return { values, errors, handleSubmit, register, reset };
}
