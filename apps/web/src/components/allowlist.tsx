"use client";

import { Ban, CheckCheck, FileUp, ShieldAlert, Unlock, UserPlus, X } from "lucide-react";
import { useRef, useState } from "react";
import { useImportFieldAgents, useSenderAction, useUnregisteredSenders, type ImportSummary, type UnregisteredSender } from "@/lib/api";
import { cn, listTime } from "@/lib/format";
import { Button, Card, ErrorNotice, Skeleton } from "./ui";

/* ---------------- CSV import ---------------- */

/** Upload a CSV of numbers allowed to use the WhatsApp line: preview, then apply. */
export function AllowlistImport({ onClose }: { onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [replace, setReplace] = useState(false);
  const [preview, setPreview] = useState<ImportSummary | null>(null);
  const [done, setDone] = useState<ImportSummary | null>(null);
  const importer = useImportFieldAgents();

  const choose = (next: File | null) => {
    setFile(next);
    setPreview(null);
    setDone(null);
    importer.reset();
    if (next) importer.mutate({ file: next, dryRun: true, deactivateMissing: replace }, { onSuccess: setPreview });
  };
  const toggleReplace = (value: boolean) => {
    setReplace(value);
    setPreview(null);
    if (file) importer.mutate({ file, dryRun: true, deactivateMissing: value }, { onSuccess: setPreview });
  };
  const apply = () => file && importer.mutate({ file, dryRun: false, deactivateMissing: replace }, { onSuccess: setDone });

  const changes = preview ? preview.added + preview.reactivated + preview.updated + preview.deactivated : 0;

  return (
    <Card title="Import allowed numbers" className="mb-6" action={<IconButton label="Close" onClick={onClose} />}>
      {done ? (
        <div className="space-y-3 text-sm">
          <p className="font-medium text-emerald-700">Import applied.</p>
          <SummaryLine summary={done} />
          {done.warnings.map((warning) => (
            <p key={warning} className="rounded-lg bg-amber-50 px-3 py-2 text-amber-800">
              {warning}
            </p>
          ))}
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-slate-600">
            A CSV with one phone number per line, or with a header row: a <b>phone</b> column (also “number”, “msisdn”, “mobile”), and optionally <b>name</b>, <b>employee id</b>,{" "}
            <b>region</b>, <b>store</b> and <b>shop type</b>. Numbers starting with 0 are read as Zambian. New numbers are named after themselves until edited. You will see what changes before
            anything is saved.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <input ref={input} type="file" accept=".csv,text/csv,text/plain" className="hidden" onChange={(event) => choose(event.target.files?.[0] ?? null)} />
            <Button onClick={() => input.current?.click()} loading={importer.isPending && !preview && Boolean(file)}>
              <FileUp size={15} aria-hidden /> {file ? "Choose another file" : "Choose CSV file"}
            </Button>
            {file && <span className="text-slate-500">{file.name}</span>}
          </div>
          <label className="flex items-start gap-2 text-slate-700">
            <input type="checkbox" className="mt-0.5" checked={replace} onChange={(event) => toggleReplace(event.target.checked)} />
            <span>
              Make this file the whole allowlist: <b>deactivate</b> active field agents whose number is not in it.
            </span>
          </label>

          {importer.error && <ErrorNotice error={importer.error} />}

          {preview && (
            <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
              <p className="font-medium text-slate-900">Preview: nothing has been saved yet</p>
              <SummaryLine summary={preview} />
              {preview.deactivated > 0 && (
                <div>
                  <p className="font-medium text-red-700">
                    {preview.deactivated} active agent{preview.deactivated === 1 ? "" : "s"} will be deactivated and can no longer message:
                  </p>
                  <p className="mt-1 text-slate-600">
                    {preview.deactivatedAgents.map((agent) => `${agent.name} (${agent.phone})`).join(", ")}
                    {preview.deactivated > preview.deactivatedAgents.length && `, and ${preview.deactivated - preview.deactivatedAgents.length} more`}
                  </p>
                </div>
              )}
              {preview.problemCount > 0 && (
                <div>
                  <p className="font-medium text-amber-800">
                    {preview.problemCount} line{preview.problemCount === 1 ? "" : "s"} will be skipped:
                  </p>
                  <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto text-slate-600">
                    {preview.problems.map((problem) => (
                      <li key={problem.line}>
                        Line {problem.line}: <span className="font-mono text-xs">{problem.value || "(empty)"}</span> — {problem.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button variant="primary" onClick={apply} loading={importer.isPending} disabled={!changes}>
                  {changes ? `Apply ${changes} change${changes === 1 ? "" : "s"}` : "Nothing to change"}
                </Button>
                <Button variant="ghost" onClick={onClose}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function SummaryLine({ summary }: { summary: ImportSummary }) {
  const parts = [
    [summary.added, "added"],
    [summary.reactivated, "reactivated"],
    [summary.updated, "details updated"],
    [summary.unchanged, "already allowed"],
    [summary.deactivated, "deactivated"],
  ] as const;
  return (
    <p className="text-slate-700">
      {summary.rows} number{summary.rows === 1 ? "" : "s"} in the file:{" "}
      {parts
        .filter(([count]) => count > 0)
        .map(([count, label]) => `${count} ${label}`)
        .join(", ") || "no changes"}
      .
    </p>
  );
}

/* ---------------- numbers not on the allowlist ---------------- */

/**
 * Numbers that messaged without being allowed. Each is warned; at the limit it is
 * blocked (at Meta too) and reported here until an administrator acknowledges it.
 */
export function UnregisteredNumbers({ onAllow }: { onAllow: (phone: string) => void }) {
  const senders = useUnregisteredSenders();
  const action = useSenderAction();
  const [showAll, setShowAll] = useState(false);

  if (senders.isError)
    return (
      <Card title="Numbers not on the allowlist" className="mt-6">
        <ErrorNotice error={senders.error} onRetry={() => senders.refetch()} />
      </Card>
    );
  if (senders.isPending)
    return (
      <Card title="Numbers not on the allowlist" className="mt-6">
        <Skeleton className="h-12" />
      </Card>
    );

  const { limit, unreviewed } = senders.data;
  const list = senders.data.senders;
  if (!list.length) return null;
  const visible = showAll ? list : list.slice(0, 10);

  return (
    <Card
      className="mt-6"
      bodyClassName="p-0"
      title={
        <span className="flex items-center gap-2">
          <ShieldAlert size={16} className="text-red-500" aria-hidden /> Numbers not on the allowlist
          {unreviewed > 0 && <span className="rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700">{unreviewed} new report{unreviewed === 1 ? "" : "s"}</span>}
        </span>
      }
    >
      <p className="border-b border-slate-100 px-5 py-3 text-xs text-slate-500">
        Each message from these numbers got a reply asking them to stop. After {limit} messages a number is blocked and reported here. If one belongs to a real agent, add it to the allowlist; that lifts
        the block.
      </p>
      {action.error && (
        <div className="px-5 pt-3">
          <ErrorNotice error={action.error} />
        </div>
      )}
      <ul className="divide-y divide-slate-100">
        {visible.map((sender) => (
          <SenderRow key={sender.id} sender={sender} limit={limit} busy={action.isPending && action.variables?.id === sender.id} onAction={(kind) => action.mutate({ id: sender.id, action: kind })} onAllow={() => onAllow(sender.phone)} />
        ))}
      </ul>
      {list.length > 10 && (
        <div className="border-t border-slate-100 px-5 py-2.5">
          <Button size="sm" variant="ghost" onClick={() => setShowAll(!showAll)}>
            {showAll ? "Show fewer" : `Show all ${list.length}`}
          </Button>
        </div>
      )}
    </Card>
  );
}

function SenderRow({ sender, limit, busy, onAction, onAllow }: { sender: UnregisteredSender; limit: number; busy: boolean; onAction: (kind: "review" | "unblock") => void; onAllow: () => void }) {
  const blocked = Boolean(sender.blockedAt);
  const report = blocked && !sender.reviewedAt;
  return (
    <li className={cn("flex flex-wrap items-start gap-3 px-5 py-3 text-sm", report && "bg-red-50/40")}>
      <div className="min-w-48 flex-1">
        <p className="flex flex-wrap items-center gap-2 font-medium text-slate-900">
          <span className="font-mono">{sender.phone}</span>
          {blocked ? (
            <span className="inline-flex items-center gap-1 rounded bg-red-100 px-1.5 py-0.5 text-[11px] font-medium text-red-700">
              <Ban size={11} aria-hidden /> Blocked{report ? " · reported" : ""}
            </span>
          ) : (
            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800">
              Warned {sender.messageCount} of {limit}
            </span>
          )}
        </p>
        <p className="mt-0.5 text-xs text-slate-500">
          {sender.messageCount} message{sender.messageCount === 1 ? "" : "s"} · last {listTime(sender.lastMessageAt)}
          {blocked && ` · blocked ${listTime(sender.blockedAt!)}`}
        </p>
        {sender.lastText && <p className="mt-1 line-clamp-2 text-xs text-slate-600">“{sender.lastText}”</p>}
        {blocked && !sender.metaBlocked && (
          <p className="mt-1 text-xs text-amber-700">
            Ignored by CaseDesk, but not blocked at WhatsApp{sender.metaBlockError ? `: ${sender.metaBlockError}` : " (simulation mode)"}.
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {report && (
          <Button size="sm" onClick={() => onAction("review")} loading={busy}>
            <CheckCheck size={14} aria-hidden /> Acknowledge
          </Button>
        )}
        {blocked && (
          <Button size="sm" variant="ghost" onClick={() => onAction("unblock")} disabled={busy}>
            <Unlock size={14} aria-hidden /> Unblock
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onAllow} disabled={busy}>
          <UserPlus size={14} aria-hidden /> Add as field agent
        </Button>
      </div>
    </li>
  );
}

function IconButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
      <X size={16} aria-hidden />
    </button>
  );
}
