import { AuditExportService, verifyExport } from './audit-export';
import { AuditService } from './audit.service';
import {
  DriveFilingService,
  filedName,
  ticketFolderName,
} from './drive-filing';
import { DriveApi, DriveError } from './google-drive';
import { lusaka } from './lusaka';
import { PrismaService } from './prisma.service';
import { RetentionService } from './retention';
import { DriveStore, StorageService } from './storage';
import {
  assertTestDatabase,
  JOSEPH,
  seedFixtures,
  unlockAudit,
} from './test-fixtures.jest';

// Runs against the separate *_test database.
assertTestDatabase();

const DAY = 24 * 60 * 60 * 1000;

interface Node {
  name: string;
  parent: string | null;
  folder: boolean;
  body?: Buffer;
  mimeType?: string;
}

/** Google Drive in memory, with the same rules CaseDesk relies on. */
class FakeDrive implements DriveApi {
  nodes = new Map<string, Node>([
    ['root', { name: 'CaseDesk', parent: null, folder: true }],
  ]);
  private next = 0;
  failMoves = 0;

  private child(parent: string, name: string) {
    for (const [id, node] of this.nodes)
      if (node.parent === parent && node.name === name && node.folder)
        return id;
    const id = `folder-${++this.next}`;
    this.nodes.set(id, { name, parent, folder: true });
    return id;
  }

  folder(path: string[]) {
    let id = 'root';
    for (const name of path) id = this.child(id, name);
    return Promise.resolve(id);
  }

  upload(parentId: string, name: string, mimeType: string, body: Buffer) {
    if (!this.nodes.has(parentId))
      return Promise.reject(new DriveError('not found', 404));
    const id = `file-${++this.next}`;
    this.nodes.set(id, {
      name,
      parent: parentId,
      folder: false,
      body,
      mimeType,
    });
    return Promise.resolve(id);
  }

  download(fileId: string) {
    const node = this.nodes.get(fileId);
    return node?.body
      ? Promise.resolve(node.body)
      : Promise.reject(new DriveError('not found', 404));
  }

  move(fileId: string, parentId: string, name?: string) {
    if (this.failMoves > 0) {
      this.failMoves--;
      return Promise.reject(new DriveError('Drive is down', 503));
    }
    const node = this.nodes.get(fileId);
    if (!node || !this.nodes.has(parentId))
      return Promise.reject(new DriveError('not found', 404));
    const old = node.parent;
    node.parent = parentId;
    if (name) node.name = name;
    return Promise.resolve(old && old !== parentId ? [old] : []);
  }

  isEmpty(folderId: string) {
    return Promise.resolve(
      ![...this.nodes.values()].some((node) => node.parent === folderId),
    );
  }

  remove(fileId: string) {
    this.nodes.delete(fileId);
    return Promise.resolve();
  }

  forgetFolders() {}

  /** "2026/12 December/GSM-000001 PIN reset/01 ..." for a node. */
  path(id: string): string {
    const node = this.nodes.get(id);
    if (!node || id === 'root') return '';
    const above = node.parent ? this.path(node.parent) : '';
    return above ? `${above}/${node.name}` : node.name;
  }

  files() {
    return [...this.nodes.entries()]
      .filter(([, node]) => !node.folder)
      .map(([id]) => this.path(id))
      .sort();
  }

  folders() {
    return [...this.nodes.entries()]
      .filter(([id, node]) => node.folder && id !== 'root')
      .map(([id]) => this.path(id))
      .sort();
  }
}

describe('Drive naming', () => {
  it('names folders by ticket and files by order, sender and Lusaka time', () => {
    expect(ticketFolderName('GSM-000123', 'PIN_RESET')).toBe(
      'GSM-000123 PIN reset',
    );
    expect(ticketFolderName('GSM-000123', null)).toBe('GSM-000123');
    expect(ticketFolderName('GSM-000123', 'OTHER')).toBe('GSM-000123');
    // 07:41 UTC is 09:41 in Lusaka.
    const at = new Date('2026-12-10T07:41:00Z');
    expect(filedName(3, 'INBOUND', at, 'image', 'image/jpeg')).toBe(
      '03 Field agent 2026-12-10 09.41 - image.jpg',
    );
    expect(filedName(12, 'OUTBOUND', at, 'letter.pdf', 'application/pdf')).toBe(
      '12 Staff 2026-12-10 09.41 - letter.pdf',
    );
    expect(lusaka(new Date('2026-12-31T22:30:00Z'))).toMatchObject({
      year: '2027',
      monthFolder: '01 January',
      date: '2027-01-01',
    });
  });
});

describe('Google Drive storage', () => {
  let prisma: PrismaService;
  let audits: AuditService;
  let drive: FakeDrive;
  let storage: StorageService;
  let filing: DriveFilingService;
  let exporter: AuditExportService;
  let conversationId: string;

  const clean = () =>
    prisma.$transaction([
      unlockAudit(prisma),
      prisma.auditExport.deleteMany(),
      prisma.outboundMessageOutbox.deleteMany(),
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

  /** Stores a file the way CaseDesk does and attaches it to a new message. */
  const receive = async (
    ticketId: string,
    name: string,
    options: {
      direction?: 'INBOUND' | 'OUTBOUND';
      scanStatus?: string;
      at?: Date;
    } = {},
  ) => {
    const key = await storage.put(
      'attachments/x',
      Buffer.from(name),
      'image/jpeg',
      name,
    );
    await prisma.message.create({
      data: {
        ticketId,
        conversationId,
        direction: options.direction ?? 'INBOUND',
        createdAt: options.at,
        attachments: {
          create: {
            name,
            mimeType: 'image/jpeg',
            size: name.length,
            storageKey: key,
            scanStatus: options.scanStatus ?? 'CLEAN',
            createdAt: options.at,
          },
        },
      },
    });
    return key;
  };

  const ticket = (
    reference: string,
    queryType: string | null,
    createdAt = new Date('2026-12-10T07:00:00Z'),
  ) =>
    prisma.ticket.create({
      data: {
        reference,
        conversationId,
        subject: reference,
        queryType,
        createdAt,
      },
    });

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    await seedFixtures(prisma);
    audits = new AuditService(prisma);
  });

  beforeEach(async () => {
    await clean();
    drive = new FakeDrive();
    delete process.env.S3_BUCKET;
    storage = new StorageService();
    // As if GOOGLE_DRIVE_* were set, but talking to the fake.
    Object.assign(storage, {
      store: new DriveStore(drive),
      kind: 'drive',
      drive,
    });
    filing = new DriveFilingService(prisma, storage);
    exporter = new AuditExportService(prisma, storage);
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

  afterAll(async () => {
    await clean();
    await prisma.$disconnect();
  });

  it('keeps new files in Incoming, then files them by month and ticket', async () => {
    const first = await ticket('GSM-000001', null);
    const t0 = new Date('2026-12-10T07:41:00Z');
    const key = await receive(first.id, 'IMG_1.jpg', { at: t0 });
    expect(key).toMatch(/^gdrive:file-/);
    expect(drive.files()).toEqual([
      expect.stringMatching(
        /^Incoming\/\d{4}-\d\d-\d\d \d\d\.\d\d IMG_1\.jpg$/,
      ),
    ]);
    // Staff can open it straight away, before it is filed.
    expect((await storage.get(key)).toString()).toBe('IMG_1.jpg');

    expect(await filing.sweep()).toBe(1);
    // The query type became known afterwards: same folder, not a second one.
    await prisma.ticket.update({
      where: { id: first.id },
      data: { queryType: 'PIN_RESET' },
    });
    await receive(first.id, 'IMG_2', { at: new Date(t0.getTime() + 60_000) });
    await receive(first.id, 'reply.jpg', {
      direction: 'OUTBOUND',
      at: new Date(t0.getTime() + 120_000),
    });
    const second = await ticket('GSM-000002', 'PIN_RESET');
    await receive(second.id, 'nrc.jpg', { at: t0 });
    await receive(second.id, 'virus.exe', {
      scanStatus: 'SCAN_FAILED',
      at: t0,
    });
    expect(await filing.sweep()).toBe(4);
    expect(await filing.sweep()).toBe(0);

    expect(drive.files()).toEqual([
      '2026/12 December/GSM-000001/01 Field agent 2026-12-10 09.41 - IMG_1.jpg',
      '2026/12 December/GSM-000001/02 Field agent 2026-12-10 09.42 - IMG_2.jpg',
      '2026/12 December/GSM-000001/03 Staff 2026-12-10 09.43 - reply.jpg',
      '2026/12 December/GSM-000002 PIN reset/01 Field agent 2026-12-10 09.41 - nrc.jpg',
      'Quarantine/GSM-000002 - virus.exe',
    ]);
    expect(await prisma.attachment.count({ where: { filedAt: null } })).toBe(0);
    // Still readable from CaseDesk after the move.
    expect((await storage.get(key)).toString()).toBe('IMG_1.jpg');
  });

  it('tries a file again later when Drive fails, without holding up others', async () => {
    const one = await ticket('GSM-000001', 'PIN_RESET');
    await receive(one.id, 'a.jpg');
    await receive(one.id, 'b.jpg');
    drive.failMoves = 1;
    expect(await filing.sweep()).toBe(1);
    expect(await prisma.attachment.count({ where: { filedAt: null } })).toBe(1);
    // Not retried within 5 minutes.
    expect(await filing.sweep()).toBe(0);
  });

  it('moves a purged ticket’s files to the retention archive and removes its empty folder', async () => {
    const old = await ticket('GSM-000001', 'PIN_RESET');
    await prisma.ticket.update({
      where: { id: old.id },
      data: { status: 'CLOSED', closedAt: new Date(Date.now() - 40 * DAY) },
    });
    await receive(old.id, 'nrc.jpg', { at: new Date('2026-12-10T07:41:00Z') });
    await ticket('GSM-000002', null); // the newest reference is always kept
    await filing.sweep();

    const retention = new RetentionService(prisma, audits, storage);
    const result = await retention.run({
      settings: { tickets: 30, delivery: 30, audit: null },
    });
    expect(result).toMatchObject({
      tickets: 1,
      attachments: 1,
      filesArchived: 1,
      filesFailed: 0,
    });
    const today = lusaka(new Date()).date;
    expect(drive.files()).toEqual([
      `Retention archive/${today}/GSM-000001/01 Field agent 2026-12-10 09.41 - nrc.jpg`,
    ]);
    expect(drive.folders()).not.toContain(
      '2026/12 December/GSM-000001 PIN reset',
    );

    process.env.DRIVE_RETENTION_MODE = 'delete';
    try {
      const another = await ticket('GSM-000003', null);
      await prisma.ticket.update({
        where: { id: another.id },
        data: { status: 'CLOSED', closedAt: new Date(Date.now() - 40 * DAY) },
      });
      await receive(another.id, 'x.jpg');
      await ticket('GSM-000004', null);
      await retention.run({
        settings: { tickets: 30, delivery: 30, audit: null },
      });
      expect(drive.files()).toHaveLength(1); // only the earlier archived file
    } finally {
      delete process.env.DRIVE_RETENTION_MODE;
    }
  });

  it('copies the audit log to Drive in files that chain together and can be checked', async () => {
    await audits.recordNow(null, 'system', 'TEST_ONE', { n: 1 });
    await audits.recordNow(null, 'system', 'TEST_TWO', { n: 2 });
    const now = new Date('2026-12-10T08:00:00Z');
    const [first] = await exporter.exportAll(now);
    expect(first).toMatchObject({
      fileName: '2026-12-10 10.00 audit log (2 events).jsonl',
      count: 2,
    });
    expect(await exporter.exportAll(now)).toEqual([]); // nothing new

    await audits.recordNow(null, 'system', 'TEST_THREE', { n: 3 });
    const [second] = await exporter.exportAll(new Date('2026-12-10T09:00:00Z'));
    expect(second.fileName).toBe('2026-12-10 11.00 audit log (1 event).jsonl');
    expect(drive.files()).toEqual([
      'Audit log/2026/12 December/2026-12-10 10.00 audit log (2 events).jsonl',
      'Audit log/2026/12 December/2026-12-10 11.00 audit log (1 event).jsonl',
    ]);

    const files = await Promise.all(
      (
        await prisma.auditExport.findMany({
          orderBy: { throughCreatedAt: 'asc' },
        })
      ).map(async (row) => (await drive.download(row.driveFileId)).toString()),
    );
    const checks = files.map(verifyExport);
    expect(checks.map((check) => check.ok)).toEqual([true, true]);
    expect(checks[0].previousHash).toBeNull();
    expect(checks[1].previousHash).toBe(checks[0].lastHash);

    // An edited copy is caught.
    const edited = files[0].replace('"n":1', '"n":9');
    expect(verifyExport(edited)).toMatchObject({
      ok: false,
      problem: expect.stringMatching(
        /hash does not match/,
      ) as unknown as string,
    });
    // So is a removed line.
    const lines = files[0].trim().split('\n');
    expect(
      verifyExport([lines[0], lines[2], lines[3]].join('\n')).problem,
    ).toMatch(/holds 1/);

    // Export records can't be changed either.
    await expect(
      prisma.auditExport.updateMany({ data: { sha256: 'forged' } }),
    ).rejects.toThrow(/append-only/);
  });

  it('never purges audit events that have not been copied to Drive yet', async () => {
    await audits.recordNow(null, 'system', 'COPIED');
    await exporter.exportAll();
    await audits.recordNow(null, 'system', 'NOT_COPIED');
    const retention = new RetentionService(prisma, audits, storage);
    // An audit period of 1 day, run 2 days from now: both events are past it.
    await retention.run({
      now: new Date(Date.now() + 2 * DAY),
      settings: { tickets: null, delivery: null, audit: 1 },
    });
    const left = (
      await prisma.auditEvent.findMany({ orderBy: { createdAt: 'asc' } })
    ).map((event) => event.eventType);
    expect(left).toEqual(['NOT_COPIED', 'AUDIT_EVENTS_PURGED']);
    expect((await audits.verify()).brokenAt).toBeNull();
  });

  it('refuses to edit or delete audit events outside the retention job', async () => {
    await audits.recordNow(null, 'system', 'TEST_EVENT');
    await expect(
      prisma.auditEvent.updateMany({ data: { eventType: 'CHANGED' } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.auditEvent.deleteMany()).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRaw`TRUNCATE "AuditEvent"`).rejects.toThrow(
      /append-only/,
    );
    await prisma.auditCheckpoint.create({
      data: { purgedThrough: new Date(), lastHash: 'x', purgedCount: 1 },
    });
    await expect(prisma.auditCheckpoint.deleteMany()).rejects.toThrow(
      /append-only/,
    );
  });
});
