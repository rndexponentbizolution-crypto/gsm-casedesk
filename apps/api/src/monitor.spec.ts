import { ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AuditService } from './audit.service';
import { MonitorService, slaLeadMs } from './monitor';
import { PrismaService } from './prisma.service';
import {
  AGENT_1,
  assertTestDatabase,
  JOSEPH,
  seedFixtures,
  SUP,
  unlockAudit,
} from './test-fixtures.jest';
import { MetaClient, MetaError } from './whatsapp';

assertTestDatabase();

const MINUTE = 60_000;

describe('Monitoring', () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let monitor: MonitorService;
  let server: Server;
  let status = 200;
  let posts: string[] = [];
  let metaError: Error | null = null;
  const meta = {
    checkConnection: () =>
      metaError ? Promise.reject(metaError) : Promise.resolve(),
  };
  const mode = process.env.SIMULATION_ENABLED;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        if (status === 200)
          posts.push((JSON.parse(body) as { text: string }).text);
        res.writeHead(status).end();
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });

  const wipe = () =>
    prisma.$transaction([
      unlockAudit(prisma),
      prisma.alert.deleteMany(),
      prisma.auditEvent.deleteMany(),
      prisma.auditCheckpoint.deleteMany(),
      prisma.ticketStatusHistory.deleteMany(),
      prisma.ticketAssignment.deleteMany(),
      prisma.attachment.deleteMany(),
      prisma.message.deleteMany(),
      prisma.outboundMessageOutbox.deleteMany(),
      prisma.inboundWebhookEvent.deleteMany(),
      prisma.ticket.deleteMany(),
      prisma.conversation.deleteMany(),
      prisma.whatsAppContact.deleteMany(),
    ]);

  beforeEach(async () => {
    // A fresh service each time: it remembers failed checks in memory.
    module = await Test.createTestingModule({
      providers: [
        MonitorService,
        AuditService,
        PrismaService,
        { provide: MetaClient, useValue: meta },
      ],
    }).compile();
    prisma = module.get(PrismaService);
    monitor = module.get(MonitorService);
    process.env.ALERT_WEBHOOK_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    process.env.SIMULATION_ENABLED = 'false';
    status = 200;
    posts = [];
    metaError = null;
    await wipe();
    await seedFixtures(prisma);
  });

  afterEach(async () => {
    await wipe();
    await module.close();
  });

  afterAll(async () => {
    delete process.env.ALERT_WEBHOOK_URL;
    if (mode === undefined) delete process.env.SIMULATION_ENABLED;
    else process.env.SIMULATION_ENABLED = mode;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  const ticket = async (
    data: { dueInMs?: number; status?: 'ASSIGNED' | 'UNASSIGNED' | 'RESOLVED' },
    assignee?: string,
  ) => {
    const agent = await prisma.fieldAgent.findUniqueOrThrow({
      where: { phone: JOSEPH },
    });
    const contact = await prisma.whatsAppContact.upsert({
      where: { phone: JOSEPH },
      update: {},
      create: { phone: JOSEPH, fieldAgentId: agent.id },
    });
    const conversation = await prisma.conversation.upsert({
      where: { contactId: contact.id },
      update: {},
      create: { contactId: contact.id },
    });
    const user = assignee
      ? await prisma.user.findUniqueOrThrow({ where: { keycloakId: assignee } })
      : null;
    return prisma.ticket.create({
      data: {
        reference: `GSM-9${String(await prisma.ticket.count()).padStart(5, '0')}`,
        conversationId: conversation.id,
        subject: 'PIN reset request',
        queryType: 'PIN_RESET',
        status: data.status ?? 'ASSIGNED',
        slaDueAt:
          data.dueInMs === undefined
            ? null
            : new Date(Date.now() + data.dueInMs),
        assignments: user
          ? { create: { userId: user.id, reason: 'TEST' } }
          : undefined,
      },
    });
  };
  const later = (ms: number) => new Date(Date.now() + ms);

  it('warns once before an SLA is missed and once after', async () => {
    const item = await ticket({ dueInMs: 5 * MINUTE }, AGENT_1.id);
    await monitor.sweep();
    expect(posts).toEqual([]);
    await monitor.sweep(later(3.5 * MINUTE));
    await monitor.sweep(later(3.6 * MINUTE));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain(
      `SLA at risk: ${item.reference} (PIN reset) is due in 2 min, assigned to Test Agent One.`,
    );
    expect(posts[0]).toContain(`/tickets/all?ticket=${item.id}`);
    expect(posts[0]).not.toContain(JOSEPH);
    await monitor.sweep(later(6 * MINUTE));
    await monitor.sweep(later(7 * MINUTE));
    expect(posts).toHaveLength(2);
    expect(posts[1]).toContain(`SLA missed: ${item.reference}`);
  });

  it('says nothing about finished tickets or long-past deadlines', async () => {
    await ticket({ dueInMs: -MINUTE, status: 'RESOLVED' });
    await ticket({ dueInMs: -25 * 60 * MINUTE });
    await monitor.sweep();
    expect(posts).toEqual([]);
  });

  it('scales the warning to the deadline', () => {
    const start = new Date(0);
    expect(slaLeadMs(start, new Date(5 * MINUTE))).toBe(2 * MINUTE);
    expect(slaLeadMs(start, new Date(60 * MINUTE))).toBe(12 * MINUTE);
    expect(slaLeadMs(start, new Date(72 * 60 * MINUTE))).toBe(240 * MINUTE);
  });

  it('reports a ticket nobody has taken after a minute, again if it is requeued', async () => {
    const item = await ticket({ status: 'UNASSIGNED' });
    const queue = () =>
      prisma.ticketStatusHistory.create({
        data: { ticketId: item.id, toStatus: 'UNASSIGNED' },
      });
    await queue();
    await monitor.sweep();
    expect(posts).toEqual([]);
    await monitor.sweep(later(2 * MINUTE));
    await monitor.sweep(later(3 * MINUTE));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain(`${item.reference} is waiting`);
    await queue();
    await monitor.sweep(later(4 * MINUTE));
    expect(posts).toHaveLength(2);
  });

  it('reports failed messages once each, and again when a retry fails', async () => {
    const item = await ticket({});
    const message = await prisma.message.create({
      data: {
        ticketId: item.id,
        conversationId: item.conversationId,
        direction: 'OUTBOUND',
        state: 'FAILED',
      },
    });
    const row = await prisma.outboundMessageOutbox.create({
      data: { messageId: message.id, payload: {}, status: 'FAILED' },
    });
    await prisma.inboundWebhookEvent.create({
      data: { providerId: 'monitor-test', rawPayload: {}, status: 'FAILED' },
    });
    await monitor.sweep();
    await monitor.sweep();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain(
      `A WhatsApp message on ${item.reference} was not delivered`,
    );
    expect(posts[0]).toContain(
      'incoming WhatsApp message could not be processed',
    );
    await prisma.outboundMessageOutbox.update({
      where: { id: row.id },
      data: { status: 'FAILED', error: 'again' },
    });
    await monitor.sweep();
    expect(posts).toHaveLength(2);
  });

  it('reports a backlog and its end', async () => {
    const event = await prisma.inboundWebhookEvent.create({
      data: { providerId: 'monitor-late', rawPayload: {} },
    });
    await monitor.sweep();
    expect(posts).toEqual([]);
    await monitor.sweep(later(6 * MINUTE));
    await monitor.sweep(later(7 * MINUTE));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('1 incoming and 0 outgoing');
    await prisma.inboundWebhookEvent.update({
      where: { id: event.id },
      data: { status: 'PROCESSED' },
    });
    await monitor.sweep(later(8 * MINUTE));
    expect(posts[1]).toContain('flowing again');
  });

  it('reports Meta refusing us at once, and the recovery; a blip stays quiet', async () => {
    metaError = new Error('timeout');
    await monitor.sweep();
    expect(posts).toEqual([]);
    metaError = null;
    await monitor.sweep(later(6 * MINUTE));
    expect(posts).toEqual([]);
    metaError = new MetaError('Error validating access token', 401, 190);
    await monitor.sweep(later(12 * MINUTE));
    await monitor.sweep(later(18 * MINUTE));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('HTTP 401, code 190');
    metaError = null;
    await monitor.sweep(later(24 * MINUTE));
    expect(posts[1]).toContain('connection restored');
    // Lost again later: announced again.
    metaError = new MetaError('No', 401, 190);
    await monitor.sweep(later(30 * MINUTE));
    expect(posts).toHaveLength(3);
  });

  it('checks WhatsApp only when it is live', async () => {
    process.env.SIMULATION_ENABLED = 'true';
    metaError = new MetaError('No', 401, 190);
    await monitor.sweep();
    expect(await prisma.alert.count()).toBe(0);
  });

  it('checks the audit trail once a day and raises the alarm if it was altered', async () => {
    const audits = module.get(AuditService);
    await audits.recordNow(null, 'system', 'TEST_ONE');
    await audits.recordNow(null, 'system', 'TEST_TWO');
    await monitor.auditDaily();
    await monitor.deliver();
    expect(posts).toEqual([]);
    await prisma.$transaction([
      unlockAudit(prisma),
      prisma.auditEvent.updateMany({
        where: { eventType: 'TEST_ONE' },
        data: { eventType: 'TAMPERED' },
      }),
    ]);
    await monitor.auditDaily(); // already done today
    expect(await prisma.alert.count({ where: { kind: 'SYSTEM' } })).toBe(0);
    await monitor.auditDaily(later(24 * 60 * MINUTE));
    await monitor.deliver();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('audit trail has been altered');
  });

  it('keeps an alert that chat refused and sends it later, with nothing sent twice', async () => {
    await ticket({ dueInMs: -MINUTE });
    status = 500;
    await monitor.sweep();
    expect(posts).toEqual([]);
    status = 200;
    await monitor.sweep(later(2 * MINUTE));
    await monitor.sweep(later(4 * MINUTE));
    expect(posts).toHaveLength(1);
  });

  it('sends one message from two instances', async () => {
    await ticket({ dueInMs: -MINUTE });
    const second = new MonitorService(
      prisma,
      module.get(AuditService),
      meta as unknown as MetaClient,
    );
    await Promise.all([monitor.sweep(), second.sweep()]);
    expect(posts).toHaveLength(1);
  });

  it('puts many alerts in one short message', async () => {
    for (let i = 0; i < 13; i++) await ticket({ dueInMs: -MINUTE });
    await monitor.sweep();
    expect(posts).toHaveLength(1);
    expect(posts[0].split('\n')).toHaveLength(12);
    expect(posts[0]).toContain('…and 3 more');
  });

  it('lists alerts for operations staff, even with no chat webhook', async () => {
    delete process.env.ALERT_WEBHOOK_URL;
    await ticket({ dueInMs: -MINUTE });
    await monitor.sweep();
    await monitor.auditDaily();
    const { chat, alerts } = await monitor.recent(SUP);
    expect(chat).toBe(false);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'SLA', sentAt: null });
    await expect(monitor.recent(AGENT_1)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
