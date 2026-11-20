import { useState, type FormEvent } from "react";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { toast } from "sonner";
import { ErrorState, WorkspaceHeader } from "@/components/sales";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toSafeErrorMessage } from "@/lib/errors";
import { QUOTATION_TERMS_MAX_LENGTH } from "@/lib/quote-business-units";
import type { QuoteTemplate } from "@/lib/types";
import {
  getQuoteTemplateSettings,
  saveQuoteTemplateTerms,
} from "@/server-functions/quote-template-settings";

export const Route = createFileRoute("/admin/quote-templates")({
  loader: () => getQuoteTemplateSettings(),
  head: () => ({ meta: [{ title: "Quote templates · Fimmick ClientOps" }] }),
  component: QuoteTemplateSettings,
  errorComponent: QuoteTemplateSettingsError,
});

function QuoteTemplateSettingsError({ error, reset }: { error: unknown; reset: () => void }) {
  const router = useRouter();
  return (
    <div className="p-6">
      <ErrorState
        kind="server"
        error={error}
        title="Quote templates are unavailable"
        onRetry={() => {
          reset();
          void router.invalidate({ filter: (match) => match.routeId === "/admin/quote-templates" });
        }}
      />
    </div>
  );
}

function QuoteTemplateSettings() {
  const templates = Route.useLoaderData();
  return (
    <>
      <WorkspaceHeader context="Administration" title="Quote templates" />
      <div className="grid gap-4 p-4 md:p-6 xl:grid-cols-2">
        {templates.map((template) => (
          <TemplateTermsForm key={template.id} template={template} />
        ))}
      </div>
    </>
  );
}

function TemplateTermsForm({ template }: { template: QuoteTemplate }) {
  const [saved, setSaved] = useState(template.default_terms_and_conditions ?? "");
  const [terms, setTerms] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = `template-terms-${template.id}`;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || terms.trim() === saved) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await saveQuoteTemplateTerms({
        data: { id: template.id, terms_and_conditions: terms },
      });
      const savedText = updated.default_terms_and_conditions ?? "";
      setSaved(savedText);
      setTerms(savedText);
      toast.success(`${template.name} terms saved`);
    } catch (error) {
      setError(toSafeErrorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{template.name}</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => void save(event)}
          aria-label={`${template.name} template`}
        >
          <Label htmlFor={inputId}>Terms &amp; Conditions</Label>
          <Textarea
            id={inputId}
            value={terms}
            maxLength={QUOTATION_TERMS_MAX_LENGTH}
            disabled={saving}
            onChange={(event) => setTerms(event.target.value)}
            className="min-h-32"
          />
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" size="sm" disabled={saving || terms.trim() === saved}>
            {saving ? "Saving…" : "Save terms"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
