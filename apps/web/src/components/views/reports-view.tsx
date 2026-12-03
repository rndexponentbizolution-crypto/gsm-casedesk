"use client";

import { ClipboardList, Download, Lock } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { downloadDailyLog, downloadReportCsv, useReports, type ReportRange } from "@/lib/api";
import { formatMinutes } from "@/lib/format";
import { useIdentity } from "@/lib/identity";
import { useNow } from "@/lib/use-now";
import { BarList, DateColumns, StatTile } from "../charts";
import { Button, Card, EmptyState, ErrorNotice, inputClass, PageHeader, Skeleton } from "../ui";

/** Today's date in Lusaka (UTC+2, no DST) as YYYY-MM-DD. */
const lusakaDay = (nowMs: number) => new Date(nowMs + 2 * 3600_000).toISOString().slice(0, 10);

const DAY = 86_400_000;
const PRESETS = [
  { label: "Today", days: 1 },
  { label: "7 days", days: 7 },
  { label: "14 days", days: 14 },
  { label: "30 days", days: 30 },
  { label: "All time", days: 0 },
] as const;
/** The chart stays readable up to this many days: the last ones of a longer range. */
const MAX_CHART_DAYS = 31;

const shiftDay = (day: string, by: number) => new Date(Date.parse(day) + by * DAY).toISOString().slice(0, 10);

function chartDays(from: string, to: string) {
  const earliest = shiftDay(to, 1 - MAX_CHART_DAYS);
  const first = from > earliest ? from : earliest;
  return Array.from({ length: Math.max(0, Math.round((Date.parse(to) - Date.parse(first)) / DAY) + 1) }, (_, index) => shiftDay(first, index));
}

export function ReportsView() {
  const { can } = useIdentity();
  const canExport = can("reports.export");
  const [custom, setCustom] = useState<ReportRange | null>(null);
  const [preset, setPreset] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<unknown>(null);
  const now = useNow(60_000);
  const today = now ? lusakaDay(now) : "";
  const range = custom ?? { from: preset && today ? shiftDay(today, 1 - preset) : "", to: preset ? today : "" };
  const backwards = Boolean(range.from && range.to && range.from > range.to);
  const reports = useReports(range);
  const chartTo = range.to || today;
  const days = useMemo(() => (chartTo ? chartDays(range.from, chartTo) : []), [range.from, chartTo]);
  const [logDay, setLogDay] = useState("");
  const [logBusy, setLogBusy] = useState(false);
  useEffect(() => {
    if (now && !logDay) setLogDay(lusakaDay(now));
  }, [now, logDay]);

  if (!can("reports.view"))
    return (
      <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
        <PageHeader title="Reports" />
        <Card>
          <EmptyState icon={<Lock size={20} />} title="You don't have access to this page" description="Ask an administrator for the view reports permission." />
        </Card>
      </div>
    );

  const data = reports.data;
  const exportCsv = async () => {
    setExporting(true);
    setExportError(null);
    try {
      await downloadReportCsv(range);
    } catch (error) {
      setExportError(error);
    } finally {
      setExporting(false);
    }
  };

  const exportDailyLog = async () => {
    if (!logDay) return;
    setLogBusy(true);
    setExportError(null);
    try {
      await downloadDailyLog(logDay);
    } catch (error) {
      setExportError(error);
    } finally {
      setLogBusy(false);
    }
  };

  const withinSla = data?.pinResetsWithinSla ?? 0;
  const judged = withinSla + (data?.pinResetsMissedSla ?? 0);
  const missedOpen = data?.pinResetsMissedStillOpen ?? 0;

  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <PageHeader
        title="Reports"
        description="Volume, responsiveness and distribution across the desk."
        actions={
          canExport && (
            <Button size="sm" onClick={exportCsv} loading={exporting} disabled={backwards}>
              <Download size={15} aria-hidden /> Export CSV
            </Button>
          )
        }
      />
      {exportError ? (
        <div className="mb-4">
          <ErrorNotice error={exportError} />
        </div>
      ) : null}
      {reports.isError && (
        <div className="mb-4">
          <ErrorNotice error={reports.error} onRetry={() => reports.refetch()} />
        </div>
      )}

      {canExport && (
      <section className="mb-6 flex flex-wrap items-center gap-4 rounded-xl border border-slate-200 bg-white p-4">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-amber-50 text-amber-700">
          <ClipboardList size={20} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-slate-900">Daily log</h2>
          <p className="text-xs text-slate-500">
            The SOP Step 6 log: pickup and execution times, MSISDN, NRC, request type, location, shop type, resolved and reason.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input type="date" value={logDay} onChange={(event) => setLogDay(event.target.value)} aria-label="Log date" className={inputClass + " w-40 py-1.5"} />
          <Button size="sm" variant="primary" onClick={exportDailyLog} loading={logBusy} disabled={!logDay}>
            <Download size={14} aria-hidden /> Download
          </Button>
        </div>
      </section>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap rounded-lg border border-slate-200 bg-white p-0.5" role="group" aria-label="Date range">
          {PRESETS.map(({ label, days: value }) => {
            const on = !custom && preset === value;
            return (
              <button
                key={label}
                onClick={() => {
                  setCustom(null);
                  setPreset(value);
                }}
                aria-pressed={on}
                className={`rounded-md px-2.5 py-1 text-xs font-medium ${on ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-50"}`}
              >
                {label}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <input type="date" value={range.from} onChange={(event) => setCustom({ ...range, from: event.target.value })} aria-label="From" className={inputClass + " w-40 py-1.5"} />
          to
          <input type="date" value={range.to} onChange={(event) => setCustom({ ...range, to: event.target.value })} aria-label="To" className={inputClass + " w-40 py-1.5"} />
        </div>
        {backwards && (
          <p role="alert" className="text-xs text-red-700">
            The first date is after the last.
          </p>
        )}
      </div>

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {reports.isPending ? (
          Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-24" />)
        ) : (
          <>
            <StatTile label="Tickets created" value={data?.ticketsCreated ?? 0} hint={`${data?.ticketsOpen ?? 0} still open`} />
            <StatTile label="Resolved or closed" value={data?.ticketsResolved ?? 0} tone="good" />
            <StatTile label="Avg first response" value={formatMinutes(data?.averageFirstResponseMinutes ?? 0)} />
            <StatTile label="Avg resolution time" value={formatMinutes(data?.averageResolutionMinutes ?? 0)} />
            <StatTile label="Inbound messages" value={data?.inboundMessages ?? 0} />
            <StatTile label="Outbound messages" value={data?.outboundMessages ?? 0} hint={`${data?.failedOutboundMessages ?? 0} failed`} tone={data?.failedOutboundMessages ? "critical" : undefined} />
            <StatTile label="Escalations" value={data?.escalations ?? 0} tone={data?.escalations ? "critical" : undefined} />
            <StatTile
              label="PIN resets within SLA"
              value={judged ? `${Math.floor((withinSla / judged) * 100)}%` : "—"}
              hint={
                judged
                  ? `${withinSla} of ${judged} within 5 min${missedOpen ? `, ${missedOpen} late and still open` : ""}. ${data?.pinResetsSuccessful ?? 0} reset successfully`
                  : "No PIN resets to measure"
              }
              tone={judged ? (withinSla / judged >= 0.9 ? "good" : "warning") : undefined}
            />
          </>
        )}
      </div>

      <Card
        className="mt-6"
        title={days.length === MAX_CHART_DAYS && range.from !== days[0] ? `Message volume (last ${MAX_CHART_DAYS} days)` : "Message volume"}
      >
        {reports.isPending || !days.length ? (
          <Skeleton className="h-52" />
        ) : (
          <DateColumns
            dates={days}
            series={[
              { name: "Inbound", values: days.map((day) => data?.inboundByDate[day] ?? 0) },
              { name: "Outbound", values: days.map((day) => data?.outboundByDate[day] ?? 0) },
            ]}
          />
        )}
      </Card>

      <div className="mt-6 grid gap-6 md:grid-cols-2">
        <Card title="Tickets by query type">
          {reports.isPending ? (
            <Skeleton className="h-32" />
          ) : (
            <BarList data={Object.entries(data?.byQueryType ?? {}).map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value)} />
          )}
        </Card>
        <Card title="Outcomes">
          {reports.isPending ? (
            <Skeleton className="h-32" />
          ) : (
            <BarList
              data={Object.entries(data?.outcomes ?? {})
                .map(([label, value]) => ({ label, value }))
                .sort((a, b) => b.value - a.value)
                .slice(0, 10)}
              emptyLabel="No outcomes recorded yet"
            />
          )}
        </Card>
        <Card title="Tickets per staff member">
          {reports.isPending ? (
            <Skeleton className="h-32" />
          ) : (
            <BarList data={(data?.assignmentDistribution ?? []).map((item) => ({ label: item.name, value: item.tickets }))} />
          )}
        </Card>
        <Card title="Cases by region">
          {reports.isPending ? (
            <Skeleton className="h-32" />
          ) : (
            <BarList
              data={Object.entries(data?.casesByRegion ?? {})
                .map(([label, value]) => ({ label: label || "Unknown", value }))
                .sort((a, b) => b.value - a.value)}
            />
          )}
        </Card>
      </div>
    </div>
  );
}
