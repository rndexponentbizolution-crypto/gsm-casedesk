import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { sendAlert } from './alerts';
import { checkEvent, StoredAuditEvent } from './audit.service';
import { exportIntervalMinutes } from './google-drive';
import { reportError } from './instrument';
import { lusaka } from './lusaka';
import { PrismaService } from './prisma.service';
import { DRIVE_FOLDERS, StorageService } from './storage';

const FORMAT = 'casedesk-audit-export';
/** Events per file; a backlog is written as several files in one run. */
const MAX_EVENTS = 20_000;
// Only one instance exports at a time.
const EXPORT_LOCK_KEY = 7342002;

interface Header {
  format: typeof FORMAT;
  version: 1;
  exportedAt: string;
  /** hash of the event before this file's first (the previous file's last), or null */
  previousHash: string | null;
  count: number;
}

interface Footer {
  end: true;
  count: number;
  firstCreatedAt: string;
  lastCreatedAt: string;
  lastHash: string;
}

/**
 * One file of JSON lines: a header, every event exactly as stored, and a footer.
 * Anyone can re-check it without CaseDesk (see verifyExport / npm run audit:verify).
 */
export function exportFile(
  events: StoredAuditEvent[],
  previousHash: string | null,
  exportedAt: Date,
) {
  const header: Header = {
    format: FORMAT,
    version: 1,
    exportedAt: exportedAt.toISOString(),
    previousHash,
    count: events.length,
  };
  const last = events[events.length - 1];
  const footer: Footer = {
    end: true,
    count: events.length,
    firstCreatedAt: events[0].createdAt.toISOString(),
    lastCreatedAt: last.createdAt.toISOString(),
    lastHash: last.hash,
  };
  const lines = [
    header,
    ...events.map((event) => ({
      id: event.id,
      createdAt: event.createdAt.toISOString(),
      eventType: event.eventType,
      ticketId: event.ticketId,
      metadata: event.metadata,
      hash: event.hash,
      previousHash: event.previousHash,
    })),
    footer,
  ];
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

export const sha256 = (content: string | Buffer) =>
  createHash('sha256').update(content).digest('hex');

/**
 * Re-checks an exported file: every event's hash, every link, and the footer.
 * Consecutive files chain: each one's previousHash is the last one's lastHash.
 */
export function verifyExport(content: string): {
  ok: boolean;
  count: number;
  linkOnly: number;
  previousHash: string | null;
  lastHash: string | null;
  problem?: string;
} {
  const lines = content.split('\n').filter((line) => line.trim());
  const fail = (problem: string, count = 0) => ({
    ok: false,
    count,
    linkOnly: 0,
    previousHash: null,
    lastHash: null,
    problem,
  });
  let header: Header;
  let footer: Footer;
  try {
    header = JSON.parse(lines[0]) as Header;
    footer = JSON.parse(lines[lines.length - 1]) as Footer;
  } catch {
    return fail('the file is not a CaseDesk audit export');
  }
  if (header?.format !== FORMAT || footer?.end !== true)
    return fail(
      'the file is not a complete CaseDesk audit export (header or footer missing)',
    );
  const body = lines.slice(1, -1);
  if (body.length !== header.count || body.length !== footer.count)
    return fail(
      `it says it holds ${header.count} events but holds ${body.length}`,
    );
  let previousHash = header.previousHash;
  let linkOnly = 0;
  for (const [index, line] of body.entries()) {
    const raw = JSON.parse(line) as Omit<StoredAuditEvent, 'createdAt'> & {
      createdAt: string;
    };
    const result = checkEvent(previousHash, {
      ...raw,
      createdAt: new Date(raw.createdAt),
    });
    if (result === 'link-only') linkOnly++;
    else if (result)
      return fail(`event ${raw.id} (line ${index + 2}): ${result}`, index);
    previousHash = raw.hash;
  }
  if (previousHash !== footer.lastHash)
    return fail('the footer does not match the last event', body.length);
  return {
    ok: true,
    count: body.length,
    linkOnly,
    previousHash: header.previousHash,
    lastHash: previousHash,
  };
}

/**
 * Copies new audit events to Google Drive every AUDIT_EXPORT_MINUTES (default 60):
 *   CaseDesk / Audit log / <year> / <"12 December"> / <"2026-12-10 09.00 audit log (42 events).jsonl">
 * Each file starts where the previous one ended, so together they hold the whole
 * log, and the retention job never deletes an audit event before it is copied.
 * Each copy's SHA-256 is kept in AuditExport, which (like the log) cannot be changed.
 */
@Injectable()
export class AuditExportService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('AuditExport');
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private failures = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  get enabled() {
    return Boolean(this.storage.drive);
  }

  onModuleInit() {
    if (
      !this.enabled ||
      process.env.WORKERS_ENABLED === 'false' ||
      process.env.JEST_WORKER_ID
    )
      return;
    const minutes = exportIntervalMinutes();
    const run = () => void this.scheduled();
    this.timers.push(
      setTimeout(run, 2 * 60_000),
      setInterval(run, minutes * 60_000),
    );
    for (const timer of this.timers) timer.unref();
    this.log.log(`Audit log copied to Google Drive every ${minutes} minutes.`);
  }

  onModuleDestroy() {
    for (const timer of this.timers) clearTimeout(timer);
  }

  private async scheduled() {
    if (this.running) return;
    this.running = true;
    try {
      const files = await this.exportAll();
      this.failures = 0;
      if (files.length)
        this.log.log(
          `Copied ${files.reduce((sum, file) => sum + file.count, 0)} audit events to Drive.`,
        );
    } catch (error) {
      this.failures++;
      const message = (error as Error).message;
      this.log.error(`Audit log copy to Drive failed: ${message}`);
      reportError(error, 'audit-export');
      // First failure, then about every 6 hours while it keeps failing.
      if (this.failures === 1 || this.failures % 6 === 0)
        await sendAlert(
          `CaseDesk could not copy the audit log to Google Drive (${this.failures} attempt${this.failures === 1 ? '' : 's'} in a row): ${message}`,
        );
    } finally {
      this.running = false;
    }
  }

  /** Exports until caught up. Returns the files written. */
  async exportAll(now = new Date()) {
    const files: Array<{ fileName: string; count: number }> = [];
    for (;;) {
      const file = await this.exportOnce(now);
      if (!file) return files;
      files.push(file);
      if (file.count < MAX_EVENTS) return files;
    }
  }

  /** Where the copies have got to: nothing after this time has been copied yet. */
  async copiedThrough(): Promise<Date | null> {
    const last = await this.prisma.auditExport.findFirst({
      orderBy: [{ throughCreatedAt: 'desc' }, { createdAt: 'desc' }],
      select: { throughCreatedAt: true },
    });
    return last?.throughCreatedAt ?? null;
  }

  /** Writes one file of events not yet copied. null when there are none. */
  async exportOnce(now = new Date()) {
    const drive = this.storage.drive;
    if (!drive) return null;
    return this.prisma.$transaction(
      async (tx) => {
        const [{ locked }] = await tx.$queryRaw<
          Array<{ locked: boolean }>
        >`SELECT pg_try_advisory_xact_lock(${EXPORT_LOCK_KEY}) AS locked`;
        if (!locked) return null;
        const last = await tx.auditExport.findFirst({
          orderBy: [{ throughCreatedAt: 'desc' }, { createdAt: 'desc' }],
        });
        const events = await tx.auditEvent.findMany({
          where: last
            ? {
                OR: [
                  { createdAt: { gt: last.throughCreatedAt } },
                  {
                    createdAt: last.throughCreatedAt,
                    id: { gt: last.throughId },
                  },
                ],
              }
            : {},
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: MAX_EVENTS,
        });
        if (!events.length) return null;
        // Link to whatever the first event links to: the previous copy's last
        // event, or the retention checkpoint, or nothing at the very start.
        const content = exportFile(events, events[0].previousHash, now);
        const when = lusaka(now);
        const first = events[0];
        const final = events[events.length - 1];
        const fileName = `${when.date} ${when.hour}.${when.minute} audit log (${events.length} event${events.length === 1 ? '' : 's'}).jsonl`;
        const folder = await drive.folder([
          DRIVE_FOLDERS.audit,
          when.year,
          when.monthFolder,
        ]);
        const driveFileId = await drive.upload(
          folder,
          fileName,
          'text/plain',
          Buffer.from(content, 'utf8'),
        );
        await tx.auditExport.create({
          data: {
            firstCreatedAt: first.createdAt,
            throughCreatedAt: final.createdAt,
            throughId: final.id,
            count: events.length,
            lastHash: final.hash,
            sha256: sha256(content),
            driveFileId,
            fileName,
          },
        });
        return { fileName, count: events.length, driveFileId };
      },
      { timeout: 5 * 60_000, maxWait: 10_000 },
    );
  }
}
