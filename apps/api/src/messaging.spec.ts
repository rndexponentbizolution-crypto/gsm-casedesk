import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppService } from './app.service';
import { AuditService } from './audit.service';
import { MessagingService } from './messaging.service';
import { RoutingService } from './routing';
import { PrismaService } from './prisma.service';
import { ScannerService } from './scanner';
import { StorageService } from './storage';
import {
  BLOCKED_TEXT,
  UnregisteredSendersService,
  WARNING_TEXT,
} from './unregistered';
import { MetaClient, MetaError, type WhatsAppTemplate } from './whatsapp';

import {
  ADMIN,
  AGENT_1,
  AGENT_2,
  assertTestDatabase,
  JOSEPH,
  seedFixtures,
  SUP,
  unlockAudit,
} from './test-fixtures.jest';

// Live-mode messaging against the separate *_test database, with Meta faked out.
assertTestDatabase();

const BACK_OFFICE = { [AGENT_1.id]: AGENT_1, [AGENT_2.id]: AGENT_2 };

/** Stands in for Meta. Queue results per call; default is success. */
class FakeMeta {
  sent: Array<Record<string, unknown>> = [];
  uploads: string[] = [];
  failures: Error[] = [];
  blocks: Array<[string, boolean]> = [];
  downloads = 0;
  private seq = 0;
  send(message: Record<string, unknown>) {
    const failure = this.failures.shift();
    if (failure) return Promise.reject(failure);
    this.sent.push(message);
    return Promise.resolve(`wamid.test.${++this.seq}.${Date.now()}`);
  }
  uploadMedia(_file: Buffer, _mime: string, filename: string) {
    this.uploads.push(filename);
    return Promise.resolve('META-MEDIA-1');
  }
  blockUser(phone: string, unblock = false) {
    this.blocks.push([phone, unblock]);
    return Promise.resolve();
  }
  downloadMedia() {
    this.downloads++;
    return Promise.resolve({
      body: Buffer.from('%PDF-1.4 fake'),
      mimeType: 'application/pdf',
    });
  }
}

class MemoryStorage {
  objects = new Map<string, Buffer>();
  put(key: string, body: Buffer) {
    this.objects.set(key, body);
    return Promise.resolve(key);
  }
  get(key: string) {
    return Promise.resolve(this.objects.get(key)!);
  }
}

let seq = 0;
const webhookFor = (message: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            messages: [
              {
                from: JOSEPH.slice(1),
                id: `wamid.in.${++seq}.${Date.now()}`,
                ...message,
              },
            ],
          },
        },
      ],
    },
  ],
});

describe('Live messaging', () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let app: AppService;
  let messaging: MessagingService;
  let audits: AuditService;
  let unregistered: UnregisteredSendersService;
  let meta: FakeMeta;
  const saved = { ...process.env };

  /** Inbound text from Joseph through the webhook, then one worker pass. */
  const inbound = async (message: Record<string, unknown>) => {
    await messaging.receiveWebhook(webhookFor(message));
    await messaging.tick();
  };
  const ticketOf = async () =>
    (await prisma.ticket.findFirstOrThrow({ orderBy: { createdAt: 'desc' } }))
      .id;
  /** Walks the bot to an assigned PIN reset. */
  const openPinReset = async () => {
    await inbound({ type: 'text', text: { body: 'Hi' } });
    await inbound({
      type: 'interactive',
      interactive: {
        type: 'list_reply',
        list_reply: { id: 'PIN_RESET', title: 'PIN reset' },
      },
    });
    await inbound({
      type: 'text',
      text: { body: 'Customer 0971234567, NRC attached' },
    });
    return ticketOf();
  };

  beforeAll(async () => {
    meta = new FakeMeta();
    module = await Test.createTestingModule({
      providers: [
        AppService,
        AuditService,
        MessagingService,
        PrismaService,
        RoutingService,
        ScannerService,
        UnregisteredSendersService,
      ],
    })
      .useMocker((token) => {
        if (token === StorageService) return new MemoryStorage();
        if (token === MetaClient) return meta;
      })
      .compile();
    prisma = module.get(PrismaService);
    app = module.get(AppService);
    messaging = module.get(MessagingService);
    audits = module.get(AuditService);
    unregistered = module.get(UnregisteredSendersService);
    await prisma.$connect();
    await seedFixtures(prisma);
  });

  beforeEach(async () => {
    process.env.SIMULATION_ENABLED = 'false';
    delete process.env.CLAMAV_HOST;
    meta.sent = [];
    meta.uploads = [];
    meta.failures = [];
    meta.blocks = [];
    meta.downloads = 0;
    await prisma.$transaction([
      unlockAudit(prisma),
      prisma.outboundMessageOutbox.deleteMany(),
      prisma.inboundWebhookEvent.deleteMany(),
      prisma.unregisteredSender.deleteMany(),
      prisma.auditEvent.deleteMany(),
      prisma.ticketStatusHistory.deleteMany(),
      prisma.ticketAssignment.deleteMany(),
      prisma.attachment.deleteMany(),
      prisma.message.deleteMany(),
      prisma.ticket.deleteMany(),
      prisma.conversation.deleteMany(),
      prisma.whatsAppContact.deleteMany(),
    ]);
  });

  afterAll(async () => {
    process.env = saved;
    await module.close();
  });

  it('turns a webhook message into a ticket and sends the bot menu through Meta', async () => {
    await inbound({ type: 'text', text: { body: 'Hi' } });
    const ticket = await app.ticket(SUP, await ticketOf());
    expect(
      ticket!.messages.map((m) => [m.direction, m.state, m.simulated]),
    ).toEqual([
      ['INBOUND', 'DELIVERED', false],
      ['OUTBOUND', 'SENT', false],
    ]);
    expect(meta.sent).toHaveLength(1);
    expect(meta.sent[0]).toMatchObject({
      to: '260970000001',
      type: 'interactive',
    });
    const event = await prisma.inboundWebhookEvent.findFirstOrThrow();
    expect(event.status).toBe('PROCESSED');
  });

  it('drops Meta re-deliveries of the same message', async () => {
    const payload = webhookFor({ type: 'text', text: { body: 'Hi' } });
    await messaging.receiveWebhook(payload);
    await messaging.receiveWebhook(payload);
    await messaging.tick();
    expect(await prisma.inboundWebhookEvent.count()).toBe(1);
    expect(
      await prisma.message.count({ where: { direction: 'INBOUND' } }),
    ).toBe(1);
  });

  it('ignores numbers that are not registered field agents', async () => {
    await messaging.receiveWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    from: '15550001111',
                    id: 'wamid.stranger',
                    type: 'text',
                    text: { body: 'hello' },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    await messaging.tick();
    const event = await prisma.inboundWebhookEvent.findFirstOrThrow();
    expect(event.status).toBe('IGNORED');
    expect(await prisma.ticket.count()).toBe(0);
    expect(meta.sent).toMatchObject([
      { to: '15550001111', text: { body: WARNING_TEXT } },
    ]);
  });

  it('warns numbers that are not on the allowlist, then blocks and reports them on the third message', async () => {
    const stranger = async (n: number, extra: Record<string, unknown> = {}) => {
      await messaging.receiveWebhook({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    {
                      from: '15550001111',
                      id: `wamid.stranger.${n}`,
                      type: 'text',
                      text: { body: `hello ${n}` },
                      ...extra,
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      await messaging.tick();
    };
    await stranger(1);
    await stranger(2);
    expect(
      meta.sent.map((m) => [m.to, (m.text as { body: string }).body]),
    ).toEqual([
      ['15550001111', WARNING_TEXT],
      ['15550001111', WARNING_TEXT],
    ]);
    expect(meta.blocks).toEqual([]);

    await stranger(3);
    expect(meta.sent.at(-1)).toMatchObject({
      to: '15550001111',
      text: { body: BLOCKED_TEXT },
    });
    expect(meta.blocks).toEqual([['+15550001111', false]]);
    const sender = await prisma.unregisteredSender.findUniqueOrThrow({
      where: { phone: '+15550001111' },
    });
    expect(sender).toMatchObject({
      messageCount: 3,
      metaBlocked: true,
      lastText: 'hello 3',
    });
    expect(sender.blockedAt).not.toBeNull();
    const events = await prisma.auditEvent.findMany({
      where: { eventType: { startsWith: 'UNREGISTERED_NUMBER' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((e) => e.eventType)).toEqual([
      'UNREGISTERED_NUMBER_WARNED',
      'UNREGISTERED_NUMBER_WARNED',
      'UNREGISTERED_NUMBER_BLOCKED',
    ]);

    // After that: no replies, and files they send are never downloaded.
    meta.sent = [];
    await stranger(4, {
      type: 'document',
      document: {
        id: 'MEDIA-X',
        mime_type: 'application/pdf',
        filename: 'x.pdf',
      },
    });
    expect(meta.sent).toEqual([]);
    expect(meta.downloads).toBe(0);
    expect(await prisma.ticket.count()).toBe(0);

    // The report: administrators see it and can acknowledge it.
    expect(await unregistered.list(ADMIN)).toMatchObject({
      limit: 3,
      unreviewed: 1,
    });
    await expect(unregistered.list(AGENT_1)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await unregistered.review(ADMIN, sender.id);
    expect((await unregistered.list(ADMIN)).unreviewed).toBe(0);

    // Unblocking lifts the Meta block and starts the count again.
    await unregistered.unblock(ADMIN, sender.id);
    expect(meta.blocks.at(-1)).toEqual(['+15550001111', true]);
    expect(await prisma.unregisteredSender.count()).toBe(0);
  });

  it('treats a deactivated field agent as not on the allowlist', async () => {
    await prisma.fieldAgent.update({
      where: { phone: JOSEPH },
      data: { active: false },
    });
    try {
      await inbound({ type: 'text', text: { body: 'Hi' } });
      expect(await prisma.ticket.count()).toBe(0);
      expect(meta.sent).toMatchObject([{ text: { body: WARNING_TEXT } }]);
    } finally {
      await prisma.fieldAgent.update({
        where: { phone: JOSEPH },
        data: { active: true },
      });
    }
  });

  it('queues staff replies, retries temporary errors with backoff, then sends', async () => {
    const id = await openPinReset();
    meta.sent = [];
    meta.failures = [new MetaError('Meta API 500', 500)];
    await app.reply(AGENT_1, id, 'On it');
    await messaging.tick();
    const row = await prisma.outboundMessageOutbox.findFirstOrThrow({
      where: { status: { not: 'SENT' } },
    });
    expect(row).toMatchObject({ status: 'PENDING', retryCount: 1 });
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    // Not due yet, whatever the database's time zone: another pass must not send it.
    await messaging.tick();
    expect(
      (
        await prisma.outboundMessageOutbox.findUniqueOrThrow({
          where: { id: row.id },
        })
      ).status,
    ).toBe('PENDING');
    // The supervisor view shows it while it is retrying.
    const ops = await messaging.operations(SUP);
    expect(ops.outbound.map((o) => o.id)).toContain(row.id);

    await prisma.outboundMessageOutbox.update({
      where: { id: row.id },
      data: { nextAttemptAt: new Date() },
    });
    await messaging.tick();
    const message = await prisma.message.findUniqueOrThrow({
      where: { id: row.messageId },
    });
    expect(message.state).toBe('SENT');
    expect(message.providerId).toMatch(/^wamid\./);
    expect(meta.sent.at(-1)).toMatchObject({
      type: 'text',
      text: { body: 'On it' },
    });
    const types = (
      await prisma.auditEvent.findMany({ where: { ticketId: id } })
    ).map((e) => e.eventType);
    expect(types).toEqual(
      expect.arrayContaining(['MESSAGE_QUEUED', 'MESSAGE_SENT']),
    );
  });

  it('fails permanently on a permanent Meta error; a supervisor can retry or dismiss', async () => {
    const id = await openPinReset();
    meta.failures = [new MetaError('Re-engagement required', 400, 131047)];
    await app.reply(AGENT_1, id, 'Hello again');
    await messaging.tick();
    const failed = await prisma.outboundMessageOutbox.findFirstOrThrow({
      where: { status: 'FAILED' },
    });
    expect(
      (
        await prisma.message.findUniqueOrThrow({
          where: { id: failed.messageId },
        })
      ).state,
    ).toBe('FAILED');
    expect((await app.dashboard(SUP)).failedOutbound).toBe(1);

    await expect(
      messaging.retryOutbound(AGENT_1, failed.id),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await messaging.retryOutbound(SUP, failed.id);
    await messaging.tick();
    expect(
      (
        await prisma.outboundMessageOutbox.findUniqueOrThrow({
          where: { id: failed.id },
        })
      ).status,
    ).toBe('SENT');

    meta.failures = [new MetaError('Bad recipient', 400, 131026)];
    await app.reply(AGENT_1, id, 'One more');
    await messaging.tick();
    const second = await prisma.outboundMessageOutbox.findFirstOrThrow({
      where: { status: 'FAILED' },
    });
    await messaging.dismissOutbound(SUP, second.id);
    expect(
      (
        await prisma.outboundMessageOutbox.findUniqueOrThrow({
          where: { id: second.id },
        })
      ).status,
    ).toBe('DISMISSED');
    const types = (
      await prisma.auditEvent.findMany({ where: { ticketId: id } })
    ).map((e) => e.eventType);
    expect(types).toEqual(
      expect.arrayContaining([
        'MESSAGE_FAILED',
        'OUTBOUND_RETRIED',
        'OUTBOUND_DISMISSED',
      ]),
    );
  });

  it('marks a send interrupted mid-flight as ambiguous instead of re-sending it', async () => {
    const id = await openPinReset();
    await app.reply(AGENT_1, id, 'Checking');
    const row = await prisma.outboundMessageOutbox.findFirstOrThrow({
      where: { status: 'PENDING' },
    });
    // Simulate a worker that claimed it and died ten minutes ago.
    await prisma.$executeRaw`UPDATE "OutboundMessageOutbox" SET status = 'SENDING', "updatedAt" = (now() AT TIME ZONE 'UTC') - interval '10 minutes' WHERE id = ${row.id}`;
    const before = meta.sent.length;
    await messaging.tick();
    expect(
      (
        await prisma.outboundMessageOutbox.findUniqueOrThrow({
          where: { id: row.id },
        })
      ).status,
    ).toBe('AMBIGUOUS');
    expect(
      (await prisma.message.findUniqueOrThrow({ where: { id: row.messageId } }))
        .state,
    ).toBe('AMBIGUOUS');
    expect(meta.sent.length).toBe(before);
  });

  it('applies delivery receipts in order and never moves a message backwards', async () => {
    await inbound({ type: 'text', text: { body: 'Hi' } });
    const bot = await prisma.message.findFirstOrThrow({
      where: { direction: 'OUTBOUND' },
    });
    const receipt = (status: string) => ({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [{ value: { statuses: [{ id: bot.providerId, status }] } }],
        },
      ],
    });
    await messaging.receiveWebhook(receipt('read'));
    await messaging.receiveWebhook(receipt('delivered'));
    expect(
      (await prisma.message.findUniqueOrThrow({ where: { id: bot.id } })).state,
    ).toBe('READ');
  });

  it('stores inbound media; only people who can see the ticket can download it', async () => {
    const id = await openPinReset();
    await inbound({
      type: 'document',
      document: {
        id: 'MEDIA-IN-1',
        mime_type: 'application/pdf',
        filename: 'nrc front.pdf',
      },
    });
    const ticket = await app.ticket(SUP, id);
    const file = ticket!.messages.flatMap((m) => m.attachments)[0];
    expect(file).toMatchObject({
      name: 'nrc front.pdf',
      mimeType: 'application/pdf',
      scanStatus: 'NOT_SCANNED',
      available: true,
    });

    const assignee = ticket!.assignedUserId!;
    const other = assignee === AGENT_1.id ? AGENT_2 : AGENT_1;
    const download = await app.attachment(BACK_OFFICE[assignee], file.id);
    expect(download.body.toString()).toBe('%PDF-1.4 fake');
    await expect(app.attachment(other, file.id)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    const types = (
      await prisma.auditEvent.findMany({ where: { ticketId: id } })
    ).map((e) => e.eventType);
    expect(types).toEqual(
      expect.arrayContaining(['ATTACHMENT_DOWNLOADED', 'ACCESS_DENIED']),
    );
  });

  it('sends staff files through Meta and refuses types WhatsApp cannot carry', async () => {
    const id = await openPinReset();
    const assignee = (await app.ticket(SUP, id))!.assignedUserId!;
    await expect(
      app.sendMedia(BACK_OFFICE[assignee], id, {
        buffer: Buffer.from('<html>'),
        originalname: 'x.html',
        mimetype: 'text/html',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await app.sendMedia(
      BACK_OFFICE[assignee],
      id,
      {
        buffer: Buffer.from('%PDF'),
        originalname: 'form.pdf',
        mimetype: 'application/pdf',
      },
      'Please sign',
    );
    await messaging.tick();
    expect(meta.uploads).toEqual(['form.pdf']);
    expect(meta.sent.at(-1)).toMatchObject({
      type: 'document',
      document: {
        id: 'META-MEDIA-1',
        caption: 'Please sign',
        filename: 'form.pdf',
      },
    });
  });

  it('after 24 hours of silence refuses free text and files, and sends an approved template', async () => {
    const id = await openPinReset();
    const assignee = BACK_OFFICE[(await app.ticket(SUP, id))!.assignedUserId!];
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await prisma.message.updateMany({
      where: { direction: 'INBOUND' },
      data: { createdAt: dayAgo },
    });
    meta.sent = [];

    await expect(app.reply(assignee, id, 'Still there?')).rejects.toThrow(
      /approved template/,
    );
    await expect(
      app.sendMedia(assignee, id, {
        buffer: Buffer.from('%PDF'),
        originalname: 'f.pdf',
        mimetype: 'application/pdf',
      }),
    ).rejects.toThrow(/approved template/);
    expect(
      await prisma.outboundMessageOutbox.count({
        where: { status: 'PENDING' },
      }),
    ).toBe(0);

    const template: WhatsAppTemplate = {
      name: 'case_follow_up',
      language: 'en',
      category: 'UTILITY',
      header: null,
      body: 'Hi {{1}}, we need more information on case {{2}}.',
      footer: 'GSM Back Office',
      headerMedia: null,
      fields: [
        { part: 'body', key: '1', label: '{{1}}' },
        { part: 'body', key: '2', label: '{{2}}' },
      ],
      named: false,
      sendable: true,
      reason: null,
    };
    const reference = (await app.ticket(SUP, id))!.reference;
    const ticket = await app.sendTemplate(assignee, id, template, [
      'Joseph',
      reference,
    ]);
    expect(ticket.messages.at(-1)).toMatchObject({
      body: `Hi Joseph, we need more information on case ${reference}.\n\nGSM Back Office`,
      whatsappTemplate: 'case_follow_up (en)',
      state: 'PENDING',
    });
    await messaging.tick();
    expect(meta.sent.at(-1)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '260970000001',
      type: 'template',
      template: {
        name: 'case_follow_up',
        language: { code: 'en' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Joseph' },
              { type: 'text', text: reference },
            ],
          },
        ],
      },
    });
    const types = (
      await prisma.auditEvent.findMany({ where: { ticketId: id } })
    ).map((e) => e.eventType);
    expect(types).toEqual(
      expect.arrayContaining(['TEMPLATE_SUBMITTED', 'MESSAGE_SENT']),
    );

    // A template with a document header, a body variable and a link variable.
    const form: WhatsAppTemplate = {
      ...template,
      name: 'form',
      body: 'Hi {{1}}',
      footer: null,
      headerMedia: 'document',
      fields: [
        { part: 'body', key: '1', label: '{{1}}' },
        {
          part: 'button',
          key: '1',
          label: 'Open',
          index: 1,
          text: 'Open',
          url: 'https://x.example/{{1}}',
        },
      ],
    };
    const pdf = {
      buffer: Buffer.from('%PDF'),
      originalname: 'form.pdf',
      mimetype: 'application/pdf',
    };
    await expect(
      app.sendTemplate(assignee, id, form, ['J', 'A1']),
    ).rejects.toThrow(/needs a file/);
    await expect(
      app.sendTemplate(assignee, id, form, ['J', 'A1'], {
        ...pdf,
        mimetype: 'image/png',
      }),
    ).rejects.toThrow(/needs a file of type document/);
    const sent = await app.sendTemplate(assignee, id, form, ['J', 'A1'], pdf);
    expect(sent.messages.at(-1)).toMatchObject({
      body: 'Hi J\n\nOpen: https://x.example/A1',
      mediaType: 'document',
      attachments: [expect.objectContaining({ name: 'form.pdf' })],
    });
    await messaging.tick();
    expect(meta.uploads).toEqual(['form.pdf']);
    expect(meta.sent.at(-1)).toMatchObject({
      type: 'template',
      template: {
        components: [
          {
            type: 'header',
            parameters: [
              {
                type: 'document',
                document: { id: 'META-MEDIA-1', filename: 'form.pdf' },
              },
            ],
          },
          { type: 'body', parameters: [{ type: 'text', text: 'J' }] },
          {
            type: 'button',
            sub_type: 'url',
            index: '1',
            parameters: [{ type: 'text', text: 'A1' }],
          },
        ],
      },
    });

    // The field agent answers: the window reopens and free text works again.
    await inbound({ type: 'text', text: { body: 'Yes, here' } });
    await expect(app.reply(assignee, id, 'Thanks')).resolves.toBeDefined();
  });

  it('retries a failed inbound event on request', async () => {
    await messaging.receiveWebhook(
      webhookFor({ type: 'text', text: { body: 'Hi' } }),
    );
    const event = await prisma.inboundWebhookEvent.findFirstOrThrow();
    await prisma.inboundWebhookEvent.update({
      where: { id: event.id },
      data: { status: 'FAILED', error: 'boom' },
    });
    expect(
      (await messaging.operations(SUP)).inbound.map((e) => e.id),
    ).toContain(event.id);
    expect((await app.dashboard(SUP)).stuckInbound).toBe(1);
    await messaging.retryInbound(SUP, event.id);
    await messaging.tick();
    expect(
      (
        await prisma.inboundWebhookEvent.findUniqueOrThrow({
          where: { id: event.id },
        })
      ).status,
    ).toBe('PROCESSED');
  });

  it('detects tampering with the audit chain', async () => {
    await openPinReset();
    const clean = await audits.verify();
    expect(clean.brokenAt).toBeNull();
    expect(clean.checked).toBeGreaterThan(3);
    expect(clean.linkOnly).toBe(0);
    const victim = await prisma.auditEvent.findFirstOrThrow({
      where: { eventType: 'PIN_RESET_ROUTED' },
    });
    await prisma.$transaction([
      unlockAudit(prisma),
      prisma.auditEvent.update({
        where: { id: victim.id },
        data: { metadata: { ...(victim.metadata as object), slaMinutes: 60 } },
      }),
    ]);
    const broken = await audits.verify();
    expect(broken.brokenAt).toBe(victim.id);
    // Put it back so the local database's chain stays intact after the run.
    await prisma.$transaction([
      unlockAudit(prisma),
      prisma.auditEvent.update({
        where: { id: victim.id },
        data: { metadata: victim.metadata as object },
      }),
    ]);
    expect((await audits.verify()).brokenAt).toBeNull();
  });
});
