import { useId, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { QuoteTemplate } from "@/lib/types";

type QuoteBusinessUnitSelectProps = {
  templates: QuoteTemplate[];
  value: string;
  terms: string;
  onSelect: (template: QuoteTemplate) => void;
  disabled?: boolean;
};

export function QuoteBusinessUnitSelect({
  templates,
  value,
  terms,
  onSelect,
  disabled,
}: QuoteBusinessUnitSelectProps) {
  const id = useId();
  const [replacement, setReplacement] = useState<QuoteTemplate | null>(null);

  function selectTemplate(templateId: string) {
    const template = templates.find((item) => item.id === templateId);
    if (!template || templateId === value) return;
    const current = templates.find((item) => item.id === value);
    if (
      terms.trim() !== (current?.default_terms_and_conditions ?? "").trim() &&
      terms.trim() !== (template.default_terms_and_conditions ?? "").trim()
    ) {
      setReplacement(template);
      return;
    }
    onSelect(template);
  }

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Business unit template</Label>
      <Select
        value={value}
        onValueChange={selectTemplate}
        disabled={disabled || templates.length === 0}
        required
      >
        <SelectTrigger id={id}>
          <SelectValue placeholder="Select business unit" />
        </SelectTrigger>
        <SelectContent>
          {templates.map((template) => (
            <SelectItem key={template.id} value={template.id}>
              {template.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <AlertDialog
        open={Boolean(replacement)}
        onOpenChange={(open) => {
          if (!open) setReplacement(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Replace Terms &amp; Conditions?</AlertDialogTitle>
            <AlertDialogDescription>
              Switching to {replacement?.name} will replace the edited terms with that template’s
              defaults.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (replacement) onSelect(replacement);
              }}
            >
              Switch template
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
