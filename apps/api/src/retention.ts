import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { AuditService } from './audit.service';
import { reportError } from './instrument';
import { PrismaService } from './prisma.service';
import { StorageService } from './storage';

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 200;
/** Outbox entries still waiting for delivery or for a supervisor. */
const OUTBOX_UNFINISHED = ['PENDING', 'SENDING', 'FAILED', 'AMBIGUOUS'];

/**
 * How long CaseDesk keeps data, in days. Unset means keep forever.
 * - tickets: CLOSED tickets with their messages, attachments (and stored files),
 *   assignments and status history, counted from when the ticket was closed.
 * - delivery: raw copies of WhatsApp traffic: inbound webhook events once processed
 *   or ignored, and outbox entries once sent or dismissed. Defaults to `tickets`,
 *   so message text never outlives its ticket in these copies.
 * - audit: audit events, oldest first. A checkpoint keeps the chain verifiable.
 */
export interface RetentionSettings {
  tickets: number | null;
  delivery: number | null;
  audit: number | null;
}

const SETTINGS = {
  tickets: 'RETENTION_TICKET_DAYS',
  delivery: 'RETENTION_DELIVERY_DAYS',
  audit: 'RETENTION_AUDIT_DAYS',
} as const;

/** Reads RETENTION_* settings. Throws on values that aren't whole days >= 1. */
export function retentionSettings(
  env: NodeJS.ProcessEnv = process.env,
): RetentionSettings {
  const read = (key: string) => {
    const raw = env[key]?.trim();
    if (!raw) return null;
    if (!/^\d+$/.test(raw) || Number(raw) < 1)
      throw new Error(
        `${key} must be a whole number of days (1 or more), not "${raw}".`,
      );
    return Number(raw);
  };
  const tickets = read(SETTINGS.tickets);
  return {
    tickets,
    delivery: read(SETTINGS.delivery) ?? tickets,
    audit: read(SETTINGS.audit),
  };
}

export const retentionEnabled = (settings: RetentionSettings) =>
  settings.tickets !== null ||
  settings.delivery !== null ||
  settings.audit !== null;

export interface RetentionResult {
  dryRun: boolean;
  tickets: number;
  /** Closed tickets kept back because a message is still in the outbox. */
  ticketsSkipped: number;
  messages: number;
  attachments: number;
  /** Files moved to the Drive retention archive for a person to delete. */
  filesArchived: number;
  /** Stored files that could not be deleted or archived (the bucket lifecycle rule is the backstop). */
  filesFailed: number;
  webhookEvents: number;
  outbox: number;
  auditEvents: number;
}

/**
 * Deletes data older than the configured retention periods. Runs once a day inside
 * the API (when any RETENTION_* setting is present and WORKERS_ENABLED is not false),
 * or on demand with `npm run retention` / `node dist/cli/retention.js [--dry-run]`.
 *
 * Several instances may run it at once: ticket batches are claimed with
 * FOR UPDATE SKIP LOCKED, and audit deletion holds the audit chain lock.
 */
@Injectable()
export class RetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Retention');
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audits: AuditService,
    private readonly storage: StorageService,
  ) {}

  onModuleInit() {
    if (process.env.WORKERS_ENABLED === 'false') return;
    const settings = retentionSettings();
    if (!retentionEnabled(settings)) return;
    const run = () => void this.scheduled();
    // First pass shortly after startup, then daily.
    this.timers.push(setTimeout(run, 60_000), setInterval(run, DAY_MS));
    for (const timer of this.timers) timer.unref();
    this.log.log(
      `Daily retention job on: closed tickets ${describe(settings.tickets)}, delivery records ${describe(settings.delivery)}, audit events ${describe(settings.audit)}`,
    );
  }

  onModuleDestroy() {
    for (const timer of this.timers) clearTimeout(timer);
  }

  private async scheduled() {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.run();
      this.log.log(`Retention pass done: ${summarise(result)}`);
      if (result.filesFailed)
        this.log.warn(
          this.storage.kind === 'drive'
            ? `${result.filesFailed} files could not be moved to the Drive retention archive; they stay in their ticket folders.`
            : `${result.filesFailed} stored files could not be deleted; the bucket lifecycle rule will remove them.`,
        );
    } catch (error) {
      this.log.error(`Retention pass failed: ${(error as Error).message}`);
      reportError(error, 'retention');
    } finally {
      this.running = false;
    }
  }

  /** One retention pass. With dryRun, counts what would be deleted and deletes nothing. */
  async run(
    options: {
      dryRun?: boolean;
      now?: Date;
      settings?: RetentionSettings;
    } = {},
  ): Promise<RetentionResult> {
    const dryRun = options.dryRun ?? false;
    const now = options.now ?? new Date();
    const settings = options.settings ?? retentionSettings();
    const cutoff = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const result: RetentionResult = {
      dryRun,
      tickets: 0,
      ticketsSkipped: 0,
      messages: 0,
      attachments: 0,
      filesArchived: 0,
      filesFailed: 0,
      webhookEvents: 0,
      outbox: 0,
      auditEvents: 0,
    };

    if (settings.tickets !== null)
      await this.purgeTickets(cutoff(settings.tickets), dryRun, result);

    if (settings.delivery !== null) {
      const before = cutoff(settings.delivery);
      const webhookWhere = {
        status: { in: ['PROCESSED', 'IGNORED'] },
        createdAt: { lt: before },
      };
      const outboxWhere = {
        status: { in: ['SENT', 'DISMISSED'] },
        updatedAt: { lt: before },
      };
      result.webhookEvents = dryRun
        ? await this.prisma.inboundWebhookEvent.count({ where: webhookWhere })
        : (
            await this.prisma.inboundWebhookEvent.deleteMany({
              where: webhookWhere,
            })
          ).count;
      result.outbox += dryRun
        ? await this.prisma.outboundMessageOutbox.count({ where: outboxWhere })
        : (
            await this.prisma.outboundMessageOutbox.deleteMany({
              where: outboxWhere,
            })
          ).count;
    }

    // Last, so the events recording this pass's deletions are themselves kept.
    if (settings.audit !== null) {
      let before = cutoff(settings.audit);
      // With Drive, the hourly copies must hold an event before it may go.
      if (this.storage.drive) {
        const last = await this.prisma.auditExport.findFirst({
          orderBy: [{ throughCreatedAt: 'desc' }, { createdAt: 'desc' }],
          select: { throughCreatedAt: true },
        });
        const copied = last
          ? new Date(last.throughCreatedAt.getTime() + 1)
          : new Date(0);
        if (copied < before) before = copied;
      }
      result.auditEvents = await this.audits.purgeBefore(before, dryRun);
    }

    return result;
  }

  /**
   * Deletes CLOSED tickets closed before `before`, in batches. Never deletes the
   * ticket holding the highest reference, so reference numbers are never reused.
   */
  private async purgeTickets(
    before: Date,
    dryRun: boolean,
    result: RetentionResult,
  ) {
    const newest = await this.prisma.ticket.findFirst({
      orderBy: { reference: 'desc' },
      select: { id: true },
    });
    const where = {
      status: 'CLOSED' as const,
      closedAt: { lt: before },
      id: { not: newest?.id ?? '' },
    };
    if (dryRun) {
      result.tickets = await this.prisma.ticket.count({ where });
      result.messages = await this.prisma.message.count({
        where: { ticket: where },
      });
      result.attachments = await this.prisma.attachment.count({
        where: { message: { ticket: where } },
      });
      return;
    }

    const skipped: string[] = [];
    for (;;) {
      const batch = await this.prisma.$transaction(
        async (tx) => {
          const claimed = await tx.$queryRaw<
            Array<{ id: string; reference: string }>
          >`SELECT id, reference FROM "Ticket"
            WHERE status = 'CLOSED' AND "closedAt" < ${before}
              AND id <> ${newest?.id ?? ''} AND NOT (id = ANY(${skipped}::text[]))
            ORDER BY "closedAt" ASC
            LIMIT ${BATCH}
            FOR UPDATE SKIP LOCKED`;
          if (!claimed.length) return null;

          const messages = await tx.message.findMany({
            where: { ticketId: { in: claimed.map((ticket) => ticket.id) } },
            select: { id: true, ticketId: true },
          });
          // A ticket whose message is still being delivered (or awaits a
          // supervisor on the Operations page) is kept until that is settled.
          const busy = new Set(
            (
              await tx.outboundMessageOutbox.findMany({
                where: {
                  messageId: { in: messages.map((message) => message.id) },
                  status: { in: OUTBOX_UNFINISHED },
                },
                select: { messageId: true },
              })
            ).map((entry) => entry.messageId),
          );
          const blocked = new Set(
            messages
              .filter((message) => busy.has(message.id))
              .map((message) => message.ticketId),
          );
          const tickets = claimed.filter((ticket) => !blocked.has(ticket.id));
          const ticketIds = tickets.map((ticket) => ticket.id);
          const messageIds = messages
            .filter((message) => !blocked.has(message.ticketId))
            .map((message) => message.id);
          const files = await tx.attachment.findMany({
            where: { messageId: { in: messageIds } },
            select: {
              storageKey: true,
              message: { select: { ticketId: true } },
            },
          });
          const references = new Map(
            tickets.map((ticket) => [ticket.id, ticket.reference]),
          );

          const outbox = await tx.outboundMessageOutbox.deleteMany({
            where: { messageId: { in: messageIds } },
          });
          await tx.attachment.deleteMany({
            where: { messageId: { in: messageIds } },
          });
          await tx.message.deleteMany({ where: { id: { in: messageIds } } });
          await tx.ticketStatusHistory.deleteMany({
            where: { ticketId: { in: ticketIds } },
          });
          await tx.ticketAssignment.deleteMany({
            where: { ticketId: { in: ticketIds } },
          });
          await tx.ticket.deleteMany({ where: { id: { in: ticketIds } } });
          if (tickets.length) {
            await this.audits.lock(tx);
            await this.audits.record(tx, null, 'system', 'TICKETS_PURGED', {
              references: tickets.map((ticket) => ticket.reference),
              closedBefore: before.toISOString(),
              messages: messageIds.length,
              attachments: files.length,
            });
          }
          return {
            tickets: tickets.length,
            blocked: [...blocked],
            messages: messageIds.length,
            outbox: outbox.count,
            attachments: files.length,
            files: files
              .filter((file) => file.storageKey)
              .map((file) => ({
                key: file.storageKey!,
                reference: references.get(file.message.ticketId)!,
              })),
          };
        },
        { timeout: 60_000 },
      );
      if (!batch) break;

      result.tickets += batch.tickets;
      result.ticketsSkipped += batch.blocked.length;
      result.messages += batch.messages;
      result.outbox += batch.outbox;
      result.attachments += batch.attachments;
      skipped.push(...batch.blocked);
      // Files go after the rows are gone: a failure leaves an orphaned object
      // (removed later by the bucket lifecycle rule), never a broken attachment.
      // On Drive they move to the retention archive instead, for a person to delete.
      for (const { key, reference } of batch.files) {
        try {
          if ((await this.storage.retire(key, reference)) === 'archived')
            result.filesArchived++;
        } catch (error) {
          result.filesFailed++;
          this.log.warn(
            `Could not delete stored file ${key}: ${(error as Error).message}`,
          );
        }
      }
    }
  }
}

const describe = (days: number | null) =>
  days === null ? 'kept' : `${days} days`;

export function summarise(result: RetentionResult) {
  const verb = result.dryRun ? 'would delete' : 'deleted';
  return (
    `${verb} ${result.tickets} closed tickets (${result.messages} messages, ${result.attachments} attachments), ` +
    `${result.webhookEvents} inbound webhook events, ${result.outbox} outbox entries, ${result.auditEvents} audit events` +
    (result.filesArchived
      ? `; moved ${result.filesArchived} files to the Drive retention archive`
      : '') +
    (result.ticketsSkipped
      ? `; kept ${result.ticketsSkipped} tickets with messages still in the outbox`
      : '')
  );
}
