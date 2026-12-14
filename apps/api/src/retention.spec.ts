import { AuditService } from './audit.service';
import { validateConfig } from './config';
import { PrismaService } from './prisma.service';
import { RetentionService, retentionSettings, summarise } from './retention';
import { StorageService } from './storage';
import {
  assertTestDatabase,
  JOSEPH,
  seedFixtures,
  unlockAudit,
} from './test-fixtures.jest';

// Runs against the separate *_test database.
assertTestDatabase();

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

class MemoryStorage {
  objects = new Map<string, Buffer>();
  failing = new Set<string>();
  /** key -> ticket reference, for files moved to the retention archive. */
  archived = new Map<string, string>();
  archive = false;
  put(key: string, body: Buffer) {
    this.objects.set(key, body);
    return Promise.resolve(key);
  }
  async retire(key: string, reference: string) {
    if (this.failing.has(key)) throw new Error('storage down');
    if (this.archive) {
      this.archived.set(key, reference);
      return 'archived' as const;
    }
    await this.delete(key);
    return 'deleted' as const;
  }
  get(key: string) {
    return Promise.resolve(this.objects.get(key)!);
  }
  delete(key: string) {
    if (this.failing.has(key)) return Promise.reject(new Error('storage down'));
    this.objects.delete(key);
    return Promise.resolve();
  }
}

describe('retention settings', () => {
  it('keeps everything by default, and delivery records follow tickets', () => {
    expect(retentionSettings({})).toEqual({
      tickets: null,
      delivery: null,
      audit: null,
    });
    expect(retentionSettings({ RETENTION_TICKET_DAYS: '365' })).toEqual({
      tickets: 365,
      delivery: 365,
      audit: null,
    });
    expect(
      retentionSettings({
        RETENTION_TICKET_DAYS: '365',
        RETENTION_DELIVERY_DAYS: '30',
        RETENTION_AUDIT_DAYS: '2555',
      }),
    ).toEqual({ tickets: 365, delivery: 30, audit: 2555 });
  });

  it('refuses values that are not whole days, and warns about periods that undercut each other', () => {
    for (const bad of ['0', '-5', '30d', '1.5'])
      expect(() => validateConfig({ RETENTION_TICKET_DAYS: bad })).toThrow(
        /RETENTION_TICKET_DAYS must be a whole number/,
      );
    const { warnings } = validateConfig({
      RETENTION_TICKET_DAYS: '90',
      RETENTION_DELIVERY_DAYS: '180',
      RETENTION_AUDIT_DAYS: '30',
    });
    expect(warnings.join('\n')).toMatch(
      /RETENTION_DELIVERY_DAYS \(180\) is longer/,
    );
    expect(warnings.join('\n')).toMatch(
      /RETENTION_AUDIT_DAYS \(30\) is shorter/,
    );
  });
});

describe('Retention job', () => {
  let prisma: PrismaService;
  let audits: AuditService;
  let storage: MemoryStorage;
  let retention: RetentionService;
  let conversationId: string;

  const clean = () =>
    prisma.$transaction([
      unlockAudit(prisma),
      prisma.outboundMessageOutbox.deleteMany(),
      prisma.inboundWebhookEvent.deleteMany(),
      prisma.auditEvent.deleteMany(),
      prisma.auditCheckpoint.deleteMany(),
      prisma.ticketStatusHistory.deleteMany(),
      prisma.ticketAssignment.deleteMany(),
      prisma.attachment.deleteMany(),
      prisma.message.deleteMany(),
      prisma.ticket.deleteMany(),
      prisma.conversation.deleteMany(),
      prisma.whatsAppContact.deleteMany(),
    ]);

  /** A ticket with one inbound message carrying a stored file, and one sent reply. */
  const makeTicket = async (
    reference: string,
    status: 'CLOSED' | 'IN_PROGRESS',
    closedAt: Date | null,
    outboxStatus = 'SENT',
  ) => {
    const user = await prisma.user.findFirstOrThrow({
      where: { role: 'BACK_OFFICE' },
    });
    const ticket = await prisma.ticket.create({
      data: {
        reference,
        conversationId,
        subject: `Case ${reference}`,
        status,
        closedAt,
        assignments: {
          create: { userId: user.id, reason: 'test', active: false },
        },
        statusHistory: { create: { toStatus: status } },
      },
    });
    const key = `attachments/${reference}.pdf`;
    await storage.put(key, Buffer.from('file'));
    await prisma.message.create({
      data: {
        ticketId: ticket.id,
        conversationId,
        direction: 'INBOUND',
        body: 'customer details',
        attachments: {
          create: {
            name: 'nrc.pdf',
            mimeType: 'application/pdf',
            size: 4,
            storageKey: key,
            scanStatus: 'CLEAN',
          },
        },
      },
    });
    const reply = await prisma.message.create({
      data: {
        ticketId: ticket.id,
        conversationId,
        direction: 'OUTBOUND',
        body: 'done',
      },
    });
    await prisma.outboundMessageOutbox.create({
      data: {
        messageId: reply.id,
        payload: { kind: 'text' },
        status: outboxStatus,
      },
    });
    await audits.recordNow(ticket.id, 'system', 'TICKET_CREATED', {
      reference,
    });
    return { id: ticket.id, key };
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    await seedFixtures(prisma);
    audits = new AuditService(prisma);
    storage = new MemoryStorage();
    retention = new RetentionService(
      prisma,
      audits,
      storage as unknown as StorageService,
    );
  });

  beforeEach(async () => {
    await clean();
    storage.objects.clear();
    storage.failing.clear();
    const agent = await prisma.fieldAgent.findUniqueOrThrow({
      where: { phone: JOSEPH },
    });
    const contact = await prisma.whatsAppContact.create({
      data: {
        fieldAgentId: agent.id,
        phone: JOSEPH,
        conversation: { create: {} },
      },
      include: { conversation: true },
    });
    conversationId = contact.conversation!.id;
  });

  // Leave no checkpoint behind: other suites verify the chain from scratch.
  afterAll(async () => {
    await clean();
    await prisma.$disconnect();
  });

  it('deletes closed tickets past the period with their messages and files, and keeps the rest', async () => {
    const old = await makeTicket('GSM-000001', 'CLOSED', daysAgo(40));
    const sending = await makeTicket(
      'GSM-000002',
      'CLOSED',
      daysAgo(40),
      'PENDING',
    );
    const recent = await makeTicket('GSM-000003', 'CLOSED', daysAgo(5));
    const open = await makeTicket('GSM-000004', 'IN_PROGRESS', null);
    // Holds the highest reference, so it stays even though it qualifies.
    const newest = await makeTicket('GSM-000005', 'CLOSED', daysAgo(40));
    const settings = { tickets: 30, delivery: null, audit: null };

    const preview = await retention.run({ dryRun: true, settings });
    expect(preview).toMatchObject({
      dryRun: true,
      tickets: 2,
      messages: 4,
      attachments: 2,
    });
    expect(await prisma.ticket.count()).toBe(5);

    const result = await retention.run({ settings });
    expect(result).toMatchObject({
      tickets: 1,
      ticketsSkipped: 1,
      messages: 2,
      attachments: 1,
      outbox: 1,
      filesFailed: 0,
    });
    expect(summarise(result)).toMatch(
      /^deleted 1 closed tickets .*kept 1 tickets with messages still in the outbox$/,
    );

    const left = (await prisma.ticket.findMany({ select: { id: true } }))
      .map((t) => t.id)
      .sort();
    expect(left).toEqual([sending.id, recent.id, open.id, newest.id].sort());
    expect(await prisma.message.count({ where: { ticketId: old.id } })).toBe(0);
    expect(
      await prisma.ticketStatusHistory.count({ where: { ticketId: old.id } }),
    ).toBe(0);
    expect(
      await prisma.ticketAssignment.count({ where: { ticketId: old.id } }),
    ).toBe(0);
    expect(await prisma.outboundMessageOutbox.count()).toBe(4);
    expect(storage.objects.has(old.key)).toBe(false);
    expect(storage.objects.has(sending.key)).toBe(true);

    // The ticket's history stays in the audit log, and the deletion is recorded.
    expect(await prisma.auditEvent.count({ where: { ticketId: old.id } })).toBe(
      1,
    );
    const purged = await prisma.auditEvent.findFirstOrThrow({
      where: { eventType: 'TICKETS_PURGED' },
    });
    expect(purged.metadata).toMatchObject({
      references: ['GSM-000001'],
      messages: 2,
      attachments: 1,
    });
    expect((await audits.verify()).brokenAt).toBeNull();

    // A second pass finds nothing new.
    expect(await retention.run({ settings })).toMatchObject({
      tickets: 0,
      ticketsSkipped: 1,
    });
  });

  it('counts stored files it could not delete, without keeping the rows', async () => {
    await makeTicket('GSM-000001', 'CLOSED', daysAgo(40));
    await makeTicket('GSM-000002', 'IN_PROGRESS', null);
    storage.failing.add('attachments/GSM-000001.pdf');
    const result = await retention.run({
      settings: { tickets: 30, delivery: null, audit: null },
    });
    expect(result).toMatchObject({
      tickets: 1,
      attachments: 1,
      filesFailed: 1,
    });
    expect(await prisma.attachment.count()).toBe(1);
  });

  it('deletes finished webhook events and outbox entries past the delivery period', async () => {
    const event = (providerId: string, status: string, createdAt: Date) =>
      prisma.inboundWebhookEvent.create({
        data: { providerId, rawPayload: { text: 'hi' }, status, createdAt },
      });
    await event('old-processed', 'PROCESSED', daysAgo(10));
    await event('old-ignored', 'IGNORED', daysAgo(10));
    await event('old-failed', 'FAILED', daysAgo(10));
    await event('new-processed', 'PROCESSED', daysAgo(1));
    const outbox = async (messageId: string, status: string, age: number) => {
      const row = await prisma.outboundMessageOutbox.create({
        data: { messageId, payload: {}, status },
      });
      await prisma.$executeRaw`UPDATE "OutboundMessageOutbox" SET "updatedAt" = ${daysAgo(age)} WHERE id = ${row.id}`;
    };
    await outbox('m1', 'SENT', 10);
    await outbox('m2', 'DISMISSED', 10);
    await outbox('m3', 'AMBIGUOUS', 10);
    await outbox('m4', 'SENT', 1);

    const result = await retention.run({
      settings: { tickets: null, delivery: 7, audit: null },
    });
    expect(result).toMatchObject({ webhookEvents: 2, outbox: 2 });
    expect(
      (await prisma.inboundWebhookEvent.findMany())
        .map((e) => e.providerId)
        .sort(),
    ).toEqual(['new-processed', 'old-failed']);
    expect(
      (await prisma.outboundMessageOutbox.findMany())
        .map((e) => e.messageId)
        .sort(),
    ).toEqual(['m3', 'm4']);
  });

  it('deletes the oldest audit events and the chain still verifies from the checkpoint', async () => {
    for (const n of [1, 2, 3])
      await audits.recordNow(null, 'system', 'TEST_EVENT', { n });
    const events = await prisma.auditEvent.findMany({
      orderBy: { createdAt: 'asc' },
    });
    const settings = { tickets: null, delivery: null, audit: 1 };

    // Cut-off just after the second event.
    const now = new Date(events[1].createdAt.getTime() + 1 + DAY);
    expect(await retention.run({ dryRun: true, now, settings })).toMatchObject({
      auditEvents: 2,
    });
    expect(await prisma.auditEvent.count()).toBe(3);
    expect(await retention.run({ now, settings })).toMatchObject({
      auditEvents: 2,
    });

    const left = await prisma.auditEvent.findMany({
      orderBy: { createdAt: 'asc' },
    });
    expect(left.map((e) => e.eventType)).toEqual([
      'TEST_EVENT',
      'AUDIT_EVENTS_PURGED',
    ]);
    expect(left[0].id).toBe(events[2].id);
    expect(left[1].metadata).toMatchObject({
      count: 2,
      lastHash: events[1].hash,
    });
    expect(await audits.verify()).toMatchObject({
      brokenAt: null,
      checked: 2,
      purgedThrough: events[1].createdAt.toISOString(),
    });

    // Deleting everything still leaves a verifiable chain, and new events link on.
    await retention.run({ now: new Date(Date.now() + 2 * DAY), settings });
    expect(
      (await prisma.auditEvent.findMany()).map((e) => e.eventType),
    ).toEqual(['AUDIT_EVENTS_PURGED']);
    await audits.recordNow(null, 'system', 'TEST_EVENT', { n: 4 });
    expect(await audits.verify()).toMatchObject({ brokenAt: null, checked: 2 });

    // Removing a kept event is still caught.
    const first = await prisma.auditEvent.findFirstOrThrow({
      orderBy: { createdAt: 'asc' },
    });
    // The database refuses it...
    await expect(
      prisma.auditEvent.delete({ where: { id: first.id } }),
    ).rejects.toThrow(/append-only/);
    // ...and someone able to bypass that (a superuser) is still caught.
    await prisma.$transaction([
      unlockAudit(prisma),
      prisma.auditEvent.delete({ where: { id: first.id } }),
    ]);
    expect((await audits.verify()).brokenAt).not.toBeNull();
  });

  it('does nothing when no period is set', async () => {
    await makeTicket('GSM-000001', 'CLOSED', daysAgo(4000));
    await makeTicket('GSM-000002', 'CLOSED', daysAgo(4000));
    const result = await retention.run({
      settings: { tickets: null, delivery: null, audit: null },
    });
    expect(result).toMatchObject({
      tickets: 0,
      webhookEvents: 0,
      outbox: 0,
      auditEvents: 0,
    });
    expect(await prisma.ticket.count()).toBe(2);
  });
});
