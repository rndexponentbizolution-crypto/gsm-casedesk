import {
  BadRequestException,
  Controller,
  Get,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Param,
  Post,
} from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import { lastDigits } from './alerts';
import { AuditService, type Tx } from './audit.service';
import { type Actor, CurrentActor } from './auth';
import { allowedOrigins } from './cors';
import { emailEnabled, emailSettings } from './email-settings';
import { reportError } from './instrument';
import { type Access, requirePermission } from './permissions';
import { PrismaService } from './prisma.service';

const POLL_MS = 5_000;
const BATCH = 10;
const LOCK_TIMEOUT_MS = 5 * 60_000;
export const MAX_EMAIL_ATTEMPTS = 8;

/** 30s, 1m, 2m ... capped at 10 minutes; about 45 minutes in all. */
const backoffMs = (attempt: number) =>
  Math.min(30_000 * 2 ** (attempt - 1), 10 * 60_000);

/** Talks SMTP. Always over TLS: port 465 from the start, any other port via STARTTLS. */
@Injectable()
export class Mailer {
  private transport?: Transporter;

  async send(message: {
    id: string;
    to: string;
    subject: string;
    body: string;
  }) {
    const settings = emailSettings();
    if (!settings) throw new Error('Email is not enabled');
    this.transport ??= createTransport({
      host: settings.host,
      port: settings.port,
      secure: settings.port === 465,
      requireTLS: true,
      auth: { user: settings.user, pass: settings.password },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    await this.transport.sendMail({
      from: settings.from,
      to: message.to,
      subject: message.subject,
      text: message.body,
      // The same on every attempt, so mail systems can recognise a repeat.
      messageId: `<${message.id}@casedesk>`,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
  }
}

/**
 * Queues the escalation email in the same transaction as the escalation itself. It
 * carries what the back office needs to find the case and no more: no files, no NRC
 * number, and only the last digits of phone numbers. The rest is behind sign-in.
 */
export async function queueEscalationEmail(
  tx: Tx,
  ticket: {
    id: string;
    reference: string;
    agent: { name: string; phone: string; storeName: string | null };
    details: { msisdn?: string; locationName?: string };
  },
  escalation: { subject: string; attachments: string[]; dueAt: Date },
) {
  const settings = emailSettings();
  if (!settings) return null;
  const due = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Africa/Lusaka',
  }).format(escalation.dueAt);
  const line = (value: string) => value.replace(/[\r\n]+/g, ' ');
  const { msisdn } = ticket.details;
  const store = ticket.details.locationName || ticket.agent.storeName;
  return tx.emailOutbox.create({
    data: {
      ticketId: ticket.id,
      to: settings.to,
      subject: line(`${escalation.subject} - ${ticket.reference}`),
      body: [
        `${ticket.reference} has been escalated: ${line(escalation.subject)}`,
        '',
        `Feedback due: ${due} (Lusaka)`,
        `Customer number: ${msisdn ? lastDigits(msisdn) : 'not recorded'}`,
        `Field agent: ${line(ticket.agent.name)} (${lastDigits(ticket.agent.phone)})`,
        ...(store ? [`Store: ${line(store)}`] : []),
        ...(escalation.attachments.length
          ? [
              '',
              'Needed for this request:',
              ...escalation.attachments.map((item) => `- ${item}`),
            ]
          : []),
        '',
        'Full details (sign-in needed):',
        `${allowedOrigins()[0]}/tickets/all?ticket=${ticket.id}`,
      ].join('\n'),
      // Due at once by our own clock: the database default can be a moment ahead.
      nextAttemptAt: new Date(),
    },
  });
}

/** Delivers queued emails, with retries, and lets supervisors retry failed ones. */
@Injectable()
export class EmailService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Email');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audits: AuditService,
    private readonly mailer: Mailer,
  ) {}

  onModuleInit() {
    // Tests call tick() themselves.
    if (process.env.WORKERS_ENABLED === 'false' || process.env.JEST_WORKER_ID)
      return;
    if (!emailEnabled()) return;
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    this.timer.unref();
    this.log.log('Escalation emails: on');
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now = new Date()) {
    if (this.running || !emailEnabled()) return;
    this.running = true;
    try {
      // A worker died mid-send. A second copy does less harm than none.
      await this.prisma.emailOutbox.updateMany({
        where: {
          status: 'SENDING',
          updatedAt: { lt: new Date(now.getTime() - LOCK_TIMEOUT_MS) },
        },
        data: { status: 'PENDING' },
      });
      const due = await this.prisma.emailOutbox.findMany({
        where: { status: 'PENDING', nextAttemptAt: { lte: now } },
        orderBy: { createdAt: 'asc' },
        take: BATCH,
      });
      for (const row of due) {
        // Only one instance wins each row.
        const { count } = await this.prisma.emailOutbox.updateMany({
          where: {
            id: row.id,
            status: 'PENDING',
            nextAttemptAt: row.nextAttemptAt,
          },
          data: { status: 'SENDING' },
        });
        if (count) await this.deliver(row, now);
      }
    } catch (error) {
      this.log.error(`Email pass failed: ${(error as Error).message}`);
      reportError(error, 'email-worker');
    } finally {
      this.running = false;
    }
  }

  private async deliver(
    row: {
      id: string;
      ticketId: string;
      to: string;
      subject: string;
      body: string;
      retryCount: number;
    },
    now: Date,
  ) {
    const attempts = row.retryCount + 1;
    try {
      await this.mailer.send(row);
    } catch (error) {
      const text = (error as Error).message.slice(0, 500);
      const { code, responseCode } = error as {
        code?: string;
        responseCode?: number;
      };
      // The server refused this address for good. Sign-in and network errors may be
      // fixed, so those are retried.
      const permanent = code === 'EENVELOPE' && (responseCode ?? 0) >= 500;
      const failed = permanent || attempts >= MAX_EMAIL_ATTEMPTS;
      this.log.warn(`Email ${row.id} attempt ${attempts} failed: ${text}`);
      await this.prisma.$transaction(async (tx) => {
        await this.audits.lock(tx);
        await tx.emailOutbox.update({
          where: { id: row.id },
          data: {
            status: failed ? 'FAILED' : 'PENDING',
            retryCount: attempts,
            error: text,
            nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)),
          },
        });
        if (failed)
          await this.audits.record(
            tx,
            row.ticketId,
            'system',
            'ESCALATION_EMAIL_FAILED',
            { emailId: row.id, to: row.to, attempts, error: text },
          );
      });
      return;
    }
    // Sent: an error from here on must not count as a failed send.
    await this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      await tx.emailOutbox.update({
        where: { id: row.id },
        data: { status: 'SENT', sentAt: new Date(), error: null },
      });
      await this.audits.record(
        tx,
        row.ticketId,
        'system',
        'ESCALATION_EMAIL_SENT',
        { emailId: row.id, to: row.to, attempts },
      );
    });
  }

  /** Emails that failed or are being retried. */
  async problems(actor: Access) {
    requirePermission(actor, 'operations.manage');
    const rows = await this.prisma.emailOutbox.findMany({
      where: {
        OR: [
          { status: 'FAILED' },
          { status: 'PENDING', retryCount: { gt: 0 } },
        ],
      },
      orderBy: { updatedAt: 'desc' },
      take: 200,
      include: { ticket: { select: { reference: true } } },
    });
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      attempts: row.retryCount,
      error: row.error,
      to: row.to,
      subject: row.subject,
      ticketId: row.ticketId,
      reference: row.ticket.reference,
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  async retry(actor: Access, id: string) {
    requirePermission(actor, 'operations.manage');
    const row = await this.prisma.emailOutbox.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Email not found');
    await this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      const { count } = await tx.emailOutbox.updateMany({
        where: { id, status: 'FAILED' },
        data: { status: 'PENDING', retryCount: 0, nextAttemptAt: new Date() },
      });
      if (!count)
        throw new BadRequestException('Only failed emails can be retried');
      await this.audits.record(
        tx,
        row.ticketId,
        actor.id,
        'ESCALATION_EMAIL_RETRIED',
        { emailId: id, previousError: row.error },
      );
    });
    return { id, status: 'PENDING' };
  }
}

@Controller('api/operations/email')
export class EmailController {
  constructor(private readonly email: EmailService) {}

  @Get()
  problems(@CurrentActor() actor: Actor) {
    return this.email.problems(actor);
  }

  @Post(':id/retry')
  retry(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.email.retry(actor, id);
  }
}
