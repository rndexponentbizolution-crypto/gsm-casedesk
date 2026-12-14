import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppService } from './app.service';
import { AuditService } from './audit.service';
import { PrismaService } from './prisma.service';
import { RoutingService } from './routing';
import { ScannerService } from './scanner';
import { StorageService } from './storage';
import {
  AGENT_1,
  AGENT_2,
  assertTestDatabase,
  JOSEPH,
  RUTH,
  seedFixtures,
  SUP,
  unlockAudit,
} from './test-fixtures.jest';

assertTestDatabase();
delete process.env.S3_BUCKET;
delete process.env.CLAMAV_HOST;
delete process.env.EMAIL_ENABLED;

describe('ticket lists and simultaneous edits', () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let app: AppService;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        AppService,
        AuditService,
        PrismaService,
        RoutingService,
        ScannerService,
        StorageService,
      ],
    }).compile();
    await module.init();
    prisma = module.get(PrismaService);
    app = module.get(AppService);
  });

  const wipe = () =>
    prisma.$transaction([
      unlockAudit(prisma),
      prisma.auditEvent.deleteMany(),
      prisma.ticketStatusHistory.deleteMany(),
      prisma.ticketAssignment.deleteMany(),
      prisma.attachment.deleteMany(),
      prisma.message.deleteMany(),
      prisma.ticket.deleteMany(),
      prisma.conversation.deleteMany(),
      prisma.whatsAppContact.deleteMany(),
    ]);

  beforeEach(async () => {
    await wipe();
    await seedFixtures(prisma);
  });

  afterAll(async () => {
    await wipe();
    await module.close();
  });

  const pinReset = async (phone = JOSEPH, msisdn = '0971234567') => {
    let id = '';
    for (const text of ['Hi', 'PIN reset', `Customer ${msisdn}`])
      id = (await app.handleInbound({ phone, text }, true)).ticketId ?? id;
    return id;
  };
  const details = async (id: string) => (await app.ticket(SUP, id))!.details;
  const outcomes = async (work: Promise<unknown>[]) => {
    const results = await Promise.allSettled(work);
    for (const result of results)
      if (result.status === 'rejected')
        expect(result.reason).toBeInstanceOf(ConflictException);
    return results.filter((result) => result.status === 'fulfilled').length;
  };

  describe('simultaneous edits', () => {
    it('keeps everything different people enter at once', async () => {
      const id = await pinReset();
      await Promise.all([
        app.updateCase(SUP, id, { details: { nrcNumber: '1/1/1' } }),
        app.updateCase(SUP, id, { details: { region: 'Lusaka' } }),
        app.updateCase(SUP, id, { details: { balanceZmw: 10 } }),
        app.updateCase(SUP, id, { details: { validation: { msisdn: true } } }),
        app.updateCase(SUP, id, {
          details: { validation: { nrcFront: true } },
        }),
        app.reply(SUP, id, 'One moment'),
      ]);
      expect(await details(id)).toMatchObject({
        msisdn: expect.any(String),
        nrcNumber: '1/1/1',
        region: 'Lusaka',
        balanceZmw: 10,
        validation: { msisdn: true, nrcFront: true },
      });
    });

    it('keeps case fields saved while a response resolves the case', async () => {
      const id = await pinReset();
      await Promise.all([
        app.updateCase(SUP, id, { details: { nrcNumber: '2/2/2' } }),
        app.reply(SUP, id, 'Done', 'success-pin-reset'),
      ]);
      expect(await details(id)).toMatchObject({
        nrcNumber: '2/2/2',
        resolved: true,
      });
    });

    it('refuses to overwrite a value the user has not seen', async () => {
      const id = await pinReset();
      const edit = (nrcNumber: string, seen: string) =>
        app.updateCase(SUP, id, {
          details: { nrcNumber },
          expected: { details: { nrcNumber: seen } },
        });
      expect(await outcomes([edit('1/1/1', ''), edit('2/2/2', '')])).toBe(1);
      const now = (await details(id)).nrcNumber!;
      await expect(edit('3/3/3', '')).rejects.toThrow(
        `NRC number was just changed to "${now}"`,
      );
      // The same value is no conflict, and neither is an informed change.
      await edit(now, '');
      await edit('3/3/3', now);
      expect((await details(id)).nrcNumber).toBe('3/3/3');
    });

    it('lets one of two people close, escalate or change the status', async () => {
      const id = await pinReset();
      const { status } = (await app.ticket(SUP, id))!;
      const sent = await outcomes([
        app.reply(SUP, id, 'Done', 'success-pin-reset', status),
        app.reply(SUP, id, 'Escalated', 'esc-above-threshold', status),
        app.changeStatus(SUP, id, 'IN_PROGRESS', status),
      ]);
      expect(sent).toBe(1);
    });

    it('sends nothing to a case closed a moment earlier', async () => {
      const id = await pinReset();
      const sent = await outcomes([
        app.reply(SUP, id, 'Done', 'success-pin-reset'),
        app.reply(SUP, id, 'Done', 'success-pin-reset'),
        app.reply(SUP, id, 'Done', 'success-pin-reset'),
      ]);
      expect(sent).toBe(1);
      const ticket = (await app.ticket(SUP, id))!;
      expect(
        ticket.messages.filter((message) => message.body === 'Done'),
      ).toHaveLength(1);
      expect(ticket.status).toBe('RESOLVED');
    });

    it('lets one of two supervisors reassign', async () => {
      const id = await pinReset();
      const from = (await app.ticket(SUP, id))!.assignedUserId;
      const other = from === AGENT_1.id ? AGENT_2.id : AGENT_1.id;
      expect(
        await outcomes([
          app.reassign(SUP, id, other, from),
          app.reassign(SUP, id, SUP.id, from),
        ]),
      ).toBe(1);
      expect(
        await prisma.ticketAssignment.count({
          where: { ticketId: id, active: true },
        }),
      ).toBe(1);
    });
  });

  describe('lists', () => {
    it('lists open tickets without conversations or identity details', async () => {
      const id = await pinReset();
      await app.updateCase(SUP, id, { details: { nrcNumber: '1/1/1' } });
      await app.reply(SUP, id, 'On it');
      const [ticket] = await app.tickets(SUP);
      expect(ticket).toMatchObject({
        id,
        lastMessage: { direction: 'OUTBOUND', body: 'On it', sender: SUP.id },
      });
      expect(Object.keys(ticket.details)).toEqual(['msisdn']);
      expect(ticket).not.toHaveProperty('messages');
      expect(ticket).not.toHaveProperty('audit');
      expect((await app.ticket(SUP, id))!.agentTickets).toEqual({
        total: 1,
        open: 1,
      });
    });

    it('pages and searches closed tickets', async () => {
      const first = await pinReset();
      await app.reply(SUP, first, 'Done', 'success-pin-reset');
      const base = await prisma.ticket.findUniqueOrThrow({
        where: { id: first },
      });
      // 119 more, several sharing a time, so page boundaries fall on ties.
      await prisma.ticket.createMany({
        data: Array.from({ length: 119 }, (_, n) => ({
          reference: `GSM-9${String(n).padStart(5, '0')}`,
          conversationId: base.conversationId,
          teamId: base.teamId,
          subject: 'Old case',
          status: 'CLOSED' as const,
          details: { msisdn: `09700${String(n).padStart(5, '0')}` },
          lastMessageAt: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(n / 20))),
        })),
      });
      const seen: string[] = [];
      let cursor: string | undefined;
      const sizes: number[] = [];
      do {
        const page = await app.closedTickets(SUP, { cursor });
        expect(page.total).toBe(120);
        sizes.push(page.items.length);
        seen.push(...page.items.map((item) => item.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(sizes).toEqual([50, 50, 20]);
      expect(new Set(seen).size).toBe(120);
      expect(seen[0]).toBe(first);
      expect(await app.tickets(SUP)).toEqual([]);

      const found = async (q: string) =>
        (await app.closedTickets(SUP, { q })).total;
      expect(await found('0970000042')).toBe(1);
      expect(await found('gsm-900007')).toBe(1);
      expect(await found('test field agent one')).toBe(120);
      expect(await found('100%')).toBe(0);
      expect((await app.closedTickets(SUP, { type: 'PIN_RESET' })).total).toBe(
        1,
      );
      await expect(
        app.closedTickets(SUP, { cursor: 'nonsense' }),
      ).rejects.toThrow('Unknown page');
      // Staff see only their own.
      const owner = (await app.ticket(SUP, first))!.assignedUserId;
      const [own, not] =
        owner === AGENT_1.id ? [AGENT_1, AGENT_2] : [AGENT_2, AGENT_1];
      expect((await app.closedTickets(own, {})).total).toBe(1);
      expect((await app.closedTickets(not, {})).total).toBe(0);
      expect((await app.closedTickets(SUP, { mine: true })).total).toBe(0);
    });

    it('counts the dashboard, reports and field agents in the database', async () => {
      const a = await pinReset();
      const b = await pinReset(RUTH, '0961111111');
      await app.reply(SUP, a, 'Done', 'success-pin-reset');
      const dashboard = await app.dashboard(SUP);
      expect(dashboard).toMatchObject({
        total: 2,
        open: 1,
        resolved: 1,
        respondedTickets: 1,
        byStatus: { RESOLVED: 1 },
        slaBreached: 0,
        failedOutbound: 0,
      });
      expect(dashboard.averageFirstResponseMs).toBeGreaterThan(0);
      expect(
        dashboard.workload.reduce((n, item) => n + item.activeTickets, 0),
      ).toBe(1);
      const report = await app.reports(SUP);
      expect(report).toMatchObject({
        ticketsCreated: 2,
        inboundMessages: 6,
        outboundMessages: 1,
        casesByRegion: { Lusaka: 1, Copperbelt: 1 },
      });
      const today = new Date(Date.now() + 2 * 3600_000)
        .toISOString()
        .slice(0, 10);
      expect(report.inboundByDate).toEqual({ [today]: 6 });
      const owner = (await app.ticket(SUP, b))!.assignedUserId;
      const actor = owner === AGENT_1.id ? AGENT_1 : AGENT_2;
      const mine = await app.fieldAgentActivity(actor);
      const all = await app.fieldAgentActivity(SUP);
      expect(all.map((row) => row.total)).toEqual([1, 1]);
      expect(mine.some((row) => row.open === 1)).toBe(true);
      expect((await app.dashboard(actor)).total).toBe(mine.length);
    });
  });
});
