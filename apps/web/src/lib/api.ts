"use client";

import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useIdentity, type Permission, type Role } from "./identity";
import { authHeaders, handleUnauthorized } from "./session";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001").replace(/\/$/, "");

export type TicketStatus =
  | "NEW"
  | "UNASSIGNED"
  | "ASSIGNED"
  | "IN_PROGRESS"
  | "PENDING_INFORMATION"
  | "ESCALATED"
  | "RESOLVED"
  | "CLOSED";

export type Message = {
  id: string;
  direction: "INBOUND" | "OUTBOUND" | "INTERNAL";
  body: string;
  state: string;
  simulated: boolean;
  /** "bot", "system", or the staff member's id */
  sender?: string | null;
  templateId?: string | null;
  /** Approved WhatsApp template sent, as "name (language)". */
  whatsappTemplate?: string | null;
  interactive?: { type?: "list"; button?: string; options?: MenuOption[]; replyId?: string } | null;
  mediaType?: string | null;
  createdAt: string;
  attachments?: Attachment[];
};

export type Attachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /** CLEAN, NOT_SCANNED, INFECTED or SCAN_FAILED */
  scanStatus: string;
  available: boolean;
};

export type MenuOption = { id: string; title: string };

export type BotState = "IDLE" | "MENU" | "OTHER_MENU" | "AWAITING_PIN_DETAILS" | "WITH_AGENT";

export type CaseDetails = {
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
  escalation?: { subject: string; attachments: string[]; email: string; escalatedAt: string; dueAt: string; queryType?: string };
};

export type ResponseEffect =
  | { kind: "acknowledge" }
  | { kind: "resolve"; outcome: string }
  | { kind: "close"; outcome: string }
  | { kind: "pending"; outcome: string }
  | { kind: "escalate"; subject: string; attachments: string[]; queryType?: string; slaHours: number }
  | { kind: "redirect_email" }
  | { kind: "info" };

export type StandardResponse = {
  id: string;
  title: string;
  category: string;
  body: string;
  effect: ResponseEffect;
  queryTypes?: string[];
};

export type QueryType = { key: string; label: string; handledOnWhatsApp: boolean; slaMinutes: number | null; level: "FIRST" | "ESCALATED" };

export type AuditEvent = {
  id: string;
  type: string;
  actor: string;
  createdAt: string;
  metadata: Record<string, unknown>;
};

export type Ticket = {
  id: string;
  reference: string;
  subject: string;
  status: TicketStatus;
  priority: number;
  assignedUserId: string | null;
  assignee: string;
  team: string;
  region: string;
  queryType: string | null;
  queryTypeLabel: string | null;
  tags: string[];
  slaDueAt: string | null;
  acknowledgedAt: string | null;
  outcome: string | null;
  details: CaseDetails;
  botState: BotState;
  firstResponseAt: string | null;
  resolvedAt: string | null;
  closedAt?: string | null;
  createdAt: string;
  lastMessageAt: string;
  agent: { id: string; name: string; phone: string; region?: string | null; storeName?: string | null; shopType?: string | null };
  messages: Message[];
  audit: AuditEvent[];
  /** Tickets from the same field agent; only when fetched by id. */
  agentTickets?: { total: number; open: number };
  /** The latest escalation email from CaseDesk, if it sends them. */
  escalationEmail: { status: string; to: string; sentAt: string | null } | null;
};

/** A ticket as lists show it: no conversation, activity or identity details. */
export type TicketSummary = Omit<Ticket, "messages" | "audit" | "details" | "escalationEmail" | "agentTickets"> & {
  details: Pick<CaseDetails, "msisdn">;
  lastMessage: { direction: string; sender: string | null; body: string; mediaType: string | null } | null;
};

export type Workload = { id: string; name: string; available: boolean; capacity?: number; activeTickets: number };

export type Dashboard = {
  total: number;
  new: number;
  open: number;
  unassigned: number;
  assigned: number;
  escalated: number;
  resolved: number;
  byStatus: Partial<Record<TicketStatus, number>>;
  averageFirstResponseMs: number | null;
  respondedTickets: number;
  withBot?: number;
  slaBreached?: number;
  failedOutbound: number;
  stuckInbound: number;
  workload: Workload[];
};

export type Report = {
  ticketsCreated: number;
  ticketsResolved: number;
  ticketsOpen: number;
  inboundMessages: number;
  outboundMessages: number;
  failedOutboundMessages: number;
  averageFirstResponseMinutes: number;
  averageResolutionMinutes: number;
  escalations: number;
  unassignedCases: number;
  slaBreachedOpen?: number;
  pinResetsWithinSla: number;
  pinResetsMissedSla: number;
  pinResetsMissedStillOpen: number;
  pinResetsWithinSlaSuccessful: number;
  pinResetsSuccessful: number;
  byQueryType?: Record<string, number>;
  outcomes?: Record<string, number>;
  assignmentDistribution: Array<{ name: string; tickets: number }>;
  casesByRegion: Record<string, number>;
  inboundByDate: Record<string, number>;
  outboundByDate: Record<string, number>;
};

export type FieldAgent = {
  id: string;
  name: string;
  phone: string;
  region: string | null;
  employeeId: string | null;
  storeName?: string | null;
  shopType?: string | null;
  active: boolean;
  /** Set when saving worked but a Meta block on the number could not be lifted. */
  warning?: string;
};

export type Health = { status: string; database?: "ok" | "error"; mode: string; timestamp: string };

export type OutboundIssue = {
  id: string;
  /** FAILED, AMBIGUOUS (delivery unknown) or PENDING (retrying) */
  status: string;
  attempts: number;
  error: string | null;
  nextAttemptAt: string | null;
  updatedAt: string;
  to: string | null;
  preview: string;
  ticketId: string | null;
  reference: string | null;
};

export type InboundIssue = {
  id: string;
  status: string;
  attempts: number;
  error: string | null;
  from: string | null;
  type: string | null;
  preview: string;
  receivedAt: string;
};

export type Operations = { mode: "simulation" | "live"; outbound: OutboundIssue[]; inbound: InboundIssue[] };

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const auth = await authHeaders();
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: {
        ...auth,
        // FormData sets its own multipart boundary; only JSON strings need this.
        ...(typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new ApiError("Cannot reach the CaseDesk API. It may be waking up — try again in a moment.", 0);
  }
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = await response.json();
      if (typeof body?.message === "string") message = body.message;
      else if (Array.isArray(body?.message)) message = body.message.join(", ");
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(message, response.status);
  }
  const type = response.headers.get("content-type") ?? "";
  return (type.includes("application/json") ? response.json() : response.text()) as Promise<T>;
}

// ---------- queries ----------

/** Retry outages, not refusals. */
const refused = (error: Error | null) => error instanceof ApiError && error.status >= 400 && error.status < 500;
const retryOutage = (count: number, error: Error) => count < 2 && !refused(error);

/** Every open ticket the user may see. */
export function useTickets() {
  const { identity } = useIdentity();
  return useQuery({
    queryKey: ["tickets", identity.id],
    queryFn: () => apiFetch<TicketSummary[]>("/api/tickets"),
    // PIN resets carry a 5-minute SLA, so keep the queue fresh.
    refetchInterval: 8_000,
  });
}

/** Closed tickets, searched on the server and loaded a page at a time. */
export function useClosedTickets(filter: { q: string; type: string; mine: boolean }, enabled: boolean) {
  const { identity } = useIdentity();
  return useInfiniteQuery({
    queryKey: ["closed-tickets", identity.id, filter],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      if (filter.q) params.set("q", filter.q);
      if (filter.type) params.set("type", filter.type);
      if (filter.mine) params.set("mine", "1");
      if (pageParam) params.set("cursor", pageParam);
      return apiFetch<{ items: TicketSummary[]; total: number; nextCursor: string | null }>(`/api/tickets/closed?${params}`);
    },
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    enabled,
  });
}

/** One ticket with its conversation, casework and activity. */
export function useTicket(id: string | null) {
  const { identity } = useIdentity();
  return useQuery({
    queryKey: ["ticket", identity.id, id],
    queryFn: () => apiFetch<Ticket>(`/api/tickets/${id}`),
    enabled: Boolean(id),
    retry: retryOutage,
    // A refusal (reassigned away, or deleted) is final; every refused request is audited.
    refetchInterval: (query) => (refused(query.state.error) ? false : 5_000),
    refetchOnWindowFocus: (query) => !refused(query.state.error),
  });
}

/** Ticket counts per field agent. */
export function useFieldAgentActivity() {
  const { identity } = useIdentity();
  return useQuery({
    queryKey: ["field-agent-activity", identity.id],
    queryFn: () => apiFetch<Array<{ agentId: string; total: number; open: number; last: string }>>("/api/field-agents/activity"),
    refetchInterval: 30_000,
  });
}

export function useDashboard() {
  const { identity } = useIdentity();
  return useQuery({
    queryKey: ["dashboard", identity.id],
    queryFn: () => apiFetch<Dashboard>("/api/dashboard"),
    refetchInterval: 30_000,
  });
}

/** Lusaka days (YYYY-MM-DD), inclusive; empty means no limit. */
export type ReportRange = { from: string; to: string };
const rangeQuery = ({ from, to }: ReportRange) => {
  const query = new URLSearchParams({ ...(from && { from }), ...(to && { to }) }).toString();
  return query && `?${query}`;
};

export function useReports(range: ReportRange = { from: "", to: "" }) {
  const { identity, can } = useIdentity();
  return useQuery({
    queryKey: ["reports", identity.id, range.from, range.to],
    queryFn: () => apiFetch<Report>(`/api/reports${rangeQuery(range)}`),
    enabled: can("reports.view") && !(range.from && range.to && range.from > range.to),
    refetchInterval: 60_000,
  });
}

export function useFieldAgents() {
  return useQuery({
    queryKey: ["field-agents"],
    queryFn: () => apiFetch<FieldAgent[]>("/api/field-agents"),
    staleTime: 60_000,
  });
}

export function useResponses() {
  return useQuery({
    queryKey: ["responses"],
    queryFn: () => apiFetch<StandardResponse[]>("/api/responses"),
    staleTime: Infinity,
  });
}

export function useQueryTypes() {
  return useQuery({
    queryKey: ["query-types"],
    queryFn: () => apiFetch<QueryType[]>("/api/query-types"),
    staleTime: Infinity,
  });
}

export function useOperations() {
  const { identity, can } = useIdentity();
  return useQuery({
    queryKey: ["operations", identity.id],
    queryFn: () => apiFetch<Operations>("/api/operations"),
    enabled: can("operations.manage"),
    refetchInterval: 15_000,
  });
}

export type EmailIssue = { id: string; status: string; attempts: number; error: string | null; to: string; subject: string; ticketId: string; reference: string; updatedAt: string };

/** Escalation emails that failed or are being retried. */
export function useEmailIssues() {
  const { identity, can } = useIdentity();
  return useQuery({
    queryKey: ["email-issues", identity.id],
    queryFn: () => apiFetch<EmailIssue[]>("/api/operations/email"),
    enabled: can("operations.manage"),
    refetchInterval: 15_000,
  });
}

export function useRetryEmail() {
  const invalidate = useInvalidate("email-issues", "ticket");
  return useMutation({
    mutationFn: (id: string) => apiFetch<{ id: string; status: string }>(`/api/operations/email/${id}/retry`, { method: "POST" }),
    onSuccess: invalidate,
  });
}

export type Alert = { id: string; kind: "SLA" | "QUEUE" | "DELIVERY" | "SYSTEM"; text: string; ticketId: string | null; createdAt: string; sentAt: string | null };

/** What CaseDesk has raised alerts about; `chat` is whether a chat webhook is set up. */
export function useAlerts() {
  const { identity, can } = useIdentity();
  return useQuery({
    queryKey: ["alerts", identity.id],
    queryFn: () => apiFetch<{ chat: boolean; alerts: Alert[] }>("/api/alerts"),
    enabled: can("operations.manage"),
    refetchInterval: 15_000,
  });
}

/** An approved template from the WhatsApp Business Account (see the API's whatsapp.ts). */
export type WhatsAppTemplate = {
  name: string;
  language: string;
  category: string;
  header: string | null;
  body: string;
  footer: string | null;
  /** Set when the header is a file, supplied with each send. */
  headerMedia: "image" | "video" | "document" | null;
  /** What to fill in, in the order the API expects the values. */
  fields: Array<{ part: "header" | "body" | "button"; key: string; label: string; index?: number; text?: string; url?: string }>;
  named: boolean;
  sendable: boolean;
  reason: string | null;
};

export type TemplateCatalogue = { configured: boolean; templates: WhatsAppTemplate[] };

export function useWhatsAppTemplates(enabled = true) {
  return useQuery({
    queryKey: ["whatsapp-templates"],
    queryFn: () => apiFetch<TemplateCatalogue>("/api/whatsapp/templates"),
    staleTime: 5 * 60_000,
    enabled,
  });
}

export function useHealth() {
  return useQuery({
    queryKey: ["health"],
    queryFn: () => apiFetch<Health>("/health"),
    refetchInterval: 60_000,
    retry: 1,
  });
}

// ---------- mutations ----------

/**
 * After a write: patch the ticket list with the ticket the API returned (instant),
 * then refresh lists and stats in the background without blocking the UI.
 */
const LISTS = ["tickets", "ticket", "closed-tickets", "dashboard", "reports", "operations", "field-agent-activity"];

function useAfterWrite() {
  const client = useQueryClient();
  const { identity } = useIdentity();
  return async (updated?: Ticket) => {
    if (updated?.id) {
      const key = ["ticket", identity.id, updated.id];
      // A refresh that started before this write must not put the old ticket back.
      await client.cancelQueries({ queryKey: key });
      client.setQueryData<Ticket>(key, (old) => ({ ...old, ...updated }));
    }
    for (const key of LISTS) void client.invalidateQueries({ queryKey: [key] });
  };
}

/** After a refused or failed write, show the ticket as it really is. */
function useRefreshTicket(ticketId: string) {
  const client = useQueryClient();
  const { identity } = useIdentity();
  return () => {
    void client.invalidateQueries({ queryKey: ["ticket", identity.id, ticketId] });
    void client.invalidateQueries({ queryKey: ["tickets"] });
  };
}

export function useReply(ticketId: string) {
  const refresh = useRefreshTicket(ticketId);
  const afterWrite = useAfterWrite();
  return useMutation({
    mutationFn: (input: { text: string; templateId?: string; expectedStatus?: TicketStatus }) =>
      apiFetch<Ticket>(`/api/tickets/${ticketId}/reply`, { method: "POST", body: JSON.stringify(input) }),
    onSuccess: (ticket) => afterWrite(ticket),
    onError: refresh,
  });
}

export function useChangeStatus(ticketId: string) {
  const refresh = useRefreshTicket(ticketId);
  const afterWrite = useAfterWrite();
  return useMutation({
    mutationFn: ({ status, from }: { status: TicketStatus; from: TicketStatus }) =>
      apiFetch<Ticket>(`/api/tickets/${ticketId}/status`, { method: "POST", body: JSON.stringify({ status, expectedStatus: from }) }),
    onSuccess: (ticket) => afterWrite(ticket),
    onError: refresh,
  });
}

export function useReassign(ticketId: string) {
  const refresh = useRefreshTicket(ticketId);
  const afterWrite = useAfterWrite();
  return useMutation({
    mutationFn: ({ userId, from }: { userId: string; from: string | null }) =>
      apiFetch<Ticket>(`/api/tickets/${ticketId}/reassign`, { method: "POST", body: JSON.stringify({ userId, expectedUserId: from }) }),
    onSuccess: (ticket) => afterWrite(ticket),
    onError: refresh,
  });
}

export function useUpdateCase(ticketId: string) {
  const refresh = useRefreshTicket(ticketId);
  const afterWrite = useAfterWrite();
  return useMutation({
    /** `expected` is what the user saw: the API refuses to overwrite anything newer. */
    mutationFn: (patch: { queryType?: string; details?: Partial<CaseDetails>; expected?: { queryType?: string | null; details?: Partial<CaseDetails> } }) =>
      apiFetch<Ticket>(`/api/tickets/${ticketId}/case`, { method: "PATCH", body: JSON.stringify(patch) }),
    onSuccess: (ticket) => afterWrite(ticket),
    onError: refresh,
  });
}

/** Send an approved WhatsApp template; `file` fills a media header. */
export function useSendTemplate(ticketId: string) {
  const refresh = useRefreshTicket(ticketId);
  const afterWrite = useAfterWrite();
  return useMutation({
    mutationFn: ({ file, ...input }: { name: string; language: string; values: string[]; file?: File }) => {
      let body: FormData | string = JSON.stringify(input);
      if (file) {
        body = new FormData();
        body.append("name", input.name);
        body.append("language", input.language);
        body.append("values", JSON.stringify(input.values));
        body.append("file", file);
      }
      return apiFetch<Ticket>(`/api/tickets/${ticketId}/template`, { method: "POST", body });
    },
    onSuccess: (ticket) => afterWrite(ticket),
    onError: refresh,
  });
}

/** Send a file (with an optional caption) to the field agent on WhatsApp. */
export function useSendMedia(ticketId: string) {
  const refresh = useRefreshTicket(ticketId);
  const afterWrite = useAfterWrite();
  return useMutation({
    mutationFn: (input: { file: File; caption?: string }) => {
      const form = new FormData();
      form.append("file", input.file);
      if (input.caption) form.append("caption", input.caption);
      return apiFetch<Ticket>(`/api/tickets/${ticketId}/media`, { method: "POST", body: form });
    },
    onSuccess: (ticket) => afterWrite(ticket),
    onError: refresh,
  });
}

/** Supervisor actions on failed or stuck messages. */
export function useOperationAction() {
  const afterWrite = useAfterWrite();
  return useMutation({
    mutationFn: (input: { kind: "outbound" | "inbound"; id: string; action: "retry" | "dismiss" }) =>
      apiFetch<{ id: string; status: string }>(`/api/operations/${input.kind}/${input.id}/${input.action}`, { method: "POST" }),
    onSuccess: () => void afterWrite(),
  });
}

// ---------- administration ----------

export type StaffMember = {
  id: string;
  name: string;
  email: string;
  role: Role;
  team: string | null;
  active: boolean;
  availability: boolean;
  capacity: number;
  grantedPermissions: Permission[];
  revokedPermissions: Permission[];
  permissions: Permission[];
  createdAt: string;
};

export type PermissionCatalog = {
  permissions: Array<{ key: Permission; description: string }>;
  roles: Array<{ key: Role; defaults: Permission[] }>;
  /** False when the API has no Keycloak account-management secret. */
  accountManagement: boolean;
};

export type StaffInput = Partial<Pick<StaffMember, "name" | "email" | "role" | "grantedPermissions" | "revokedPermissions" | "active" | "availability" | "capacity">>;

export function useStaff() {
  const { can } = useIdentity();
  return useQuery({ queryKey: ["staff"], queryFn: () => apiFetch<StaffMember[]>("/api/staff"), enabled: can("staff.manage") });
}

export function usePermissionCatalog() {
  const { can } = useIdentity();
  return useQuery({
    queryKey: ["permission-catalog"],
    queryFn: () => apiFetch<PermissionCatalog>("/api/staff/permissions"),
    enabled: can("staff.manage"),
    staleTime: Infinity,
  });
}

function useInvalidate(...keys: string[]) {
  const client = useQueryClient();
  return () => {
    for (const key of keys) void client.invalidateQueries({ queryKey: [key] });
  };
}

/** Creates the account; the result holds a one-time temporary password to hand over. */
export function useCreateStaff() {
  const invalidate = useInvalidate("staff", "dashboard");
  return useMutation({
    mutationFn: (input: StaffInput) =>
      apiFetch<{ staff: StaffMember; temporaryPassword: string }>("/api/staff", { method: "POST", body: JSON.stringify(input) }),
    onSuccess: invalidate,
  });
}

export function useUpdateStaff() {
  const invalidate = useInvalidate("staff", "dashboard", "tickets");
  return useMutation({
    mutationFn: ({ id, ...input }: StaffInput & { id: string }) =>
      apiFetch<{ staff: StaffMember; ticketsReleased: number }>(`/api/staff/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
    onSuccess: invalidate,
  });
}

export function useResetPassword() {
  return useMutation({
    mutationFn: (id: string) => apiFetch<{ temporaryPassword: string }>(`/api/staff/${id}/reset-password`, { method: "POST" }),
  });
}

/** Lost phone: forces a new authenticator app and issues a one-time password. */
export function useResetAuthenticator() {
  return useMutation({
    mutationFn: (id: string) => apiFetch<{ temporaryPassword: string }>(`/api/staff/${id}/reset-authenticator`, { method: "POST" }),
  });
}

/** Whether the signed-in person is taking new tickets. */
export function useAvailability() {
  const { identity, can } = useIdentity();
  return useQuery({
    queryKey: ["availability", identity.id],
    queryFn: () => apiFetch<{ available: boolean }>("/api/me/availability"),
    enabled: can("tickets.reply"),
    refetchInterval: 60_000,
  });
}

export function useSetAvailability() {
  const { identity } = useIdentity();
  const client = useQueryClient();
  const invalidate = useInvalidate("staff", "dashboard", "tickets");
  return useMutation({
    mutationFn: (available: boolean) =>
      apiFetch<{ available: boolean }>("/api/me/availability", { method: "POST", body: JSON.stringify({ available }) }),
    onSuccess: (result) => {
      client.setQueryData(["availability", identity.id], result);
      invalidate();
    },
  });
}

export type FieldAgentInput = Partial<Pick<FieldAgent, "name" | "phone" | "employeeId" | "region" | "storeName" | "shopType" | "active">>;

export function useSaveFieldAgent() {
  const invalidate = useInvalidate("field-agents", "unregistered-senders");
  return useMutation({
    mutationFn: ({ id, ...input }: FieldAgentInput & { id?: string }) =>
      apiFetch<FieldAgent>(id ? `/api/field-agents/${id}` : "/api/field-agents", { method: id ? "PATCH" : "POST", body: JSON.stringify(input) }),
    onSuccess: invalidate,
  });
}

// ---------- allowlist ----------

export type ImportSummary = {
  dryRun: boolean;
  rows: number;
  added: number;
  reactivated: number;
  updated: number;
  unchanged: number;
  deactivated: number;
  deactivatedAgents: Array<{ name: string; phone: string }>;
  problems: Array<{ line: number; value: string; reason: string }>;
  problemCount: number;
  warnings: string[];
};

/** Uploads an allowlist CSV; dryRun previews without changing anything. */
export function useImportFieldAgents() {
  const invalidate = useInvalidate("field-agents", "unregistered-senders");
  return useMutation({
    mutationFn: ({ file, dryRun, deactivateMissing }: { file: File; dryRun: boolean; deactivateMissing: boolean }) => {
      const form = new FormData();
      form.append("file", file);
      form.append("dryRun", String(dryRun));
      form.append("deactivateMissing", String(deactivateMissing));
      return apiFetch<ImportSummary>("/api/field-agents/import", { method: "POST", body: form });
    },
    onSuccess: (summary) => {
      if (!summary.dryRun) invalidate();
    },
  });
}

export type UnregisteredSender = {
  id: string;
  phone: string;
  messageCount: number;
  lastText: string | null;
  firstMessageAt: string;
  lastMessageAt: string;
  blockedAt: string | null;
  metaBlocked: boolean;
  metaBlockError: string | null;
  reviewedAt: string | null;
};

export type UnregisteredSenders = { limit: number; unreviewed: number; senders: UnregisteredSender[] };

/** Numbers not on the allowlist that messaged the line (warned or blocked). */
export function useUnregisteredSenders(enabled = true) {
  return useQuery({
    queryKey: ["unregistered-senders"],
    queryFn: () => apiFetch<UnregisteredSenders>("/api/unregistered-senders"),
    enabled,
    refetchInterval: 60_000,
  });
}

export function useSenderAction() {
  const invalidate = useInvalidate("unregistered-senders");
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: "review" | "unblock" }) =>
      apiFetch<unknown>(`/api/unregistered-senders/${id}/${action}`, { method: "POST" }),
    onSuccess: invalidate,
  });
}

/** Downloads an attachment with the signed-in user's credentials. */
export async function downloadAttachment(attachment: Pick<Attachment, "id" | "name">) {
  const response = await fetch(`${API_URL}/api/attachments/${attachment.id}`, { headers: await authHeaders() });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) {
    let message = `Download failed (${response.status})`;
    try {
      const body = await response.json();
      if (typeof body?.message === "string") message = body.message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(message, response.status);
  }
  saveBlob(await response.blob(), attachment.name);
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function saveCsv(csv: string, filename: string) {
  saveBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), filename);
}

export async function downloadReportCsv(range: ReportRange) {
  const name = range.from || range.to ? `${range.from || "start"}-to-${range.to || "now"}` : new Date().toISOString().slice(0, 10);
  saveCsv(await apiFetch<string>(`/api/reports.csv${rangeQuery(range)}`), `gsm-casedesk-report-${name}.csv`);
}

/** SOP Step 6 daily log for one day (YYYY-MM-DD). */
export async function downloadDailyLog(day: string) {
  saveCsv(await apiFetch<string>(`/api/reports/daily-log.csv?date=${encodeURIComponent(day)}`), `gsm-daily-log-${day}.csv`);
}
