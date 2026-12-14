import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { lastDigits, sendAlert } from './alerts';
import { AuditService } from './audit.service';
import { messagingMode } from './config';
import { reportError } from './instrument';
import { type Access, requirePermission } from './permissions';
import { PrismaService } from './prisma.service';
import { MetaClient, textMessage } from './whatsapp';

/** Messages from an unregistered number before it is blocked. */
export function blockAfter(env: NodeJS.ProcessEnv = process.env) {
  const value = Number(env.UNREGISTERED_BLOCK_AFTER ?? 3);
  return Number.isInteger(value) && value >= 1 ? value : 3;
}

export const WARNING_TEXT =
  'This WhatsApp number is only for registered MTN field agents. Your number is not registered, so your messages will not be attended to. ' +
  'Please stop messaging this number. If you keep messaging, your number will be blocked and reported.';

export const BLOCKED_TEXT =
  'Your number has been blocked from this service and reported to the administrators. Messages from it will not be read.';

export type ScreeningOutcome = 'warned' | 'blocked' | 'already-blocked';

/**
 * The allowlist's enforcement: only active registered field agents may use the line.
 * Anyone else is told to stop on each message, and blocked (at Meta too) and
 * reported to administrators once they reach the limit.
 */
@Injectable()
export class UnregisteredSendersService {
  private readonly log = new Logger('Allowlist');

  constructor(
    private readonly prisma: PrismaService,
    private readonly audits: AuditService,
    private readonly meta: MetaClient,
  ) {}

  /** Handles one message from a number that is not on the allowlist. */
  async handle(phone: string, text?: string): Promise<ScreeningOutcome> {
    const limit = blockAfter();
    // One atomic increment, so concurrent workers count every message exactly once.
    const [sender] = await this.prisma.$queryRaw<
      Array<{ id: string; messageCount: number; blockedAt: Date | null }>
    >`INSERT INTO "UnregisteredSender" (id, phone, "messageCount", "lastText", "firstMessageAt", "lastMessageAt")
      VALUES (${randomUUID()}, ${phone}, 1, ${text?.slice(0, 200) ?? null}, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
      ON CONFLICT (phone) DO UPDATE SET
        "messageCount" = "UnregisteredSender"."messageCount" + 1,
        "lastText" = COALESCE(EXCLUDED."lastText", "UnregisteredSender"."lastText"),
        "lastMessageAt" = (now() AT TIME ZONE 'UTC')
      RETURNING id, "messageCount", "blockedAt"`;

    // Blocked already: say nothing more (Meta normally stops these arriving at all).
    if (sender.blockedAt) return 'already-blocked';

    if (sender.messageCount < limit) {
      await this.notify(phone, WARNING_TEXT);
      await this.audits.recordNow(
        null,
        'system',
        'UNREGISTERED_NUMBER_WARNED',
        {
          phone,
          messageCount: sender.messageCount,
          limit,
        },
      );
      return 'warned';
    }

    // Only one worker gets to block (and report) a number.
    const claimed = await this.prisma.unregisteredSender.updateMany({
      where: { id: sender.id, blockedAt: null },
      data: { blockedAt: new Date() },
    });
    if (!claimed.count) return 'already-blocked';

    await this.notify(phone, BLOCKED_TEXT);
    let metaBlocked = false;
    let metaBlockError: string | null = null;
    if (messagingMode() === 'live') {
      try {
        await this.meta.blockUser(phone);
        metaBlocked = true;
      } catch (error) {
        metaBlockError = (error as Error).message.slice(0, 300);
        this.log.warn(`Could not block ${phone} at Meta: ${metaBlockError}`);
        reportError(error, 'allowlist-block');
      }
    }
    await this.prisma.unregisteredSender.update({
      where: { id: sender.id },
      data: { metaBlocked, metaBlockError },
    });
    // The report: an audit event, plus the unreviewed entry administrators see.
    await this.audits.recordNow(null, 'system', 'UNREGISTERED_NUMBER_BLOCKED', {
      phone,
      messageCount: sender.messageCount,
      metaBlocked,
      ...(metaBlockError ? { metaBlockError } : {}),
    });
    // Not awaited: a slow chat service must not hold up the message queue.
    void sendAlert(
      `CaseDesk blocked ${lastDigits(phone)}, a number that is not on the allowlist, after ${sender.messageCount} messages${metaBlockError ? ' (WhatsApp refused the block; CaseDesk ignores it)' : ''}. Review it under Field agents.`,
    );
    this.log.warn(
      `Blocked unregistered number ${phone} after ${sender.messageCount} messages`,
    );
    return 'blocked';
  }

  /** Sends a plain text straight to Meta (there is no ticket to attach it to). */
  private async notify(phone: string, body: string) {
    if (messagingMode() !== 'live') return;
    try {
      await this.meta.send(textMessage({ kind: 'text', to: phone, body }));
    } catch (error) {
      this.log.warn(
        `Could not send notice to ${phone}: ${(error as Error).message}`,
      );
    }
  }

  // ---------- administrators (field_agents.manage) ----------

  async list(actor: Access) {
    requirePermission(actor, 'field_agents.manage');
    const senders = await this.prisma.unregisteredSender.findMany({
      orderBy: [{ lastMessageAt: 'desc' }],
      take: 500,
    });
    return {
      limit: blockAfter(),
      unreviewed: senders.filter((s) => s.blockedAt && !s.reviewedAt).length,
      senders: senders.map((s) => ({
        id: s.id,
        phone: s.phone,
        messageCount: s.messageCount,
        lastText: s.lastText,
        firstMessageAt: s.firstMessageAt.toISOString(),
        lastMessageAt: s.lastMessageAt.toISOString(),
        blockedAt: s.blockedAt?.toISOString() ?? null,
        metaBlocked: s.metaBlocked,
        metaBlockError: s.metaBlockError,
        reviewedAt: s.reviewedAt?.toISOString() ?? null,
      })),
    };
  }

  /** Acknowledges a blocked-number report. The number stays blocked. */
  async review(actor: Access, id: string) {
    requirePermission(actor, 'field_agents.manage');
    const sender = await this.find(id);
    await this.prisma.unregisteredSender.update({
      where: { id },
      data: { reviewedAt: new Date(), reviewedBy: actor.id },
    });
    await this.audits.recordNow(
      null,
      actor.id,
      'UNREGISTERED_NUMBER_REVIEWED',
      {
        phone: sender.phone,
      },
    );
    return { id, reviewed: true };
  }

  /** Lifts a block and clears the count; the number is still not on the allowlist. */
  async unblock(actor: Access, id: string) {
    requirePermission(actor, 'field_agents.manage');
    const sender = await this.find(id);
    try {
      await this.forget(sender.phone);
    } catch (error) {
      throw new ServiceUnavailableException(
        `Meta would not lift the block, so nothing was changed: ${(error as Error).message}`,
      );
    }
    await this.audits.recordNow(
      null,
      actor.id,
      'UNREGISTERED_NUMBER_UNBLOCKED',
      {
        phone: sender.phone,
      },
    );
    return { id, unblocked: true };
  }

  /**
   * Removes any warnings or block on a number, lifting a Meta block first. Used when
   * a number is unblocked or added to the allowlist. Throws if Meta refuses, so the
   * number is never left blocked at Meta while CaseDesk believes otherwise.
   */
  async forget(phone: string) {
    const sender = await this.prisma.unregisteredSender.findUnique({
      where: { phone },
    });
    if (!sender) return false;
    if (sender.metaBlocked && messagingMode() === 'live')
      await this.meta.blockUser(phone, true);
    await this.prisma.unregisteredSender.delete({ where: { id: sender.id } });
    return true;
  }

  private async find(id: string) {
    const sender = await this.prisma.unregisteredSender.findUnique({
      where: { id },
    });
    if (!sender) throw new NotFoundException('Number not found');
    return sender;
  }
}
