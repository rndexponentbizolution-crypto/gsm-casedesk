import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma, type TicketStatus, type User } from '@prisma/client';
import { AuditService, type Tx } from './audit.service';
import { reportError } from './instrument';
import { effectivePermissions } from './permissions';
import { PrismaService } from './prisma.service';

const SWEEP_MS = 10_000;
const BATCH = 50;
const TX_OPTIONS = { timeout: 20000, maxWait: 10000 };
const CLOSED_STATES: TicketStatus[] = ['RESOLVED', 'CLOSED'];

const canWork = (
  user: Pick<
    User,
    'active' | 'role' | 'grantedPermissions' | 'revokedPermissions'
  >,
) =>
  user.active &&
  effectivePermissions(
    user.role,
    user.grantedPermissions,
    user.revokedPermissions,
  ).includes('tickets.reply');

/**
 * Tickets waiting for someone: never given to anybody, or (escalated ones, which
 * keep their status) taken from a person who can no longer work them.
 */
const WAITING: Prisma.TicketWhereInput = {
  OR: [
    { status: 'UNASSIGNED', assignments: { none: { active: true } } },
    { status: 'ESCALATED', assignments: { some: {}, none: { active: true } } },
  ],
};

/**
 * Decides who gets a ticket: the least-loaded available person with room (their
 * capacity). When there is nobody it waits as UNASSIGNED, and a sweep hands it out once
 * someone becomes available or finishes a ticket. The sweep also takes tickets off
 * people who can no longer work them.
 */
@Injectable()
export class RoutingService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Routing');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audits: AuditService,
  ) {}

  onModuleInit() {
    // Tests call the sweep themselves.
    if (process.env.WORKERS_ENABLED === 'false' || process.env.JEST_WORKER_ID)
      return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Least-loaded available back-office person with room, or null. */
  async pick(tx: Tx, teamId: string | null): Promise<User | null> {
    const people = (
      await tx.user.findMany({
        where: {
          role: 'BACK_OFFICE',
          active: true,
          availability: true,
          ...(teamId ? { teamId } : {}),
        },
        orderBy: { keycloakId: 'asc' },
      })
    ).filter(canWork);
    if (!people.length) return null;
    const counts = await tx.ticketAssignment.groupBy({
      by: ['userId'],
      where: {
        userId: { in: people.map((user) => user.id) },
        active: true,
        ticket: { status: { notIn: CLOSED_STATES } },
      },
      _count: { _all: true },
    });
    const load = new Map(counts.map((row) => [row.userId, row._count._all]));
    // Stable sort: ties keep the keycloakId order.
    const free = people
      .map((user) => ({ user, load: load.get(user.id) ?? 0 }))
      .filter((item) => item.load < item.user.capacity)
      .sort((a, b) => a.load - b.load);
    return free[0]?.user ?? null;
  }

  /** One sweep now. Errors are logged, never thrown; overlapping sweeps are skipped. */
  async sweep() {
    if (this.running) return;
    this.running = true;
    try {
      await this.releaseStranded();
      await this.assignWaiting();
    } catch (error) {
      this.log.error(`Routing sweep failed: ${(error as Error).message}`);
      reportError(error, 'routing-sweep');
    } finally {
      this.running = false;
    }
  }

  /** Releases the open tickets of everyone who can no longer work them. */
  async releaseStranded() {
    const held = await this.prisma.ticketAssignment.findMany({
      where: { active: true, ticket: { status: { notIn: CLOSED_STATES } } },
      distinct: ['userId'],
      include: { user: true },
    });
    let released = 0;
    for (const { user } of held)
      if (!canWork(user)) released += await this.release(user.id);
    return released;
  }

  /**
   * Puts a person's open tickets back in the queue, if they were deactivated or lost
   * permission to work tickets. Returns how many.
   */
  release(userId: string): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user || canWork(user)) return 0;
      const assignments = await tx.ticketAssignment.findMany({
        where: {
          userId,
          active: true,
          ticket: { status: { notIn: CLOSED_STATES } },
        },
        include: { ticket: true },
      });
      for (const { id, ticket } of assignments) {
        await tx.ticketAssignment.update({
          where: { id },
          data: { active: false },
        });
        // An escalation stays one; anything else goes back in the queue.
        if (ticket.status !== 'ESCALATED')
          await this.setStatus(
            tx,
            ticket,
            'UNASSIGNED',
            'Assignee can no longer work tickets',
          );
        await this.audits.record(tx, ticket.id, 'system', 'TICKET_RELEASED', {
          from: user.keycloakId,
          previousStatus: ticket.status,
        });
      }
      return assignments.length;
    }, TX_OPTIONS);
  }

  /** Hands waiting tickets out, most urgent first. Returns how many were assigned. */
  async assignWaiting(): Promise<number> {
    // Most sweeps have nothing to do and need no lock.
    if (!(await this.prisma.ticket.count({ where: WAITING }))) return 0;
    return this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      const waiting = await tx.ticket.findMany({
        where: WAITING,
        orderBy: [
          { priority: 'asc' },
          { slaDueAt: { sort: 'asc', nulls: 'last' } },
          { createdAt: 'asc' },
        ],
        take: BATCH,
      });
      let assigned = 0;
      for (const ticket of waiting) {
        const user = await this.pick(tx, ticket.teamId);
        if (!user) continue;
        await tx.ticketAssignment.create({
          data: { ticketId: ticket.id, userId: user.id, reason: 'QUEUE' },
        });
        if (ticket.status === 'UNASSIGNED')
          await this.setStatus(
            tx,
            ticket,
            'ASSIGNED',
            'Assigned from the queue',
          );
        await this.audits.record(tx, ticket.id, 'system', 'TICKET_ASSIGNED', {
          userId: user.keycloakId,
          routing: 'QUEUE',
        });
        assigned++;
      }
      return assigned;
    }, TX_OPTIONS);
  }

  private async setStatus(
    tx: Tx,
    ticket: { id: string; status: TicketStatus },
    to: TicketStatus,
    reason: string,
  ) {
    if (ticket.status === to) return;
    await tx.ticket.update({ where: { id: ticket.id }, data: { status: to } });
    await tx.ticketStatusHistory.create({
      data: {
        ticketId: ticket.id,
        fromStatus: ticket.status,
        toStatus: to,
        reason,
      },
    });
  }
}
