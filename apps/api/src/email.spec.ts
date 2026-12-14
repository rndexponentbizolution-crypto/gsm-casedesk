import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppService } from './app.service';
import { AuditService } from './audit.service';
import { EmailService, Mailer, MAX_EMAIL_ATTEMPTS } from './email';
import { emailSettings } from './email-settings';
import { MonitorService } from './monitor';
import { PrismaService } from './prisma.service';
import { RoutingService } from './routing';
import { ScannerService } from './scanner';
import { StorageService } from './storage';
import {
  AGENT_1,
  assertTestDatabase,
  JOSEPH,
  seedFixtures,
  SUP,
  unlockAudit,
} from './test-fixtures.jest';
import { MetaClient } from './whatsapp';

assertTestDatabase();
delete process.env.S3_BUCKET;
delete process.env.CLAMAV_HOST;

type Sent = { id: string; to: string; subject: string; body: string };

describe('Escalation email', () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let app: AppService;
  let email: EmailService;
  let monitor: MonitorService;
  let sent: Sent[] = [];
  let failures: Error[] = [];
  const mailer = {
    send: (message: Sent) => {
      const failure = failures.shift();
      if (failure) return Promise.reject(failure);
      sent.push(message);
      return Promise.resolve();
    },
  };
  const KEYS = [
    'EMAIL_ENABLED',
    'SMTP_USER',
    'SMTP_PASSWORD',
    'ESCALATION_EMAIL_TO',
    'SMTP_HOST',
    'SMTP_PORT',
    'EMAIL_FROM',
    'WEB_ORIGIN',
  ];
  const original = KEYS.map((key) => [key, process.env[key]] as const);

  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        AppService,
        AuditService,
        EmailService,
        MonitorService,
        PrismaService,
        RoutingService,
        ScannerService,
        StorageService,
        { provide: Mailer, useValue: mailer },
        { provide: MetaClient, useValue: {} },
      ],
    }).compile();
    await module.init();
    prisma = module.get(PrismaService);
    app = module.get(AppService);
    email = module.get(EmailService);
    monitor = module.get(MonitorService);
  });

  const wipe = () =>
    prisma.$transaction([
      unlockAudit(prisma),
      prisma.alert.deleteMany(),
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
    for (const key of KEYS) delete process.env[key];
    process.env.EMAIL_ENABLED = 'true';
    process.env.SMTP_USER = 'desk@example.test';
    process.env.SMTP_PASSWORD = 'secret';
    process.env.ESCALATION_EMAIL_TO = 'backoffice@example.test';
    sent = [];
    failures = [];
    await wipe();
    await seedFixtures(prisma);
  });

  afterAll(async () => {
    for (const [key, value] of original)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await wipe();
    await module.close();
  });

  const escalate = async () => {
    for (const text of ['Hi', 'PIN reset', 'Customer 0971234567'])
      await app.handleInbound({ phone: JOSEPH, text }, true);
    const { id } = await prisma.ticket.findFirstOrThrow();
    await app.updateCase(SUP, id, { details: { nrcNumber: '123456/10/1' } });
    await app.reply(SUP, id, 'Escalating', 'esc-above-threshold');
    return id;
  };
  const later = (ms: number) => new Date(Date.now() + ms);
  const status = async () =>
    (await prisma.emailOutbox.findFirstOrThrow()).status;

  it('emails the back office once, without identity documents or full numbers', async () => {
    const id = await escalate();
    expect((await app.ticket(SUP, id))!.escalationEmail).toMatchObject({
      status: 'PENDING',
    });
    await email.tick();
    await email.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('backoffice@example.test');
    const { reference } = await prisma.ticket.findFirstOrThrow();
    expect(sent[0].subject).toBe(`PIN Reset Above Threshold - ${reference}`);
    expect(sent[0].body).toContain('Customer number: …4567');
    expect(sent[0].body).toContain(`/tickets/all?ticket=${id}`);
    expect(sent[0].body).not.toContain('971234567');
    expect(sent[0].body).not.toContain(JOSEPH);
    expect(sent[0].body).not.toContain('123456/10/1');
    const after = (await app.ticket(SUP, id))!;
    expect(after.escalationEmail?.status).toBe('SENT');
    expect(after.audit.map((event) => event.type)).toContain(
      'ESCALATION_EMAIL_SENT',
    );
  });

  it('queues nothing while email is off', async () => {
    delete process.env.EMAIL_ENABLED;
    const id = await escalate();
    expect(await prisma.emailOutbox.count()).toBe(0);
    expect((await app.ticket(SUP, id))!).toMatchObject({
      status: 'ESCALATED',
      escalationEmail: null,
    });
  });

  it('retries temporary errors, alerting when they persist, then clears', async () => {
    await escalate();
    const error = Object.assign(new Error('Invalid login'), {
      code: 'EAUTH',
      responseCode: 535,
    });
    failures = [error, error, error];
    await email.tick();
    expect(await status()).toBe('PENDING');
    await email.tick(); // not due yet
    expect(failures).toHaveLength(2);
    await email.tick(later(60_000));
    await email.tick(later(10 * 60_000));
    await monitor.sweep();
    expect(
      await prisma.alert.count({ where: { key: 'condition:email' } }),
    ).toBe(1);
    await email.tick(later(30 * 60_000));
    expect(sent).toHaveLength(1);
    await monitor.sweep();
    expect(
      await prisma.alert.count({ where: { key: 'condition:email' } }),
    ).toBe(0);
    expect(
      await prisma.alert.count({
        where: { key: { startsWith: 'recovered:email' } },
      }),
    ).toBe(1);
  });

  it('gives up in the end; supervisors see it and can retry', async () => {
    await escalate();
    failures = Array.from(
      { length: MAX_EMAIL_ATTEMPTS },
      () => new Error('down'),
    );
    for (let i = 0; i < MAX_EMAIL_ATTEMPTS; i++)
      await email.tick(later(i * 60 * 60_000));
    expect(await status()).toBe('FAILED');
    await monitor.sweep();
    expect(
      await prisma.alert.count({ where: { key: { startsWith: 'email:' } } }),
    ).toBe(1);
    const [problem] = await email.problems(SUP);
    expect(problem).toMatchObject({
      status: 'FAILED',
      attempts: MAX_EMAIL_ATTEMPTS,
      error: 'down',
    });
    await expect(email.retry(AGENT_1, problem.id)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await email.retry(SUP, problem.id);
    await expect(email.retry(SUP, problem.id)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await email.tick();
    expect(sent).toHaveLength(1);
    expect(await email.problems(SUP)).toEqual([]);
  });

  it('fails at once when the address is refused', async () => {
    await escalate();
    failures = [
      Object.assign(new Error('No such user'), {
        code: 'EENVELOPE',
        responseCode: 550,
      }),
    ];
    await email.tick();
    expect(await status()).toBe('FAILED');
  });

  it('sends again after a worker died mid-send', async () => {
    await escalate();
    await prisma.emailOutbox.updateMany({ data: { status: 'SENDING' } });
    await email.tick();
    expect(sent).toHaveLength(0);
    await email.tick(later(6 * 60_000));
    expect(sent).toHaveLength(1);
  });

  it('is sent once by two instances', async () => {
    await escalate();
    const second = new EmailService(prisma, module.get(AuditService), mailer);
    await Promise.all([email.tick(), second.tick()]);
    expect(sent).toHaveLength(1);
  });

  it('goes with its ticket when the ticket is deleted', async () => {
    const id = await escalate();
    await prisma.message.deleteMany();
    await prisma.ticketAssignment.deleteMany();
    await prisma.ticketStatusHistory.deleteMany();
    await prisma.ticket.delete({ where: { id } });
    expect(await prisma.emailOutbox.count()).toBe(0);
  });
});

describe('email settings', () => {
  it('is off unless enabled, and complete when it is', () => {
    expect(emailSettings({})).toBeNull();
    expect(() => emailSettings({ EMAIL_ENABLED: 'true' })).toThrow(
      /SMTP_USER, SMTP_PASSWORD/,
    );
    expect(() =>
      emailSettings({
        EMAIL_ENABLED: 'true',
        SMTP_USER: 'a',
        SMTP_PASSWORD: 'b',
        SMTP_PORT: 'x',
      }),
    ).toThrow(/SMTP_PORT/);
    expect(
      emailSettings({
        EMAIL_ENABLED: 'true',
        SMTP_USER: 'a@b.test',
        SMTP_PASSWORD: 'abcd efgh ijkl mnop',
      }),
    ).toEqual({
      host: 'smtp.gmail.com',
      port: 465,
      user: 'a@b.test',
      password: 'abcdefghijklmnop',
      from: 'GSM CaseDesk <a@b.test>',
      to: 'gsm.backoffice@exponentbizolution.org',
    });
  });
});
