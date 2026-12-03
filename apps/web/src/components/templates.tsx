"use client";

import { ArrowLeft, FileCheck2, SendHorizontal, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useSendTemplate, useWhatsAppTemplates, type Ticket, type WhatsAppTemplate } from "@/lib/api";
import { cn } from "@/lib/format";
import { Button, ErrorNotice, Skeleton, inputClass } from "./ui";

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** What the field agent will see; unfilled variables stay as {{1}}. Mirrors the API's renderTemplate. */
export function renderTemplate(template: WhatsAppTemplate, values: string[]) {
  const fill = (text: string, part: string, button?: number) =>
    text.replace(PLACEHOLDER, (whole, key: string) => {
      const index = template.fields.findIndex((field) => field.part === part && field.key === key && field.index === button);
      return index >= 0 && values[index]?.trim() ? values[index].trim() : whole;
    });
  const links = template.fields.filter((field) => field.part === "button").map((field) => `${field.text}: ${fill(field.url ?? "", "button", field.index)}`);
  return [template.header && fill(template.header, "header"), fill(template.body, "body"), template.footer, ...links].filter(Boolean).join("\n\n");
}

/** Meta rejects variables containing new lines, tabs or more than 4 spaces in a row. */
const invalidValue = (value: string) => /[\n\t]| {5,}/.test(value);

const HEADER_ACCEPT = { image: ".jpg,.jpeg,.png", video: ".mp4", document: ".pdf,.doc,.docx,.xls,.xlsx,.txt" };

/**
 * Picks an approved WhatsApp template, fills its variables and sends it. The only
 * way to message a field agent more than 24 hours after they last wrote.
 */
export function TemplateSender({ ticket, onClose }: { ticket: Ticket; onClose?: () => void }) {
  const catalogue = useWhatsAppTemplates();
  const send = useSendTemplate(ticket.id);
  const [chosen, setChosen] = useState<WhatsAppTemplate | null>(null);
  const [values, setValues] = useState<string[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const templates = useMemo(
    () => [...(catalogue.data?.templates ?? [])].sort((a, b) => Number(b.sendable) - Number(a.sendable)),
    [catalogue.data],
  );

  const choose = (template: WhatsAppTemplate | null) => {
    setChosen(template);
    setValues(template ? template.fields.map(() => "") : []);
    setFile(null);
    send.reset();
  };

  const badValue = (template: WhatsAppTemplate, index: number) => {
    const value = (values[index] ?? "").trim();
    return invalidValue(value) || (template.fields[index].part === "button" && /\s/.test(value));
  };
  const ready = chosen && (!chosen.headerMedia || file) && values.every((value, index) => value.trim() && !badValue(chosen, index));

  const submit = () => {
    if (!chosen || !ready || send.isPending) return;
    send.mutate(
      { name: chosen.name, language: chosen.language, values: values.map((value) => value.trim()), file: file ?? undefined },
      { onSuccess: () => choose(null) },
    );
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-white">
      <div className="flex items-center gap-2 border-b border-slate-100 px-3 py-2">
        {chosen ? (
          <button onClick={() => choose(null)} className="rounded p-0.5 text-slate-500 hover:bg-slate-100" aria-label="Back to templates">
            <ArrowLeft size={14} />
          </button>
        ) : (
          <FileCheck2 size={14} className="text-slate-400" aria-hidden />
        )}
        <p className="min-w-0 flex-1 truncate text-xs font-semibold text-slate-800">
          {chosen ? chosen.name : "Approved WhatsApp templates"}
          {chosen && <span className="ml-1.5 font-normal text-slate-500">{chosen.language}</span>}
        </p>
        {onClose && (
          <button onClick={onClose} className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label="Close templates">
            <X size={14} />
          </button>
        )}
      </div>

      <div className="scrollbar-thin max-h-72 overflow-y-auto p-3">
        {catalogue.isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : catalogue.error ? (
          <ErrorNotice error={catalogue.error} onRetry={() => void catalogue.refetch()} />
        ) : !catalogue.data?.configured ? (
          <p className="text-sm text-slate-600">
            Templates aren&apos;t set up yet. An administrator needs to set <code className="rounded bg-slate-100 px-1 text-xs">META_WABA_ID</code> on the API (see the production runbook).
          </p>
        ) : !templates.length ? (
          <p className="text-sm text-slate-600">
            No approved templates on the WhatsApp account yet. Create one in Meta&apos;s WhatsApp Manager; it appears here once Meta approves it.
          </p>
        ) : !chosen ? (
          <ul className="space-y-1.5" aria-label="Templates">
            {templates.map((template) => (
              <li key={`${template.name}:${template.language}`}>
                <button
                  onClick={() => choose(template)}
                  disabled={!template.sendable}
                  title={template.reason ?? undefined}
                  className={cn(
                    "w-full rounded-lg border px-3 py-2 text-left transition",
                    template.sendable ? "border-slate-200 hover:border-amber-300 hover:bg-amber-50" : "cursor-not-allowed border-dashed border-slate-200 opacity-60",
                  )}
                >
                  <span className="flex items-center gap-2">
                    <span className="truncate text-xs font-semibold text-slate-900">{template.name}</span>
                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">{template.language}</span>
                    <span className="ml-auto shrink-0 text-[10px] uppercase tracking-wide text-slate-400">{template.category.toLowerCase()}</span>
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-xs text-slate-600">{template.body}</span>
                  {template.reason && <span className="mt-0.5 block text-[11px] text-amber-700">{template.reason}</span>}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="space-y-3">
            {chosen.headerMedia && (
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Header {chosen.headerMedia}</span>
                <input
                  type="file"
                  accept={HEADER_ACCEPT[chosen.headerMedia]}
                  onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                  className="block w-full text-xs text-slate-600 file:mr-2 file:rounded-md file:border-0 file:bg-slate-100 file:px-2.5 file:py-1.5 file:text-xs file:font-medium file:text-slate-700"
                />
              </label>
            )}
            {chosen.fields.map((field, index) => {
              const value = values[index] ?? "";
              const bad = badValue(chosen, index);
              return (
                <label key={`${field.part}:${field.index ?? ""}:${field.key}`} className="block">
                  <span className="mb-1 block text-[11px] font-medium text-slate-600">
                    {field.part === "body" ? "Variable " : ""}
                    <code className="rounded bg-slate-100 px-1">{field.label}</code>
                  </span>
                  <input
                    value={value}
                    onChange={(event) => setValues(values.map((old, i) => (i === index ? event.target.value : old)))}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") submit();
                    }}
                    className={cn(inputClass, "py-1.5", bad && "border-red-300")}
                    aria-invalid={bad}
                    autoFocus={index === 0}
                  />
                  {bad && <span className="mt-0.5 block text-[11px] text-red-700">{field.part === "button" ? "No spaces in a link." : "No line breaks, tabs or long runs of spaces."}</span>}
                </label>
              );
            })}
            <div>
              <p className="mb-1 text-[11px] font-medium text-slate-600">{ticket.agent.name.split(" ")[0]} will see</p>
              <p className="whitespace-pre-wrap break-words rounded-lg bg-bubble-out px-3 py-2 text-sm text-slate-900">{file ? `📎 ${file.name}\n\n` : ""}{renderTemplate(chosen, values)}</p>
            </div>
            {send.error && <ErrorNotice error={send.error} />}
            <div className="flex justify-end">
              <Button variant="primary" size="sm" onClick={submit} disabled={!ready} loading={send.isPending}>
                <SendHorizontal size={14} aria-hidden /> Send template
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
