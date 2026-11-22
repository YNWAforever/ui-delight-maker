import { useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { QUOTATION_TERMS_MAX_LENGTH } from "@/lib/quote-business-units";
import {
  createEmptyQuoteDocumentSection,
  normalizeQuoteDocumentSections,
  type QuoteDocumentDraft,
  type QuoteDocumentSection,
} from "@/lib/quote-document";

type QuoteDocumentEditorProps = {
  value: QuoteDocumentDraft;
  onChange: (value: QuoteDocumentDraft) => void;
};

const EMPTY_SECTION = createEmptyQuoteDocumentSection();

type SectionKeys = { keys: number[]; next: number };

/**
 * Client-only identities for the sections, parallel to `document_sections`.
 *
 * Sections are reordered and removed, so an index key made React keep the DOM (focus, caret,
 * the label/input pairing) at a position while the content under it changed. The persisted
 * shape has no id and is not changed here: keys are sequential numbers, so the server and
 * client render the same markup, and they are moved alongside every edit this editor makes.
 * When the parent replaces the sections (a template is applied) the count is reconciled.
 */
function reconcileKeys(state: SectionKeys, length: number): SectionKeys {
  if (state.keys.length === length) return state;
  let next = state.next;
  const keys = Array.from({ length }, (_, index) => state.keys[index] ?? next++);
  return { keys, next };
}

export function QuoteDocumentEditor({ value, onChange }: QuoteDocumentEditorProps) {
  const sections = normalizeQuoteDocumentSections(value.document_sections);
  const [keyState, setKeyState] = useState<SectionKeys>(() => ({
    keys: sections.map((_, index) => index),
    next: sections.length,
  }));
  const reconciled = reconcileKeys(keyState, sections.length);
  if (reconciled !== keyState) setKeyState(reconciled);
  const sectionKeys = reconciled.keys;

  const updateSections = (nextSections: QuoteDocumentSection[], nextKeys?: SectionKeys) => {
    if (nextKeys) setKeyState(nextKeys);
    onChange({ ...value, document_sections: nextSections });
  };

  const updateSection = (index: number, patch: Partial<QuoteDocumentSection>) =>
    updateSections(
      sections.map((section, sectionIndex) =>
        sectionIndex === index ? { ...section, ...patch } : section,
      ),
    );

  const moveSection = (index: number, direction: -1 | 1) => {
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= sections.length) {
      return;
    }

    const nextSections = [...sections];
    const [section] = nextSections.splice(index, 1);
    nextSections.splice(nextIndex, 0, section);
    const keys = [...sectionKeys];
    const [key] = keys.splice(index, 1);
    keys.splice(nextIndex, 0, key);
    updateSections(nextSections, { keys, next: reconciled.next });
  };

  const addSection = () =>
    updateSections([...sections, { ...EMPTY_SECTION }], {
      keys: [...sectionKeys, reconciled.next],
      next: reconciled.next + 1,
    });

  const removeSection = (index: number) =>
    updateSections(
      sections.filter((_, sectionIndex) => sectionIndex !== index),
      {
        keys: sectionKeys.filter((_, keyIndex) => keyIndex !== index),
        next: reconciled.next,
      },
    );

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <Label htmlFor="quote-cover-text">Cover text</Label>
        <Textarea
          id="quote-cover-text"
          name="quote-cover-text"
          value={value.cover_text}
          onChange={(event) => onChange({ ...value, cover_text: event.target.value })}
          className="min-h-[120px]"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="quote-assumptions">Assumptions</Label>
        <Textarea
          id="quote-assumptions"
          name="quote-assumptions"
          value={value.assumptions}
          onChange={(event) => onChange({ ...value, assumptions: event.target.value })}
          className="min-h-[100px]"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="quote-payment-terms">Payment terms</Label>
        <Textarea
          id="quote-payment-terms"
          name="quote-payment-terms"
          value={value.payment_terms}
          onChange={(event) => onChange({ ...value, payment_terms: event.target.value })}
          className="min-h-[100px]"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="quote-terms-and-conditions">Terms &amp; Conditions</Label>
        <Textarea
          id="quote-terms-and-conditions"
          value={value.terms_and_conditions}
          maxLength={QUOTATION_TERMS_MAX_LENGTH}
          onChange={(event) => onChange({ ...value, terms_and_conditions: event.target.value })}
          className="min-h-[100px]"
        />
      </div>
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <Label className="text-sm">Document sections</Label>
            <p className="text-xs text-muted-foreground">
              Add the scope and supporting sections that should appear in the PDF.
            </p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={addSection}>
            <Plus aria-hidden="true" className="mr-2 h-4 w-4" /> Section
          </Button>
        </div>
        {sections.length === 0 ? (
          <div className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
            No document sections yet.
          </div>
        ) : (
          <div className="space-y-3">
            {sections.map((section, index) => {
              const key = sectionKeys[index];
              return (
                <div
                  key={`quote-section-${key}`}
                  className="space-y-3 rounded-md border border-border p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium">Section {index + 1}</span>
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Switch
                          id={`quote-section-visible-${key}`}
                          checked={section.visible}
                          onCheckedChange={(checked) => updateSection(index, { visible: checked })}
                        />
                        <Label htmlFor={`quote-section-visible-${key}`}>Visible</Label>
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8"
                        onClick={() => moveSection(index, -1)}
                        disabled={index === 0}
                        aria-label={`Move section ${index + 1} up`}
                      >
                        <ArrowUp aria-hidden="true" className="h-4 w-4" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8"
                        onClick={() => moveSection(index, 1)}
                        disabled={index === sections.length - 1}
                        aria-label={`Move section ${index + 1} down`}
                      >
                        <ArrowDown aria-hidden="true" className="h-4 w-4" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        onClick={() => removeSection(index)}
                        aria-label={`Remove section ${index + 1}`}
                      >
                        <Trash2 aria-hidden="true" className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={`quote-section-title-${key}`}>Title</Label>
                      <Input
                        id={`quote-section-title-${key}`}
                        value={section.title}
                        onChange={(event) => updateSection(index, { title: event.target.value })}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`quote-section-label-${key}`}>Label</Label>
                      <Input
                        id={`quote-section-label-${key}`}
                        value={section.label}
                        onChange={(event) => updateSection(index, { label: event.target.value })}
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`quote-section-body-${key}`}>Body</Label>
                    <Textarea
                      id={`quote-section-body-${key}`}
                      value={section.body}
                      onChange={(event) => updateSection(index, { body: event.target.value })}
                      className="min-h-[120px]"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
