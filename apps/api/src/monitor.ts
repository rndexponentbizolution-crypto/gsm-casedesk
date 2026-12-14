import {
  Controller,
  Get,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { sendAlert } from './alerts';
import { AuditService } from './audit.service';
import { type Actor, CurrentActor } from './auth';
import { messagingMode } from './config';
import { allowedOrigins } from './cors';
import { reportError } from './instrument';
import { type Access, requirePermission } from './permissions';
import { PrismaService } from './prisma.service';
import { isQueryType, QUERY_TYPES } from './query-types';
import { MetaClient, MetaError } from './whatsapp';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SWEEP_MS = 10_000;
const META_CHECK_MS = 5 * MINUTE;
/** An unassigned ticket is worth an alert after this long. */
const WAITING_MS = MINUTE;
/** Queue work overdue by this much means the workers are not keeping up. */
const BACKLOG_MS = 5 * MINUTE;
/** Older problems are not announced (e.g. the first time monitoring is switched on). */
const LOOK_BACK_MS = DAY;
/** Give up delivering an alert to chat after this long; it stays listed in CaseDesk. */
const DELIVER_FOR_MS = HOUR;
const KEEP_MS = 30 * DAY;
const MAX_LINES = 10;

export type AlertKind = 'SLA' | 'QUEUE' | 'DELIVERY' | 'SYSTEM';

/** Chat tools treat <...> as links and mentions. */
const plain = (text: string) => text.replace(/[<>&\r\n]/g, ' ').trim();

/** How long before its deadline a ticket counts as close to missing it. */
export function slaLeadMs(createdAt: Date, dueAt: Date) {
  const share = (dueAt.getTime() - createdAt.getTime()) * 0.2;
  return Math.min(4 * HOUR, Math.max(2 * MINUTE, share));
}

/**
 * Watches for things people must know about and announces each once: SLAs, tickets
 * nobody has taken, messages that failed, a broken WhatsApp connection, an altered
 * audit trail. Alerts are stored before they are sent, so a chat outage doesn't lose
 * them, and their unique keys stop several API instances announcing the same thing.
 */
@Injectable()
export class MonitorService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Monitor');
  private timer?: NodeJS.Timeout;
  private running = false;
  private auditing = false;
  private failedSweeps = 0;
  private metaFailures = 0;
  private metaCheckedAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audits: AuditService,
    private readonly meta: MetaClient,
  ) {}

  onModuleInit() {
    // Tests call the sweep themselves.
    if (process.env.WORKERS_ENABLED === 'false' || process.env.JEST_WORKER_ID)
      return;
    this.timer = setInterval(() => {
      void this.sweep();
      void this.auditDaily();
    }, SWEEP_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** The latest alerts, for the Operations page. */
  async recent(actor: Access) {
    requirePermission(actor, 'operations.manage');
    const alerts = await this.prisma.alert.findMany({
      where: { kind: { not: 'MARKER' } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return {
      chat: Boolean(process.env.ALERT_WEBHOOK_URL?.trim()),
      alerts: alerts.map((alert) => ({
        id: alert.id,
        kind: alert.kind,
        text: alert.text,
        ticketId: alert.ticketId,
        createdAt: alert.createdAt.toISOString(),
        sentAt: alert.sentAt?.toISOString() ?? null,
      })),
    };
  }

  /** One pass of every check, then delivery. One failing check doesn't stop the others. */
  async sweep(now = new Date()) {
    if (this.running) return;
    this.running = true;
    let failure: unknown;
    const live = messagingMode() === 'live';
    const steps = [
      () => this.checkSla(now),
      () => this.checkWaiting(now),
      () => this.checkEmail(now),
      ...(live
        ? [
            () => this.checkFailedMessages(now),
            () => this.checkBacklog(now),
            () => this.checkMeta(now),
          ]
        : []),
      // Not before the alerts just stored, which are newer than `now`.
      () => this.deliver(new Date(Math.max(now.getTime(), Date.now()))),
    ];
    try {
      for (const step of steps)
        try {
          await step();
        } catch (error) {
          failure ??= error;
        }
    } finally {
      this.running = false;
    }
    await this.noteSweep(failure);
  }

  /** The database may be what's down, so this one is sent directly, not stored. */
  private async noteSweep(failure: unknown) {
    if (failure) {
      this.failedSweeps++;
      this.log.error(`Monitoring failed: ${(failure as Error).message}`);
      if (this.failedSweeps === 3) {
        reportError(failure, 'monitor');
        await sendAlert(
          'CaseDesk: background checks are failing, so alerts may be missing. Check that the database is reachable.',
        );
      }
      return;
    }
    if (this.failedSweeps >= 3)
      await sendAlert('CaseDesk: background checks are working again.');
    this.failedSweeps = 0;
  }

  // ---------- storing ----------

  /** Stores an alert unless its key was already announced. Returns whether it is new. */
  private async raise(
    key: string,
    kind: AlertKind,
    text: string,
    ticketId?: string,
  ) {
    const { count } = await this.prisma.alert.createMany({
      // Due at once by our own clock: the database default can be a moment ahead of it.
      data: [{ key, kind, text, ticketId, nextAttemptAt: new Date() }],
      skipDuplicates: true,
    });
    return count > 0;
  }

  private open(condition: string, text: string) {
    return this.raise(`condition:${condition}`, 'SYSTEM', text);
  }

  /** Ends an open condition and says so; does nothing if it wasn't open. */
  private async close(condition: string, text: string, now: Date) {
    const { count } = await this.prisma.alert.updateMany({
      where: { key: `condition:${condition}` },
      data: { key: `closed:${condition}:${now.getTime()}` },
    });
    if (count)
      await this.raise(
        `recovered:${condition}:${now.getTime()}`,
        'SYSTEM',
        text,
      );
  }

  // ---------- checks ----------

  async checkSla(now: Date) {
    const tickets = await this.prisma.ticket.findMany({
      where: {
        status: { notIn: ['RESOLVED', 'CLOSED'] },
        slaDueAt: {
          gt: new Date(now.getTime() - LOOK_BACK_MS),
          lt: new Date(now.getTime() + 4 * HOUR),
        },
      },
      select: {
        id: true,
        reference: true,
        queryType: true,
        createdAt: true,
        slaDueAt: true,
        assignments: {
          where: { active: true },
          select: { user: { select: { name: true } } },
        },
      },
      orderBy: { slaDueAt: 'asc' },
    });
    for (const ticket of tickets) {
      const due = ticket.slaDueAt!;
      const left = due.getTime() - now.getTime();
      const missed = left <= 0;
      if (!missed && left > slaLeadMs(ticket.createdAt, due)) continue;
      const type = isQueryType(ticket.queryType)
        ? ` (${QUERY_TYPES[ticket.queryType].label})`
        : '';
      const holder = ticket.assignments[0]?.user.name;
      const who = holder
        ? `assigned to ${plain(holder)}`
        : 'not assigned to anyone';
      await this.raise(
        `sla-${missed ? 'missed' : 'soon'}:${ticket.id}:${due.getTime()}`,
        'SLA',
        missed
          ? `SLA missed: ${ticket.reference}${type}, ${who}.`
          : `SLA at risk: ${ticket.reference}${type} is due in ${left < HOUR ? `${Math.max(1, Math.ceil(left / MINUTE))} min` : `${Math.ceil(left / HOUR)} h`}, ${who}.`,
        ticket.id,
      );
    }
  }

  /** Nobody is available or has room, so a ticket is sitting in the queue. */
  async checkWaiting(now: Date) {
    const tickets = await this.prisma.ticket.findMany({
      where: {
        status: 'UNASSIGNED',
        assignments: { none: { active: true } },
      },
      select: {
        id: true,
        reference: true,
        statusHistory: {
          where: { toStatus: 'UNASSIGNED' },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });
    for (const ticket of tickets) {
      const since = ticket.statusHistory[0];
      if (!since) continue;
      const age = now.getTime() - since.createdAt.getTime();
      if (age < WAITING_MS || age > LOOK_BACK_MS) continue;
      await this.raise(
        `waiting:${since.id}`,
        'QUEUE',
        `${ticket.reference} is waiting and nobody is free to take it. Make someone available, or assign it by hand.`,
        ticket.id,
      );
    }
  }

  async checkFailedMessages(now: Date) {
    const since = new Date(now.getTime() - LOOK_BACK_MS);
    const [outbound, inbound] = await Promise.all([
      this.prisma.outboundMessageOutbox.findMany({
        where: {
          status: { in: ['FAILED', 'AMBIGUOUS'] },
          updatedAt: { gt: since },
        },
        select: { id: true, messageId: true, status: true, updatedAt: true },
        orderBy: { updatedAt: 'asc' },
      }),
      this.prisma.inboundWebhookEvent.findMany({
        where: { status: 'FAILED', createdAt: { gt: since } },
        select: { id: true, nextAttemptAt: true },
      }),
    ]);
    const messages = await this.prisma.message.findMany({
      where: { id: { in: outbound.map((row) => row.messageId) } },
      select: { id: true, ticket: { select: { id: true, reference: true } } },
    });
    const tickets = new Map(messages.map((item) => [item.id, item.ticket]));
    for (const row of outbound) {
      const ticket = tickets.get(row.messageId);
      // updatedAt is in the key so a retry that fails again is announced again.
      await this.raise(
        `outbound:${row.id}:${row.status}:${row.updatedAt.getTime()}`,
        'DELIVERY',
        `A WhatsApp message on ${ticket?.reference ?? 'a ticket'} ${row.status === 'FAILED' ? 'was not delivered' : 'may not have been delivered'}. See Operations.`,
        ticket?.id,
      );
    }
    for (const row of inbound)
      await this.raise(
        `inbound:${row.id}:${row.nextAttemptAt.getTime()}`,
        'DELIVERY',
        'An incoming WhatsApp message could not be processed. See Operations.',
      );
  }

  async checkEmail(now: Date) {
    const failed = await this.prisma.emailOutbox.findMany({
      where: {
        status: 'FAILED',
        updatedAt: { gt: new Date(now.getTime() - LOOK_BACK_MS) },
      },
      select: {
        id: true,
        updatedAt: true,
        ticketId: true,
        ticket: { select: { reference: true } },
      },
    });
    for (const row of failed)
      await this.raise(
        `email:${row.id}:${row.updatedAt.getTime()}`,
        'DELIVERY',
        `The escalation email for ${row.ticket.reference} could not be sent. Send it by hand, or see Operations.`,
        row.ticketId,
      );
    // Said before anything is given up on, e.g. when the mail account is locked out.
    const struggling = await this.prisma.emailOutbox.count({
      where: { status: { in: ['PENDING', 'SENDING'] }, retryCount: { gte: 3 } },
    });
    if (struggling)
      await this.open(
        'email',
        'Escalation emails are not going out; CaseDesk keeps trying. Check the mail account.',
      );
    else
      await this.close(
        'email',
        'Escalation emails are no longer held up.',
        now,
      );
  }

  async checkBacklog(now: Date) {
    const late = new Date(now.getTime() - BACKLOG_MS);
    const [inbound, outbound] = await Promise.all([
      this.prisma.inboundWebhookEvent.count({
        where: {
          status: { in: ['RECEIVED', 'PROCESSING'] },
          nextAttemptAt: { lt: late },
        },
      }),
      this.prisma.outboundMessageOutbox.count({
        where: { status: 'PENDING', nextAttemptAt: { lt: late } },
      }),
    ]);
    if (inbound + outbound)
      await this.open(
        'backlog',
        `WhatsApp messages are backing up: ${inbound} incoming and ${outbound} outgoing are over 5 minutes late.`,
      );
    else
      await this.close('backlog', 'WhatsApp messages are flowing again.', now);
  }

  /** Asks Meta about our own number: catches an expired token or Meta being down. */
  async checkMeta(now: Date) {
    if (now.getTime() - this.metaCheckedAt < META_CHECK_MS) return;
    this.metaCheckedAt = now.getTime();
    try {
      await this.meta.checkConnection();
    } catch (error) {
      this.metaFailures++;
      const refused = error instanceof MetaError && error.permanent;
      this.log.warn(`WhatsApp check failed: ${(error as Error).message}`);
      // Meta refusing us won't fix itself; anything else may be a blip.
      if (refused || this.metaFailures >= 2)
        await this.open(
          'meta',
          refused
            ? `WhatsApp connection lost: Meta refused CaseDesk (HTTP ${error.status}${error.code ? `, code ${error.code}` : ''}). Check the access token and phone number. Messages are not going out.`
            : "WhatsApp connection lost: CaseDesk can't reach Meta. Messages may not be going out.",
        );
      return;
    }
    this.metaFailures = 0;
    await this.close('meta', 'WhatsApp connection restored.', now);
  }

  // ---------- nightly audit check ----------

  /** Once per UTC day, on whichever instance gets there first. */
  async auditDaily(now = new Date()) {
    if (this.auditing) return;
    this.auditing = true;
    try {
      const day = now.toISOString().slice(0, 10);
      const { count } = await this.prisma.alert.createMany({
        data: [{ key: `audit-check:${day}`, kind: 'MARKER', text: '' }],
        skipDuplicates: true,
      });
      if (!count) return;
      await this.prisma.alert.deleteMany({
        where: {
          createdAt: { lt: new Date(now.getTime() - KEEP_MS) },
          NOT: { key: { startsWith: 'condition:' } },
        },
      });
      try {
        let result = await this.audits.verify();
        // The retention job may have removed events mid-check: look again before alarming.
        if (result.brokenAt) result = await this.audits.verify();
        if (!result.brokenAt) return;
        reportError(new Error('Audit chain broken'), 'audit-verify');
        await this.raise(
          `audit-broken:${day}`,
          'SYSTEM',
          `SECURITY: the audit trail has been altered (event ${result.brokenAt}: ${result.reason}). Keep a database backup and investigate.`,
        );
      } catch (error) {
        reportError(error, 'audit-verify');
        await this.raise(
          `audit-error:${day}`,
          'SYSTEM',
          'The daily audit trail check could not finish. Run it by hand (npm run audit:verify).',
        );
      }
    } catch (error) {
      this.log.error(`Audit check failed: ${(error as Error).message}`);
    } finally {
      this.auditing = false;
    }
  }

  // ---------- delivery ----------

  /** Sends what hasn't been sent as one chat message; what fails is tried again. */
  async deliver(now = new Date()) {
    if (!process.env.ALERT_WEBHOOK_URL?.trim()) return;
    const due = await this.prisma.alert.findMany({
      where: {
        kind: { not: 'MARKER' },
        sentAt: null,
        createdAt: { gt: new Date(now.getTime() - DELIVER_FOR_MS) },
        nextAttemptAt: { lte: now },
      },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    const claimed: typeof due = [];
    for (const alert of due) {
      // Only one instance wins each alert; if it dies, another tries in a minute.
      const { count } = await this.prisma.alert.updateMany({
        where: {
          id: alert.id,
          sentAt: null,
          nextAttemptAt: alert.nextAttemptAt,
        },
        data: { nextAttemptAt: new Date(now.getTime() + MINUTE) },
      });
      if (count) claimed.push(alert);
    }
    if (!claimed.length) return;
    // The serious ones first, so a flood of the others can't push them off the end.
    const rank = ['SYSTEM', 'SLA', 'QUEUE', 'DELIVERY'];
    const sorted = [...claimed].sort(
      (a, b) => rank.indexOf(a.kind) - rank.indexOf(b.kind),
    );
    const web = allowedOrigins()[0];
    const lines = sorted
      .slice(0, MAX_LINES)
      .map(
        (alert) =>
          `• ${alert.text}${alert.ticketId ? ` ${web}/tickets/all?ticket=${alert.ticketId}` : ''}`,
      );
    if (sorted.length > MAX_LINES)
      lines.push(`…and ${sorted.length - MAX_LINES} more: ${web}/operations`);
    const sent = await sendAlert(`CaseDesk\n${lines.join('\n')}`);
    const ids = { id: { in: claimed.map((alert) => alert.id) } };
    if (sent)
      await this.prisma.alert.updateMany({ where: ids, data: { sentAt: now } });
  }
}

@Controller('api')
export class MonitorController {
  constructor(private readonly monitor: MonitorService) {}

  @Get('alerts')
  recent(@CurrentActor() actor: Actor) {
    return this.monitor.recent(actor);
  }
}
