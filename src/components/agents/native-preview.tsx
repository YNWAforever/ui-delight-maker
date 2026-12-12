import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import type { Preview } from "@/server/native-ops/sales-preview.server";

export function useNativePreview(scope?: string) {
  const [state, show] = useState<{ scope?: string; preview: Preview } | null>(null);
  const preview = state?.scope === scope ? state?.preview : null;
  const present = (preview: Preview) => show({ scope, preview });
  const dialog = preview ? (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) show(null);
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{preview.title}</DialogTitle>
          <DialogDescription>{preview.subject} · Local preview · Unsaved</DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed">
          {preview.lines.map((line, i) => (
            <li key={i} className="break-words">
              {line}
            </li>
          ))}
        </ul>
        {preview.draft && (
          <div className="rounded-lg border bg-muted/40 p-4">
            <p className="mb-2 text-xs font-medium text-muted-foreground">Draft for review</p>
            <p className="whitespace-pre-wrap text-sm leading-relaxed">{preview.draft}</p>
          </div>
        )}
        {preview.href && (
          <a
            href={preview.href}
            className="inline-flex min-h-10 items-center justify-center rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground"
          >
            Open quote editor
          </a>
        )}
      </DialogContent>
    </Dialog>
  ) : null;
  return { present, dialog };
}
