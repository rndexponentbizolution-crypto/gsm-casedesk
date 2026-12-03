import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, TicketStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuditService, type Tx } from './audit.service';
import {
  BOT_HANDLED,
  BOT_TEXT,
  type BotState,
  extractMsisdn,
  type InteractiveList,
  isPinResetPhrase,
  isRestartPhrase,
  listOf,
  matchOption,
  MENUS,
} from './bot';
import { messagingMode } from './config';
import { queueEscalationEmail } from './email';
import {
  type Access,
  can,
  effectivePermissions,
  requirePermission,
} from './permissions';
import { PrismaService } from './prisma.service';
import {
  CONVERSATION_RESET_MS,
  GSM_BACKOFFICE_EMAIL,
  isQueryType,
  QUERY_TYPES,
  type QueryTypeKey,
} from './query-types';
import {
  fillTemplate,
  RESPONSE_BY_ID,
  RESPONSES,
  type ResponseEffect,
} from './responses';
import { RoutingService } from './routing';
import { SERVABLE, ScannerService, type ScanStatus } from './scanner';
import { StorageService } from './storage';
import {
  type OutboundPayload,
  renderTemplate,
  templateValues,
  type WhatsAppTemplate,
} from './whatsapp';

const DEFAULT_TEAM = 'Zambia Field Support';
/** WhatsApp's customer-service window: free-form replies only within 24h of the agent's last message. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const CLOSED_STATES: TicketStatus[] = ['RESOLVED', 'CLOSED'];
const TX_OPTIONS = { timeout: 20000, maxWait: 10000 };
/** Inbound events still unprocessed after this long count as stuck. */
export const STUCK_AFTER_MS = 2 * 60 * 1000;
// Zambia is UTC+2 all year (no DST); used for the daily log's calendar day.
const LUSAKA_OFFSET_MS = 2 * 60 * 60 * 1000;

const TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
  NEW: ['UNASSIGNED', 'ASSIGNED', 'IN_PROGRESS', 'ESCALATED', 'CLOSED'],
  UNASSIGNED: ['ASSIGNED', 'ESCALATED', 'CLOSED'],
  ASSIGNED: ['IN_PROGRESS', 'PENDING_INFORMATION', 'ESCALATED', 'RESOLVED'],
  IN_PROGRESS: ['PENDING_INFORMATION', 'ESCALATED', 'RESOLVED', 'CLOSED'],
  PENDING_INFORMATION: ['IN_PROGRESS', 'ESCALATED', 'RESOLVED', 'CLOSED'],
  ESCALATED: ['IN_PROGRESS', 'PENDING_INFORMATION', 'RESOLVED', 'CLOSED'],
  RESOLVED: ['IN_PROGRESS', 'CLOSED'],
  CLOSED: ['IN_PROGRESS'],
};

const ticketInclude = {
  conversation: {
    include: { contact: { include: { fieldAgent: true } } },
  },
  team: true,
  emails: { orderBy: { createdAt: 'desc' }, take: 1 },
  assignments: {
    where: { active: true },
    include: { user: true },
    orderBy: { createdAt: 'desc' },
  },
  messages: {
    orderBy: { createdAt: 'asc' },
    include: { attachments: { orderBy: { createdAt: 'asc' } } },
  },
} satisfies Prisma.TicketInclude;

type AuditRecord = Prisma.AuditEventGetPayload<{ include: { actor: true } }>;
// Audit events are loaded separately: AuditEvent.ticketId is not a relation,
// because audit events outlive tickets deleted by the retention job.
type TicketRecord = Prisma.TicketGetPayload<{ include: typeof ticketInclude }> & {
  auditEvents: AuditRecord[];
};

/** Casework stored in Ticket.details. */
export interface CaseDetails {
  msisdn?: string;
  nrcNumber?: string;
  region?: string;
  locationName?: string;
  shopType?: string;
  balanceZmw?: number | null;
  validation?: Record<string, boolean>;
  verification?: Record<string, boolean>;
  resolved?: boolean;
  executedAt?: string;
  escalation?: {
    subject: string;
    attachments: string[];
    email: string;
    escalatedAt: string;
    dueAt: string;
    queryType?: string;
  };
}

export interface Ticket {
  id: string;
  reference: string;
  subject: string;
  status: TicketStatus;
  priority: number;
  assignedUserId: string | null;
  team: string;
  region: string;
  queryType: string | null;
  queryTypeLabel: string | null;
  tags: string[];
  slaDueAt: string | null;
  acknowledgedAt: string | null;
  outcome: string | null;
  details: CaseDetails;
  /** The latest escalation email from CaseDesk, if it sends them. */
  escalationEmail: {
    status: string;
    to: string;
    sentAt: string | null;
  } | null;
  botState: BotState;
  firstResponseAt: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  lastMessageAt: string;
  agent: {
    id: string;
    name: string;
    phone: string;
    region: string | null;
    storeName: string | null;
    shopType: string | null;
  };
  messages: Array<{
    id: string;
    direction: 'INBOUND' | 'OUTBOUND' | 'INTERNAL';
    body: string;
    state: string;
    simulated: boolean;
    sender: string | null;
    templateId: string | null;
    /** Approved WhatsApp template sent, as "name (language)". */
    whatsappTemplate: string | null;
    interactive: unknown;
    mediaType: string | null;
    createdAt: string;
    attachments: Array<{
      id: string;
      name: string;
      mimeType: string;
      size: number;
      scanStatus: string;
      /** False while scanning failed or the file was found infected. */
      available: boolean;
    }>;
  }>;
  audit: Array<{
    id: string;
    type: string;
    actor: string;
    createdAt: string;
    metadata: Record<string, unknown>;
  }>;
}

export interface InboundInput {
  phone: string;
  text?: string;
  mediaType?: string;
  duplicate?: boolean;
  providerId?: string;
  /** Interactive list/button reply id (WhatsApp "list_reply.id"). */
  replyId?: string;
  /** A file that arrived with the message, already stored and scanned. */
  media?: StoredFile & { providerMediaId?: string };
}

/** A file that has been scanned and (unless infected) written to storage. */
export interface StoredFile {
  storageKey: string | null;
  name: string;
  mimeType: string;
  size: number;
  scanStatus: ScanStatus;
}

/** Files staff may send, and the WhatsApp message type each goes out as. */
export const SENDABLE_MEDIA: Record<string, 'image' | 'document' | 'audio' | 'video'> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'application/pdf': 'document',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'document',
  'application/vnd.ms-excel': 'document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
    'document',
  'text/plain': 'document',
  'audio/mpeg': 'audio',
  'audio/ogg': 'audio',
  'video/mp4': 'video',
};
/** WhatsApp's documented upload limits are 5 MB for images, 16 MB for audio/video, 100 MB for documents; CaseDesk caps everything at 16 MB. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface UploadedMedia {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
}

/** Digits-only and "+digits" forms of a phone number, for matching stored numbers. */
const phoneForms = (phone: string) => {
  const digits = phone.replace(/\D/g, '');
  return [...new Set([phone, `+${digits}`, digits])];
};

/** The message mediaType label for a MIME type ("image", "document", ...). */
export const mediaKind = (mimeType: string) =>
  SENDABLE_MEDIA[mimeType] ??
  (/^(image|audio|video)\//.exec(mimeType)?.[1] || 'document');

const asDetails = (value: Prisma.JsonValue | null): CaseDetails =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as CaseDetails)
    : {};

const addTags = (current: string[], ...next: string[]) => [
  ...new Set([...current, ...next]),
];

@Injectable()
export class AppService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audits: AuditService,
    private readonly storage: StorageService,
    private readonly scanner: ScannerService,
    private readonly routing: RoutingService,
  ) {}

  private get live() {
    return messagingMode() === 'live';
  }

  // ---------- reference data ----------

  queryTypes() {
    return Object.values(QUERY_TYPES).map((type) => ({
      key: type.key,
      label: type.label,
      handledOnWhatsApp: type.handledOnWhatsApp,
      slaMinutes: type.slaMs === null ? null : type.slaMs / 60000,
      level: type.level,
    }));
  }

  responses() {
    return RESPONSES;
  }

  async databaseReachable() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }

  // ---------- mapping & access ----------

  private toDto(record: TicketRecord): Ticket {
    const agent = record.conversation.contact.fieldAgent;
    const assignee = record.assignments[0]?.user ?? null;
    const queryType = isQueryType(record.queryType) ? record.queryType : null;
    return {
      id: record.id,
      reference: record.reference,
      subject: record.subject,
      status: record.status,
      priority: record.priority,
      assignedUserId: assignee?.keycloakId ?? null,
      team: record.team?.name ?? DEFAULT_TEAM,
      region: agent.region ?? record.team?.region ?? '',
      queryType: record.queryType,
      queryTypeLabel: queryType ? QUERY_TYPES[queryType].label : null,
      tags: record.tags,
      slaDueAt: record.slaDueAt?.toISOString() ?? null,
      acknowledgedAt: record.acknowledgedAt?.toISOString() ?? null,
      outcome: record.outcome,
      details: asDetails(record.details),
      escalationEmail: record.emails[0]
        ? {
            status: record.emails[0].status,
            to: record.emails[0].to,
            sentAt: record.emails[0].sentAt?.toISOString() ?? null,
          }
        : null,
      botState: record.conversation.botState as BotState,
      firstResponseAt: record.firstResponseAt?.toISOString() ?? null,
      resolvedAt: record.resolvedAt?.toISOString() ?? null,
      closedAt: record.closedAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
      lastMessageAt: record.lastMessageAt.toISOString(),
      agent: {
        id: agent.id,
        name: agent.name,
        phone: agent.phone,
        region: agent.region,
        storeName: agent.storeName,
        shopType: agent.shopType,
      },
      messages: record.messages.map((message) => ({
        id: message.id,
        direction: message.direction,
        body: message.body ?? '',
        state: message.state,
        simulated: message.isSimulated,
        sender: message.sender,
        templateId: message.templateId,
        whatsappTemplate: message.whatsappTemplate,
        interactive: message.interactive,
        mediaType: message.mediaType,
        createdAt: message.createdAt.toISOString(),
        attachments: message.attachments.map((file) => ({
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          size: file.size,
          scanStatus: file.scanStatus,
          available:
            Boolean(file.storageKey) &&
            SERVABLE.includes(file.scanStatus as ScanStatus),
        })),
      })),
      audit: record.auditEvents.map((event) => {
        // `_v` is the audit hash format version, not something to show.
        const { _v, ...metadata } = (event.metadata ?? {}) as Record<
          string,
          unknown
        >;
        void _v;
        return {
          id: event.id,
          type: event.eventType,
          actor:
            event.actor?.keycloakId ??
            (typeof metadata.actor === 'string' ? metadata.actor : 'system'),
          createdAt: event.createdAt.toISOString(),
          metadata,
        };
      }),
    };
  }

  private visibilityWhere(actor: Access): Prisma.TicketWhereInput {
    if (can(actor, 'tickets.view_all')) return {};
    const user = actor.id;
    return {
      assignments: { some: { active: true, user: { keycloakId: user } } },
    };
  }

  private authorised(actor: Access, ticket: Ticket) {
    return can(actor, 'tickets.view_all') || ticket.assignedUserId === actor.id;
  }

  private async loadTicket(
    id: string,
    db: Tx | PrismaService = this.prisma,
  ): Promise<TicketRecord | null> {
    const record = await db.ticket.findUnique({
      where: { id },
      include: ticketInclude,
    });
    return record ? (await this.withAudits([record], db))[0] : null;
  }

  private async withAudits(
    records: Prisma.TicketGetPayload<{ include: typeof ticketInclude }>[],
    db: Tx | PrismaService = this.prisma,
  ): Promise<TicketRecord[]> {
    const events = records.length
      ? await db.auditEvent.findMany({
          where: { ticketId: { in: records.map((record) => record.id) } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { actor: true },
        })
      : [];
    const byTicket = new Map<string, AuditRecord[]>();
    for (const event of events) {
      const list = byTicket.get(event.ticketId!) ?? [];
      list.push(event);
      byTicket.set(event.ticketId!, list);
    }
    return records.map((record) => ({
      ...record,
      auditEvents: byTicket.get(record.id) ?? [],
    }));
  }

  private async loadAuthorised(actor: Access, id: string) {
    const user = actor.id;
    const record = await this.loadTicket(id);
    if (!record) throw new NotFoundException('Ticket not found');
    const ticket = this.toDto(record);
    if (!this.authorised(actor, ticket)) {
      await this.denied(user, id);
      throw new ForbiddenException('Not authorised');
    }
    return ticket;
  }

  /** Audits a refused attempt to reach a ticket the user may not see. */
  private async denied(user: string, ticketId: string) {
    await this.audits.recordNow(ticketId, user, 'ACCESS_DENIED', {
      resource: 'ticket',
    });
  }

  private async visible(actor: Access,
    extra: Prisma.TicketWhereInput = {},
  ) {
    const user = actor.id;
    const records = await this.prisma.ticket.findMany({
      where: { AND: [this.visibilityWhere(actor), extra] },
      include: ticketInclude,
      orderBy: { lastMessageAt: 'desc' },
    });
    return (await this.withAudits(records)).map((record) => this.toDto(record));
  }

  private async backOfficeUsers() {
    return this.prisma.user.findMany({
      where: { role: 'BACK_OFFICE', active: true },
      orderBy: { keycloakId: 'asc' },
    });
  }

  private async recordStatus(
    tx: Tx,
    ticketId: string,
    from: TicketStatus | null,
    to: TicketStatus,
    actor: string,
    reason?: string,
  ) {
    if (from === to) return;
    const actorUser =
      actor === 'system' || actor === 'bot'
        ? null
        : await tx.user.findUnique({ where: { keycloakId: actor } });
    await tx.ticketStatusHistory.create({
      data: {
        ticketId,
        fromStatus: from,
        toStatus: to,
        actorId: actorUser?.id ?? null,
        reason,
      },
    });
  }

  // ---------- routing ----------

  private async nextReference(tx: Tx) {
    const latest = await tx.ticket.findFirst({
      orderBy: { reference: 'desc' },
      select: { reference: true },
    });
    const current = latest
      ? Number(latest.reference.replace(/^GSM-/, '')) || 0
      : 0;
    return `GSM-${String(current + 1).padStart(6, '0')}`;
  }

  // ---------- queries ----------

  async dashboard(actor: Access) {
    const [visible, staff, stuckInbound] = await Promise.all([
      this.visible(actor),
      this.backOfficeUsers(),
      // Webhook events are not tied to a ticket yet, so only operations staff see them.
      can(actor, 'operations.manage')
        ? this.prisma.inboundWebhookEvent.count({
            where: {
              OR: [
                { status: 'FAILED' },
                {
                  status: { in: ['RECEIVED', 'PROCESSING'] },
                  createdAt: { lt: new Date(Date.now() - STUCK_AFTER_MS) },
                },
              ],
            },
          })
        : Promise.resolve(0),
    ]);
    const now = Date.now();
    const counts = (status: TicketStatus) =>
      visible.filter((ticket) => ticket.status === status).length;
    const isOpen = (ticket: Ticket) => !CLOSED_STATES.includes(ticket.status);
    return {
      total: visible.length,
      new: counts('NEW'),
      open: visible.filter(isOpen).length,
      unassigned: counts('UNASSIGNED'),
      assigned: counts('ASSIGNED'),
      escalated: counts('ESCALATED'),
      resolved: counts('RESOLVED'),
      withBot: visible.filter(
        (ticket) => isOpen(ticket) && BOT_HANDLED.includes(ticket.botState),
      ).length,
      slaBreached: visible.filter(
        (ticket) =>
          isOpen(ticket) &&
          ticket.slaDueAt &&
          new Date(ticket.slaDueAt).getTime() < now,
      ).length,
      failedOutbound: visible
        .flatMap((ticket) => ticket.messages)
        .filter((message) => ['FAILED', 'AMBIGUOUS'].includes(message.state))
        .length,
      stuckInbound,
      workload: staff.map((item) => ({
        id: item.keycloakId,
        name: item.name,
        available: item.availability,
        capacity: item.capacity,
        activeTickets: visible.filter(
          (ticket) =>
            ticket.assignedUserId === item.keycloakId && isOpen(ticket),
        ).length,
      })),
    };
  }

  async tickets(actor: Access, status?: string) {
    if (status && !(status in TRANSITIONS))
      throw new BadRequestException(`Unknown status: ${status}`);
    const [visible, staff] = await Promise.all([
      this.visible(actor, status ? { status: status as TicketStatus } : {}),
      this.prisma.user.findMany({ select: { keycloakId: true, name: true } }),
    ]);
    const names = new Map(staff.map((item) => [item.keycloakId, item.name]));
    return visible.map((ticket) => ({
      ...ticket,
      assignee:
        (ticket.assignedUserId && names.get(ticket.assignedUserId)) ||
        'Unassigned',
    }));
  }

  async ticket(actor: Access, id: string): Promise<Ticket | null> {
    const user = actor.id;
    const record = await this.loadTicket(id);
    if (!record) return null;
    const ticket = this.toDto(record);
    if (this.authorised(actor, ticket)) return ticket;
    await this.denied(user, id);
    return null;
  }

  async fieldAgents() {
    const agents = await this.prisma.fieldAgent.findMany({
      where: { active: true },
      orderBy: { employeeId: 'asc' },
    });
    return agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      phone: agent.phone,
      region: agent.region,
      employeeId: agent.employeeId,
      storeName: agent.storeName,
      shopType: agent.shopType,
      active: agent.active,
    }));
  }

  // ---------- outbound ----------

  /**
   * Records an outbound message. In simulation it is "sent" at once. Live, it starts
   * PENDING with an outbox row; the OutboxService delivers it to Meta and retries.
   */
  private async createOutbound(
    tx: Tx,
    args: {
      ticketId: string;
      conversationId: string;
      body: string;
      sender: string;
      createdAt: Date;
      templateId?: string;
      interactive?: InteractiveList;
      file?: StoredFile & {
        mediaType: 'image' | 'document' | 'audio' | 'video';
      };
      whatsappTemplate?: { template: WhatsAppTemplate; values: string[] };
    },
  ) {
    const live = this.live;
    const { file, whatsappTemplate: wa } = args;
    const message = await tx.message.create({
      data: {
        ticketId: args.ticketId,
        conversationId: args.conversationId,
        direction: 'OUTBOUND',
        body: args.body,
        state: live ? 'PENDING' : 'SENT',
        isSimulated: !live,
        sender: args.sender,
        templateId: args.templateId,
        whatsappTemplate: wa
          ? `${wa.template.name} (${wa.template.language})`
          : undefined,
        interactive: args.interactive as Prisma.InputJsonValue | undefined,
        mediaType: file?.mediaType,
        createdAt: args.createdAt,
        attachments: file
          ? {
              create: {
                name: file.name,
                mimeType: file.mimeType,
                size: file.size,
                storageKey: file.storageKey,
                scanStatus: file.scanStatus,
              },
            }
          : undefined,
      },
    });
    if (live) {
      const { contact } = await tx.conversation.findUniqueOrThrow({
        where: { id: args.conversationId },
        include: { contact: true },
      });
      const payload: OutboundPayload = wa
        ? {
            kind: 'template',
            to: contact.phone,
            name: wa.template.name,
            language: wa.template.language,
            named: wa.template.named,
            ...templateValues(wa.template, wa.values),
            headerFile:
              file && wa.template.headerMedia
                ? {
                    mediaType: wa.template.headerMedia,
                    storageKey: file.storageKey!,
                    mimeType: file.mimeType,
                    filename: file.name,
                  }
                : undefined,
          }
        : file
          ? {
              kind: 'media',
              to: contact.phone,
              mediaType: file.mediaType,
              storageKey: file.storageKey!,
              mimeType: file.mimeType,
              filename: file.name,
              caption: args.body || undefined,
            }
          : {
              kind: 'text',
              to: contact.phone,
              body: args.body,
              interactive: args.interactive,
            };
      await tx.outboundMessageOutbox.create({
        data: {
          messageId: message.id,
          payload: payload as unknown as Prisma.InputJsonValue,
        },
      });
    }
    return message;
  }

  // ---------- bot ----------

  private async botSay(
    tx: Tx,
    ticketId: string,
    conversationId: string,
    body: string,
    interactive?: InteractiveList,
    templateId?: string,
  ) {
    await this.createOutbound(tx, {
      ticketId,
      conversationId,
      body,
      sender: 'bot',
      templateId,
      interactive,
      // Bot replies land just after the inbound message that triggered them.
      createdAt: new Date(Date.now() + 1),
    });
  }

  private async setBotState(tx: Tx, conversationId: string, state: BotState) {
    await tx.conversation.update({
      where: { id: conversationId },
      data: { botState: state, botUpdatedAt: new Date() },
    });
  }

  private async showMainMenu(
    tx: Tx,
    ticketId: string,
    conversationId: string,
    withWelcome: boolean,
  ) {
    await this.botSay(
      tx,
      ticketId,
      conversationId,
      withWelcome ? BOT_TEXT.welcome : BOT_TEXT.menuPrompt,
      listOf(MENUS.main),
    );
    await this.setBotState(tx, conversationId, 'MENU');
  }

  private async startPinReset(
    tx: Tx,
    ticketId: string,
    conversationId: string,
  ) {
    const ticket = await tx.ticket.findUniqueOrThrow({
      where: { id: ticketId },
    });
    await tx.ticket.update({
      where: { id: ticketId },
      data: {
        queryType: 'PIN_RESET',
        tags: addTags(ticket.tags, 'query_pin_reset', 'channel_whatsapp'),
      },
    });
    await this.botSay(tx, ticketId, conversationId, BOT_TEXT.pinDetails);
    await this.setBotState(tx, conversationId, 'AWAITING_PIN_DETAILS');
    await this.audits.record(tx, ticketId, 'bot', 'BOT_QUERY_SELECTED', {
      queryType: 'PIN_RESET',
    });
  }

  /** "pin reset end" flow: high priority, 5-minute SLA, hand to the least-loaded agent. */
  private async routePinReset(
    tx: Tx,
    ticketId: string,
    conversationId: string,
    msisdn: string | null,
  ) {
    const ticket = await tx.ticket.findUniqueOrThrow({
      where: { id: ticketId },
    });
    const team = await tx.team.upsert({
      where: { name: DEFAULT_TEAM },
      update: {},
      create: { name: DEFAULT_TEAM, region: 'Zambia' },
    });
    const assignee = await this.routing.pick(tx, team.id);
    const status: TicketStatus = assignee ? 'ASSIGNED' : 'UNASSIGNED';
    const ack = RESPONSE_BY_ID.get('ack-pin-reset')!;
    const details = asDetails(ticket.details);
    await tx.ticket.update({
      where: { id: ticketId },
      data: {
        status,
        priority: 1,
        teamId: team.id,
        subject: 'PIN reset request',
        slaDueAt: new Date(Date.now() + (QUERY_TYPES.PIN_RESET.slaMs ?? 0)),
        tags: addTags(
          ticket.tags,
          'awaiting_agent',
          'sla_5min',
          'priority_high',
        ),
        details: {
          ...details,
          msisdn: details.msisdn ?? msisdn ?? undefined,
        } as Prisma.InputJsonValue,
      },
    });
    await this.recordStatus(
      tx,
      ticketId,
      ticket.status,
      status,
      'bot',
      'PIN reset details received',
    );
    // "Pin Reset Flow initiation": the acknowledgement goes out automatically.
    await this.botSay(
      tx,
      ticketId,
      conversationId,
      fillTemplate(ack.body, {}),
      undefined,
      ack.id,
    );
    if (assignee) {
      await tx.ticketAssignment.create({
        data: {
          ticketId,
          userId: assignee.id,
          reason: 'PIN_RESET_HIGH_PRIORITY',
        },
      });
      await this.audits.record(tx, ticketId, 'system', 'TICKET_ASSIGNED', {
        userId: assignee.keycloakId,
        routing: 'HYBRID_LEAST_LOADED',
      });
    }
    await this.audits.record(tx, ticketId, 'bot', 'PIN_RESET_ROUTED', {
      slaMinutes: 5,
      priority: 'high',
    });
    await this.setBotState(tx, conversationId, 'WITH_AGENT');
  }

  /** Non-PIN-reset queries: channel policy says email only. */
  private async redirectToEmail(
    tx: Tx,
    ticketId: string,
    conversationId: string,
    queryType: QueryTypeKey,
  ) {
    const ticket = await tx.ticket.findUniqueOrThrow({
      where: { id: ticketId },
    });
    const redirect = RESPONSE_BY_ID.get('redirect-email')!;
    const now = new Date();
    await this.botSay(
      tx,
      ticketId,
      conversationId,
      fillTemplate(redirect.body, {}),
      undefined,
      redirect.id,
    );
    await tx.ticket.update({
      where: { id: ticketId },
      data: {
        queryType,
        subject: QUERY_TYPES[queryType].label,
        status: 'CLOSED',
        closedAt: now,
        outcome: 'Redirected to email',
        tags: addTags(
          ticket.tags,
          QUERY_TYPES[queryType].tag,
          'channel_whatsapp',
          'redirect_to_email',
        ),
        details: {
          ...asDetails(ticket.details),
          resolved: false,
          executedAt: now.toISOString(),
        } as Prisma.InputJsonValue,
      },
    });
    await this.recordStatus(
      tx,
      ticketId,
      ticket.status,
      'CLOSED',
      'bot',
      'Redirected to email',
    );
    // "notifyOperators": the field agent will escalate by email shortly.
    await this.audits.record(tx, ticketId, 'bot', 'BOT_REDIRECTED_TO_EMAIL', {
      queryType,
      email: GSM_BACKOFFICE_EMAIL,
    });
    await this.setBotState(tx, conversationId, 'IDLE');
  }

  private async selectQuery(
    tx: Tx,
    ticketId: string,
    conversationId: string,
    optionId: string,
  ) {
    if (optionId === 'PIN_RESET')
      return this.startPinReset(tx, ticketId, conversationId);
    if (optionId === 'MENU_OTHER') {
      await this.botSay(
        tx,
        ticketId,
        conversationId,
        BOT_TEXT.otherPrompt,
        listOf(MENUS.other),
      );
      return this.setBotState(tx, conversationId, 'OTHER_MENU');
    }
    if (isQueryType(optionId))
      return this.redirectToEmail(tx, ticketId, conversationId, optionId);
  }

  /** One step of the entry bot, after the inbound message has been stored. */
  private async runBot(
    tx: Tx,
    ticketId: string,
    conversationId: string,
    state: BotState,
    isNewTicket: boolean,
    input: InboundInput,
  ) {
    const text = input.text;
    if (state === 'IDLE' || isNewTicket) {
      if (isPinResetPhrase(text))
        return this.startPinReset(tx, ticketId, conversationId);
      const choice = matchOption(MENUS.main, input);
      if (choice && input.replyId)
        return this.selectQuery(tx, ticketId, conversationId, choice.id);
      return this.showMainMenu(tx, ticketId, conversationId, true);
    }
    if (state === 'MENU' || state === 'OTHER_MENU') {
      if (isPinResetPhrase(text))
        return this.startPinReset(tx, ticketId, conversationId);
      if (isRestartPhrase(text))
        return this.showMainMenu(tx, ticketId, conversationId, true);
      const options = state === 'MENU' ? MENUS.main : MENUS.other;
      const choice = matchOption(options, input);
      if (choice)
        return this.selectQuery(tx, ticketId, conversationId, choice.id);
      // Unrecognised: re-ask with the same menu.
      return this.botSay(
        tx,
        ticketId,
        conversationId,
        state === 'MENU' ? BOT_TEXT.menuPrompt : BOT_TEXT.otherPrompt,
        listOf(options),
      );
    }
    if (state === 'AWAITING_PIN_DETAILS')
      return this.routePinReset(
        tx,
        ticketId,
        conversationId,
        extractMsisdn(text),
      );
    // WITH_AGENT: a person is handling it; the bot stays quiet.
  }

  /**
   * Scans a file and writes it to storage under a fresh key. Infected files are
   * not stored at all: the result has storageKey null and scanStatus INFECTED.
   */
  async storeFile(
    buffer: Buffer,
    name: string,
    mimeType: string,
  ): Promise<StoredFile> {
    const safeName =
      name.replace(/[^\w.\- ]+/g, '_').slice(-120) || 'attachment';
    const scan = await this.scanner.scan(buffer);
    const stored: StoredFile = {
      storageKey: null,
      name: safeName,
      mimeType,
      size: buffer.length,
      scanStatus: scan.status,
    };
    if (scan.status === 'INFECTED') return stored;
    stored.storageKey = `attachments/${new Date().toISOString().slice(0, 10)}/${randomUUID()}`;
    await this.storage.put(stored.storageKey, buffer, mimeType);
    return stored;
  }

  /** Whether a number is on the allowlist (an active registered field agent). */
  async isAllowed(phone: string) {
    return Boolean(
      await this.prisma.fieldAgent.findFirst({
        where: { phone: { in: phoneForms(phone) }, active: true },
        select: { id: true },
      }),
    );
  }

  /** Entry point for every inbound WhatsApp message (simulated or from Meta's webhook). */
  async handleInbound(body: InboundInput, simulated: boolean) {
    const agent = await this.prisma.fieldAgent.findFirst({
      where: { phone: { in: phoneForms(body.phone) }, active: true },
    });
    if (!agent)
      throw new BadRequestException(
        'Phone number is not a registered field agent',
      );
    const providerId =
      body.providerId ??
      (body.duplicate ? 'duplicate-preserved-id' : `sim-${randomUUID()}`);

    return this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);

      const contact = await tx.whatsAppContact.upsert({
        where: { phone: agent.phone },
        update: {},
        create: { phone: agent.phone, fieldAgentId: agent.id },
      });
      let conversation = await tx.conversation.upsert({
        where: { contactId: contact.id },
        update: {},
        create: { contactId: contact.id },
      });
      let ticket = await tx.ticket.findFirst({
        where: {
          conversationId: conversation.id,
          status: { notIn: CLOSED_STATES },
        },
        orderBy: { createdAt: 'desc' },
      });

      const seen = await tx.message.findUnique({ where: { providerId } });
      if (seen) {
        if (ticket)
          await this.audits.record(
            tx,
            ticket.id,
            'system',
            'DUPLICATE_WEBHOOK_IGNORED',
            {
              providerId,
              simulated,
            },
          );
        return {
          ticketId: ticket?.id ?? null,
          reference: ticket?.reference ?? null,
          providerId,
          duplicate: true,
          botState: conversation.botState,
        };
      }

      let state = conversation.botState as BotState;
      // "Proactive Conversation reset": a stale bot conversation starts over.
      const stale =
        conversation.botUpdatedAt &&
        Date.now() - conversation.botUpdatedAt.getTime() >
          CONVERSATION_RESET_MS;
      if (stale && BOT_HANDLED.includes(state)) {
        if (ticket && !ticket.queryType) {
          await tx.ticket.update({
            where: { id: ticket.id },
            data: {
              status: 'CLOSED',
              closedAt: new Date(),
              outcome: 'Abandoned in menu',
            },
          });
          await this.recordStatus(
            tx,
            ticket.id,
            ticket.status,
            'CLOSED',
            'bot',
            'Menu timed out',
          );
          ticket = null;
        }
        state = 'IDLE';
      }
      if (!ticket && state === 'WITH_AGENT') state = 'IDLE';

      let isNewTicket = false;
      if (!ticket) {
        if (body.duplicate)
          throw new BadRequestException('Unable to associate ticket');
        ticket = await tx.ticket.create({
          data: {
            reference: await this.nextReference(tx),
            conversationId: conversation.id,
            subject:
              body.text?.slice(0, 80) ??
              `${body.mediaType ?? 'Media'} attachment`,
            status: 'NEW',
            priority: 2,
            tags: ['channel_whatsapp'],
          },
        });
        isNewTicket = true;
        await this.recordStatus(
          tx,
          ticket.id,
          null,
          'NEW',
          'system',
          'Created from inbound message',
        );
        await this.audits.record(tx, ticket.id, 'system', 'TICKET_CREATED', {
          channel: 'whatsapp',
        });
      }

      const now = new Date();
      await tx.message.create({
        data: {
          providerId,
          ticketId: ticket.id,
          conversationId: conversation.id,
          direction: 'INBOUND',
          body:
            body.text ??
            `[${(body.mediaType ?? 'media').toUpperCase()} ATTACHMENT]`,
          mediaType: body.mediaType,
          interactive: body.replyId
            ? ({ replyId: body.replyId } as Prisma.InputJsonValue)
            : undefined,
          state: 'DELIVERED',
          isSimulated: simulated,
          createdAt: now,
          attachments: body.media
            ? {
                create: {
                  name: body.media.name,
                  mimeType: body.media.mimeType,
                  size: body.media.size,
                  storageKey: body.media.storageKey,
                  scanStatus: body.media.scanStatus,
                  providerMediaId: body.media.providerMediaId,
                },
              }
            : undefined,
        },
      });
      await tx.ticket.update({
        where: { id: ticket.id },
        data: { lastMessageAt: now },
      });
      await this.audits.record(tx, ticket.id, 'system', 'MESSAGE_RECEIVED', {
        providerId,
        duplicate: Boolean(body.duplicate),
        simulated,
      });

      if (state === 'WITH_AGENT' && ticket.status === 'PENDING_INFORMATION') {
        // The field agent came back with what was asked for: back into the queue.
        await tx.ticket.update({
          where: { id: ticket.id },
          data: { status: 'IN_PROGRESS' },
        });
        await this.recordStatus(
          tx,
          ticket.id,
          'PENDING_INFORMATION',
          'IN_PROGRESS',
          'system',
          'Field agent responded',
        );
      }

      await this.runBot(
        tx,
        ticket.id,
        conversation.id,
        state,
        isNewTicket,
        body,
      );
      conversation = await tx.conversation.findUniqueOrThrow({
        where: { id: conversation.id },
      });
      return {
        ticketId: ticket.id,
        reference: ticket.reference,
        providerId,
        duplicate: Boolean(body.duplicate),
        botState: conversation.botState,
      };
    }, TX_OPTIONS);
  }

  // ---------- staff actions ----------

  private async closeConversationIfDone(
    tx: Tx,
    conversationId: string,
    status: TicketStatus,
  ) {
    await this.setBotState(
      tx,
      conversationId,
      CLOSED_STATES.includes(status) ? 'IDLE' : 'WITH_AGENT',
    );
  }

  /** Apply a standard response's effect to the ticket. Returns the new status. */
  private async applyEffect(
    tx: Tx,
    ticket: Ticket,
    effect: ResponseEffect,
    user: string,
    now: Date,
  ): Promise<TicketStatus> {
    const details: CaseDetails = { ...ticket.details };
    const data: Prisma.TicketUpdateInput = {};
    let status: TicketStatus = ticket.status;
    let outcome: string | undefined;
    switch (effect.kind) {
      case 'acknowledge':
        if (
          ['NEW', 'UNASSIGNED', 'ASSIGNED', 'PENDING_INFORMATION'].includes(
            status,
          )
        )
          status = 'IN_PROGRESS';
        break;
      case 'resolve':
        status = 'RESOLVED';
        outcome = effect.outcome;
        data.resolvedAt = ticket.resolvedAt ? undefined : now;
        details.resolved = true;
        details.executedAt = now.toISOString();
        break;
      case 'close':
        status = 'CLOSED';
        outcome = effect.outcome;
        data.closedAt = now;
        details.resolved = false;
        details.executedAt = now.toISOString();
        break;
      case 'pending':
        status = 'PENDING_INFORMATION';
        outcome = effect.outcome;
        break;
      case 'escalate': {
        const dueAt = new Date(now.getTime() + effect.slaHours * 3600_000);
        status = 'ESCALATED';
        outcome = `Escalated: ${effect.subject}`;
        data.escalation = true;
        data.slaDueAt = dueAt;
        data.tags = addTags(ticket.tags, 'escalated');
        details.resolved = false;
        details.executedAt = now.toISOString();
        details.escalation = {
          subject: effect.subject,
          attachments: effect.attachments,
          email: GSM_BACKOFFICE_EMAIL,
          escalatedAt: now.toISOString(),
          dueAt: dueAt.toISOString(),
          queryType: effect.queryType,
        };
        break;
      }
      case 'redirect_email':
        status = 'CLOSED';
        outcome = 'Redirected to email';
        data.closedAt = now;
        data.tags = addTags(ticket.tags, 'redirect_to_email');
        details.resolved = false;
        details.executedAt = now.toISOString();
        break;
      case 'info':
        break;
    }
    if (outcome) data.outcome = outcome;
    data.status = status;
    data.details = details as Prisma.InputJsonValue;
    await tx.ticket.update({ where: { id: ticket.id }, data });
    await this.recordStatus(
      tx,
      ticket.id,
      ticket.status,
      status,
      user,
      outcome,
    );
    if (effect.kind === 'escalate') {
      await this.audits.record(tx, ticket.id, user, 'TICKET_ESCALATED', {
        subject: effect.subject,
        email: GSM_BACKOFFICE_EMAIL,
      });
      await queueEscalationEmail(tx, ticket, {
        subject: effect.subject,
        attachments: effect.attachments,
        dueAt: new Date(now.getTime() + effect.slaHours * 3600_000),
      });
    } else if (status !== ticket.status)
      await this.audits.record(
        tx,
        ticket.id,
        user,
        status === 'RESOLVED' ? 'TICKET_RESOLVED' : 'TICKET_STATUS_CHANGED',
        { from: ticket.status, to: status, outcome: outcome ?? null },
      );
    return status;
  }

  /**
   * Live, Meta refuses free-form messages more than 24 hours after the field agent
   * last wrote (error 131047). Refuse them here instead, so staff send a template
   * rather than finding a failed message later.
   */
  private async requireServiceWindow(ticketId: string, agentName: string) {
    if (!this.live) return;
    const { conversationId } = await this.prisma.ticket.findUniqueOrThrow({
      where: { id: ticketId },
      select: { conversationId: true },
    });
    const last = await this.prisma.message.findFirst({
      where: { conversationId, direction: 'INBOUND' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (last && Date.now() - last.createdAt.getTime() < SERVICE_WINDOW_MS)
      return;
    throw new BadRequestException(
      `It's more than 24 hours since ${agentName.split(' ')[0]} last wrote, so WhatsApp only allows an approved template message. Send a template instead.`,
    );
  }

  async reply(actor: Access,
    id: string,
    text?: string,
    templateId?: string,
  ) {
    const user = actor.id;
    requirePermission(actor, 'tickets.reply');
    const ticket = await this.loadAuthorised(actor, id);
    if (!text?.trim()) throw new BadRequestException('Reply text is required');
    if (CLOSED_STATES.includes(ticket.status))
      throw new BadRequestException('Reopen the case before replying');
    await this.requireServiceWindow(id, ticket.agent.name);
    const template = templateId ? RESPONSE_BY_ID.get(templateId) : undefined;
    if (templateId && !template)
      throw new BadRequestException(`Unknown response: ${templateId}`);

    await this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      const now = new Date();
      const { conversationId } = await tx.ticket.findUniqueOrThrow({
        where: { id },
        select: { conversationId: true },
      });
      const message = await this.createOutbound(tx, {
        ticketId: ticket.id,
        conversationId,
        body: text.trim(),
        sender: user,
        templateId: template?.id,
        createdAt: now,
      });
      await tx.ticket.update({
        where: { id },
        data: {
          lastMessageAt: now,
          firstResponseAt: ticket.firstResponseAt ? undefined : now,
          // SOP "time of pickup": the first time staff act on the query.
          acknowledgedAt: ticket.acknowledgedAt ? undefined : now,
        },
      });
      await this.audits.record(tx, id, user, 'REPLY_SUBMITTED', {
        simulated: !this.live,
        templateId: template?.id ?? null,
      });
      await this.audits.record(
        tx,
        id,
        user,
        this.live ? 'MESSAGE_QUEUED' : 'MESSAGE_SENT',
        { provider: this.live ? 'meta' : 'simulation', messageId: message.id },
      );
      const effect: ResponseEffect = template?.effect ?? { kind: 'info' };
      let status = await this.applyEffect(tx, ticket, effect, user, now);
      if (effect.kind === 'info' && status === 'ASSIGNED') {
        status = 'IN_PROGRESS';
        await tx.ticket.update({ where: { id }, data: { status } });
        await this.recordStatus(
          tx,
          id,
          'ASSIGNED',
          status,
          user,
          'First reply',
        );
      }
      await this.closeConversationIfDone(tx, conversationId, status);
    }, TX_OPTIONS);
    return this.toDto((await this.loadTicket(id))!);
  }

  /**
   * Sends an approved WhatsApp template (already checked against Meta's list by
   * TemplatesService). Allowed whether or not the 24-hour window is open; it is the
   * only way to reach a field agent once it has closed.
   */
  async sendTemplate(
    actor: Access,
    id: string,
    template: WhatsAppTemplate,
    values: string[],
    upload?: UploadedMedia,
  ) {
    const user = actor.id;
    requirePermission(actor, 'tickets.reply');
    const ticket = await this.loadAuthorised(actor, id);
    if (CLOSED_STATES.includes(ticket.status))
      throw new BadRequestException('Reopen the case before replying');
    const wanted = template.headerMedia;
    if (wanted) {
      if (!upload?.buffer?.length)
        throw new BadRequestException(
          `"${template.name}" needs a file (${wanted}) for its header`,
        );
      if (SENDABLE_MEDIA[upload.mimetype] !== wanted)
        throw new BadRequestException(
          `"${template.name}" needs a file of type ${wanted}, not ${upload.mimetype || 'unknown'}`,
        );
    }
    const file = wanted
      ? { ...(await this.acceptFile(id, user, upload!)), mediaType: wanted }
      : undefined;
    await this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      const now = new Date();
      const { conversationId } = await tx.ticket.findUniqueOrThrow({
        where: { id },
        select: { conversationId: true },
      });
      const message = await this.createOutbound(tx, {
        ticketId: id,
        conversationId,
        body: renderTemplate(template, values),
        sender: user,
        createdAt: now,
        whatsappTemplate: { template, values },
        file,
      });
      const status: TicketStatus =
        ticket.status === 'ASSIGNED' ? 'IN_PROGRESS' : ticket.status;
      await tx.ticket.update({
        where: { id },
        data: {
          status,
          lastMessageAt: now,
          firstResponseAt: ticket.firstResponseAt ? undefined : now,
          acknowledgedAt: ticket.acknowledgedAt ? undefined : now,
        },
      });
      await this.recordStatus(
        tx,
        id,
        ticket.status,
        status,
        user,
        'First reply',
      );
      await this.audits.record(tx, id, user, 'TEMPLATE_SUBMITTED', {
        messageId: message.id,
        template: template.name,
        language: template.language,
        simulated: !this.live,
      });
      await this.audits.record(
        tx,
        id,
        user,
        this.live ? 'MESSAGE_QUEUED' : 'MESSAGE_SENT',
        { provider: this.live ? 'meta' : 'simulation', messageId: message.id },
      );
      await this.closeConversationIfDone(tx, conversationId, status);
    }, TX_OPTIONS);
    return this.toDto((await this.loadTicket(id))!);
  }

  /** Stores and scans a file staff are sending; refuses what must not go out. */
  private async acceptFile(id: string, user: string, file: UploadedMedia) {
    if (file.buffer.length > MAX_MEDIA_BYTES)
      throw new BadRequestException('Files must be 16 MB or smaller');
    if (
      SENDABLE_MEDIA[file.mimetype] === 'image' &&
      file.buffer.length > MAX_IMAGE_BYTES
    )
      throw new BadRequestException('Images must be 5 MB or smaller');
    const stored = await this.storeFile(
      file.buffer,
      file.originalname,
      file.mimetype,
    );
    if (stored.scanStatus === 'INFECTED') {
      await this.audits.recordNow(id, user, 'ATTACHMENT_REJECTED', {
        name: stored.name,
        reason: 'virus scan',
      });
      throw new BadRequestException(
        'The virus scanner flagged this file; it was not sent',
      );
    }
    if (stored.scanStatus === 'SCAN_FAILED')
      throw new BadRequestException(
        'The file could not be virus-scanned; try again shortly',
      );
    return stored;
  }

  /** Staff send a file (with an optional caption) to the field agent. */
  async sendMedia(actor: Access,
    id: string,
    file: UploadedMedia | undefined,
    caption?: string,
  ) {
    const user = actor.id;
    requirePermission(actor, 'tickets.reply');
    const ticket = await this.loadAuthorised(actor, id);
    if (!file?.buffer?.length) throw new BadRequestException('A file is required');
    if (CLOSED_STATES.includes(ticket.status))
      throw new BadRequestException('Reopen the case before replying');
    await this.requireServiceWindow(id, ticket.agent.name);
    const mediaType = SENDABLE_MEDIA[file.mimetype];
    if (!mediaType)
      throw new BadRequestException(
        `Files of type ${file.mimetype || 'unknown'} can't be sent on WhatsApp`,
      );
    const stored = await this.acceptFile(id, user, file);
    const text = caption?.trim().slice(0, 1024) ?? '';
    await this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      const now = new Date();
      const { conversationId } = await tx.ticket.findUniqueOrThrow({
        where: { id },
        select: { conversationId: true },
      });
      const message = await this.createOutbound(tx, {
        ticketId: id,
        conversationId,
        body: text,
        sender: user,
        createdAt: now,
        file: { ...stored, mediaType },
      });
      const status: TicketStatus =
        ticket.status === 'ASSIGNED' ? 'IN_PROGRESS' : ticket.status;
      await tx.ticket.update({
        where: { id },
        data: {
          status,
          lastMessageAt: now,
          firstResponseAt: ticket.firstResponseAt ? undefined : now,
          acknowledgedAt: ticket.acknowledgedAt ? undefined : now,
        },
      });
      await this.recordStatus(tx, id, ticket.status, status, user, 'First reply');
      await this.audits.record(
        tx,
        id,
        user,
        this.live ? 'MEDIA_QUEUED' : 'MEDIA_SENT',
        {
          messageId: message.id,
          name: stored.name,
          mimeType: stored.mimeType,
          size: stored.size,
          scanStatus: stored.scanStatus,
        },
      );
      await this.closeConversationIfDone(tx, conversationId, status);
    }, TX_OPTIONS);
    return this.toDto((await this.loadTicket(id))!);
  }

  /** An attachment's bytes, for someone allowed to see its ticket. Audited. */
  async attachment(actor: Access, attachmentId: string) {
    const user = actor.id;
    const file = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      include: { message: { select: { ticketId: true } } },
    });
    if (!file) throw new NotFoundException('Attachment not found');
    await this.loadAuthorised(actor, file.message.ticketId);
    if (!file.storageKey || !SERVABLE.includes(file.scanStatus as ScanStatus))
      throw new BadRequestException(
        file.scanStatus === 'INFECTED'
          ? 'This file was flagged by the virus scanner and is not available'
          : 'This file is not available',
      );
    const body = await this.storage.get(file.storageKey);
    await this.audits.recordNow(
      file.message.ticketId,
      user,
      'ATTACHMENT_DOWNLOADED',
      { attachmentId: file.id, name: file.name },
    );
    return { body, name: file.name, mimeType: file.mimeType };
  }

  async reassign(actor: Access, id: string, userId: string) {
    const user = actor.id;
    requirePermission(actor, 'tickets.reassign');
    const ticket = await this.prisma.ticket.findUnique({ where: { id } });
    if (!ticket) throw new NotFoundException('Ticket not found');
    const target = await this.prisma.user.findFirst({
      where: { keycloakId: userId, active: true },
    });
    if (
      !target ||
      !effectivePermissions(
        target.role,
        target.grantedPermissions,
        target.revokedPermissions,
      ).includes('tickets.reply')
    )
      throw new BadRequestException(
        'Reassignment target is not an active staff member who can work tickets',
      );
    if (!target.availability)
      throw new BadRequestException('Reassignment target is unavailable');
    await this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      const previous = await tx.ticketAssignment.findFirst({
        where: { ticketId: id, active: true },
        include: { user: true },
      });
      await tx.ticketAssignment.updateMany({
        where: { ticketId: id, active: true },
        data: { active: false },
      });
      await tx.ticketAssignment.create({
        data: {
          ticketId: id,
          userId: target.id,
          reason: 'SUPERVISOR_REASSIGNMENT',
        },
      });
      const next: TicketStatus = ['NEW', 'UNASSIGNED'].includes(ticket.status)
        ? 'ASSIGNED'
        : ticket.status;
      await tx.ticket.update({ where: { id }, data: { status: next } });
      await this.recordStatus(tx, id, ticket.status, next, user, 'Reassigned');
      if (!CLOSED_STATES.includes(next))
        await this.setBotState(tx, ticket.conversationId, 'WITH_AGENT');
      await this.audits.record(tx, id, user, 'TICKET_REASSIGNED', {
        from: previous?.user.keycloakId ?? null,
        to: userId,
      });
    }, TX_OPTIONS);
    return this.toDto((await this.loadTicket(id))!);
  }

  async changeStatus(actor: Access, id: string, status: string) {
    const user = actor.id;
    requirePermission(actor, 'tickets.reply');
    const ticket = await this.loadAuthorised(actor, id);
    if (!(status in TRANSITIONS))
      throw new BadRequestException(`Unknown status: ${status}`);
    const to = status as TicketStatus;
    if (!TRANSITIONS[ticket.status].includes(to)) {
      throw new BadRequestException(
        `Invalid status transition: ${ticket.status} to ${to}`,
      );
    }
    await this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      const now = new Date();
      const reopening =
        CLOSED_STATES.includes(ticket.status) && !CLOSED_STATES.includes(to);
      const record = await tx.ticket.update({
        where: { id },
        data: {
          status: to,
          resolvedAt: to === 'RESOLVED' && !ticket.resolvedAt ? now : undefined,
          closedAt: to === 'CLOSED' ? now : undefined,
          outcome: reopening ? null : undefined,
          acknowledgedAt: ticket.acknowledgedAt ? undefined : now,
        },
      });
      await this.recordStatus(tx, id, ticket.status, to, user);
      await this.audits.record(
        tx,
        id,
        user,
        to === 'RESOLVED' ? 'TICKET_RESOLVED' : 'TICKET_STATUS_CHANGED',
        { from: ticket.status, to },
      );
      await this.closeConversationIfDone(tx, record.conversationId, to);
    }, TX_OPTIONS);
    return this.toDto((await this.loadTicket(id))!);
  }

  /** Update casework: query type, log fields, validation/verification checklists. */
  async updateCase(actor: Access,
    id: string,
    patch: { queryType?: string; details?: Record<string, unknown> },
  ) {
    const user = actor.id;
    requirePermission(actor, 'tickets.reply');
    const ticket = await this.loadAuthorised(actor, id);
    if (patch.queryType !== undefined && !isQueryType(patch.queryType))
      throw new BadRequestException(`Unknown query type: ${patch.queryType}`);
    const textFields = [
      'msisdn',
      'nrcNumber',
      'region',
      'locationName',
      'shopType',
    ] as const;
    const allowed = [...textFields, 'balanceZmw', 'validation', 'verification'];
    const incoming = patch.details ?? {};
    const unknown = Object.keys(incoming).filter(
      (key) => !allowed.includes(key),
    );
    if (unknown.length)
      throw new BadRequestException(
        `Unknown case fields: ${unknown.join(', ')}`,
      );
    const details: CaseDetails = { ...ticket.details };
    for (const key of textFields) {
      if (key in incoming)
        details[key] = String(incoming[key] ?? '')
          .trim()
          .slice(0, 120);
    }
    if ('balanceZmw' in incoming) {
      const raw = incoming.balanceZmw;
      const value = raw === null || raw === '' ? null : Number(raw);
      if (value !== null && !Number.isFinite(value))
        throw new BadRequestException('Balance must be a number');
      details.balanceZmw = value;
    }
    for (const key of ['validation', 'verification'] as const) {
      const value = incoming[key];
      if (value === undefined) continue;
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new BadRequestException(`${key} must be an object of booleans`);
      const flags = Object.fromEntries(
        Object.entries(value).map(([flag, checked]) => [
          flag,
          Boolean(checked),
        ]),
      );
      details[key] = { ...(details[key] ?? {}), ...flags };
    }
    const queryType = patch.queryType as QueryTypeKey | undefined;
    await this.prisma.$transaction(async (tx) => {
      await this.audits.lock(tx);
      await tx.ticket.update({
        where: { id },
        data: {
          details: details as Prisma.InputJsonValue,
          queryType: queryType ?? undefined,
          tags: queryType
            ? addTags(ticket.tags, QUERY_TYPES[queryType].tag)
            : undefined,
          acknowledgedAt: ticket.acknowledgedAt ? undefined : new Date(),
        },
      });
      await this.audits.record(tx, id, user, 'CASE_UPDATED', {
        fields: [...Object.keys(incoming), ...(queryType ? ['queryType'] : [])],
        ...(queryType ? { queryType } : {}),
      });
    }, TX_OPTIONS);
    return this.toDto((await this.loadTicket(id))!);
  }

  // ---------- reporting ----------

  async reports(actor: Access) {
    requirePermission(actor, 'reports.view');
    const [visible, staff] = await Promise.all([
      this.visible(actor),
      this.backOfficeUsers(),
    ]);
    const now = Date.now();
    const allMessages = visible.flatMap((ticket) => ticket.messages);
    const inbound = allMessages.filter(
      (message) => message.direction === 'INBOUND',
    );
    const outbound = allMessages.filter(
      (message) => message.direction === 'OUTBOUND' && message.sender !== 'bot',
    );
    const minutesBetween = (from: string, to: string) =>
      (new Date(to).getTime() - new Date(from).getTime()) / 60000;
    const responseSamples = visible
      .filter((ticket) => ticket.firstResponseAt)
      .map((ticket) =>
        minutesBetween(ticket.createdAt, ticket.firstResponseAt!),
      );
    const resolutionSamples = visible
      .filter((ticket) => ticket.resolvedAt)
      .map((ticket) => minutesBetween(ticket.createdAt, ticket.resolvedAt!));
    // One decimal place: whole-minute rounding hid sub-minute responses as 0.
    const average = (values: number[]) =>
      values.length
        ? Math.round(
            (values.reduce((sum, value) => sum + value, 0) / values.length) *
              10,
          ) / 10
        : 0;
    const byDate = (messages: Ticket['messages']) =>
      messages.reduce<Record<string, number>>((result, message) => {
        const date = message.createdAt.slice(0, 10);
        result[date] = (result[date] ?? 0) + 1;
        return result;
      }, {});
    const tally = (values: string[]) =>
      values.reduce<Record<string, number>>((result, value) => {
        result[value] = (result[value] ?? 0) + 1;
        return result;
      }, {});
    const pinResets = visible.filter(
      (ticket) => ticket.queryType === 'PIN_RESET',
    );
    const pinResetHandled = pinResets.filter(
      (ticket) => ticket.details.executedAt,
    );
    const withinSla = pinResetHandled.filter(
      (ticket) =>
        ticket.slaDueAt &&
        new Date(ticket.details.executedAt!).getTime() <=
          new Date(ticket.slaDueAt).getTime(),
    );
    return {
      ticketsCreated: visible.length,
      ticketsResolved: visible.filter((ticket) =>
        CLOSED_STATES.includes(ticket.status),
      ).length,
      ticketsOpen: visible.filter(
        (ticket) => !CLOSED_STATES.includes(ticket.status),
      ).length,
      inboundMessages: inbound.length,
      outboundMessages: outbound.length,
      failedOutboundMessages: outbound.filter(
        (message) => message.state === 'FAILED',
      ).length,
      averageFirstResponseMinutes: average(responseSamples),
      averageResolutionMinutes: average(resolutionSamples),
      escalations: visible.filter((ticket) => ticket.status === 'ESCALATED')
        .length,
      unassignedCases: visible.filter(
        (ticket) => ticket.status === 'UNASSIGNED',
      ).length,
      slaBreachedOpen: visible.filter(
        (ticket) =>
          !CLOSED_STATES.includes(ticket.status) &&
          ticket.slaDueAt &&
          new Date(ticket.slaDueAt).getTime() < now,
      ).length,
      pinResetsHandled: pinResetHandled.length,
      pinResetsWithinSla: withinSla.length,
      byQueryType: tally(
        visible.map((ticket) => ticket.queryTypeLabel ?? 'Not selected'),
      ),
      outcomes: tally(
        visible
          .filter((ticket) => ticket.outcome)
          .map((ticket) => ticket.outcome!),
      ),
      assignmentDistribution: staff.map((item) => ({
        name: item.name,
        tickets: visible.filter(
          (ticket) => ticket.assignedUserId === item.keycloakId,
        ).length,
      })),
      casesByRegion: visible.reduce<Record<string, number>>(
        (result, ticket) => {
          result[ticket.region] = (result[ticket.region] ?? 0) + 1;
          return result;
        },
        {},
      ),
      inboundByDate: byDate(inbound),
      outboundByDate: byDate(outbound),
    };
  }

  async reportCsv(actor: Access) {
    const user = actor.id;
    requirePermission(actor, 'reports.export');
    const report = await this.reports(actor);
    const rows = [
      ['metric', 'value'],
      ...Object.entries(report)
        .filter(([, value]) => typeof value === 'number')
        .map(([metric, value]) => [metric, String(value)]),
      ['by_query_type', JSON.stringify(report.byQueryType)],
      ['outcomes', JSON.stringify(report.outcomes)],
      [
        'assignment_distribution',
        JSON.stringify(report.assignmentDistribution),
      ],
      ['cases_by_region', JSON.stringify(report.casesByRegion)],
      ['inbound_by_date', JSON.stringify(report.inboundByDate)],
      ['outbound_by_date', JSON.stringify(report.outboundByDate)],
    ];
    await this.audits.recordNow(null, user, 'REPORT_EXPORTED', {
      report: 'summary',
    });
    return toCsv(rows);
  }

  /** The SOP's "GSM Back Office daily log" (Step 6), for one Lusaka calendar day. */
  async dailyLogCsv(actor: Access, date?: string) {
    const user = actor.id;
    requirePermission(actor, 'reports.export');
    const day =
      date && /^\d{4}-\d{2}-\d{2}$/.test(date)
        ? date
        : new Date(Date.now() + LUSAKA_OFFSET_MS).toISOString().slice(0, 10);
    const start = new Date(
      new Date(`${day}T00:00:00.000Z`).getTime() - LUSAKA_OFFSET_MS,
    );
    const end = new Date(start.getTime() + 24 * 3600_000);
    const visible = await this.visible(actor, {
      createdAt: { gte: start, lt: end },
      queryType: { not: null },
    });
    const local = (iso: string | null | undefined) =>
      iso
        ? new Date(new Date(iso).getTime() + LUSAKA_OFFSET_MS)
            .toISOString()
            .slice(11, 16)
        : '';
    const rows = [
      [
        'Date',
        'Time of Pickup',
        'Time of Execution',
        'MSISDN',
        'NRC Number',
        'Request Type',
        'Region / Province',
        'Location Name',
        'Shop Type',
        'Agent Who Escalated',
        'Resolved (Yes / No)',
        'Comment / Reason',
        'Reference',
        'Handled By',
      ],
      ...visible
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((ticket) => {
          const d = ticket.details;
          const resolved = ticket.status === 'RESOLVED';
          const open =
            !CLOSED_STATES.includes(ticket.status) &&
            ticket.status !== 'ESCALATED';
          return [
            day,
            local(ticket.acknowledgedAt),
            local(d.executedAt ?? ticket.resolvedAt ?? ticket.closedAt),
            d.msisdn ?? '',
            d.nrcNumber ?? '',
            ticket.queryTypeLabel ?? '',
            d.region || ticket.agent.region || '',
            d.locationName || ticket.agent.storeName || '',
            d.shopType || ticket.agent.shopType || '',
            ticket.agent.phone,
            open ? 'Open' : resolved ? 'Yes' : 'No',
            resolved ? '' : (ticket.outcome ?? (open ? 'In progress' : '')),
            ticket.reference,
            ticket.assignedUserId ?? '',
          ];
        }),
    ];
    await this.audits.recordNow(null, user, 'REPORT_EXPORTED', {
      report: 'daily-log',
      day,
      rows: rows.length - 1,
    });
    return { day, csv: toCsv(rows) };
  }
}

/**
 * Spreadsheets run cells starting with = + - @ as formulas, and some values come from
 * outside (names, locations). A leading apostrophe makes them plain text; plain numbers
 * and phone numbers can't be formulas and are left alone.
 */
const csvSafe = (value: string) =>
  /^\s*[=+\-@]/.test(value) && !/^[+-]?\d+(\.\d+)?$/.test(value)
    ? `'${value}`
    : value;

export function toCsv(rows: string[][]) {
  return rows
    .map((row) =>
      row.map((value) => `"${csvSafe(String(value)).replaceAll('"', '""')}"`).join(','),
    )
    .join('\n');
}
