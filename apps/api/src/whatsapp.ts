import { createHmac, timingSafeEqual } from 'node:crypto';
import type { InteractiveList } from './bot';

/**
 * Meta WhatsApp Cloud API: webhook signature check, webhook parsing, and the
 * Graph API calls the outbox uses. Pure functions plus a thin fetch client, so
 * everything here is testable without Meta.
 */

// ---------- webhook signature ----------

/** Verifies `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with the app secret). */
export function validSignature(
  rawBody: Buffer | undefined,
  header: string | undefined,
  appSecret: string,
): boolean {
  if (!rawBody || !header || !appSecret) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!match) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const given = Buffer.from(match[1], 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ---------- webhook parsing ----------

export const MEDIA_TYPES = ['image', 'document', 'audio', 'video', 'sticker'];

export interface InboundMessage {
  /** Meta message id (wamid...), used for de-duplication. */
  id: string;
  /** Sender's number in E.164 with a leading "+". */
  phone: string;
  type: string;
  text?: string;
  replyId?: string;
  media?: {
    id: string;
    mimeType: string;
    filename?: string;
    caption?: string;
  };
}

export interface StatusUpdate {
  /** The wamid of a message CaseDesk sent. */
  id: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  error?: string;
}

type Obj = Record<string, any>;

/** Pulls messages and delivery statuses for our phone number out of a webhook body. */
export function parseWebhook(
  payload: unknown,
  phoneNumberId?: string,
): { messages: InboundMessage[]; statuses: StatusUpdate[] } {
  const messages: InboundMessage[] = [];
  const statuses: StatusUpdate[] = [];
  const body = (payload ?? {}) as Obj;
  if (body.object !== 'whatsapp_business_account')
    return { messages, statuses };
  for (const entry of asArray(body.entry)) {
    for (const change of asArray(entry?.changes)) {
      const value = (change?.value ?? {}) as Obj;
      if (
        phoneNumberId &&
        value.metadata?.phone_number_id &&
        value.metadata.phone_number_id !== phoneNumberId
      )
        continue;
      for (const message of asArray(value.messages)) {
        if (
          typeof message?.id !== 'string' ||
          typeof message?.from !== 'string'
        )
          continue;
        const parsed: InboundMessage = {
          id: message.id,
          phone: `+${String(message.from).replace(/\D/g, '')}`,
          type: String(message.type ?? 'unknown'),
        };
        if (message.type === 'text') parsed.text = message.text?.body;
        if (message.type === 'button') parsed.text = message.button?.text;
        if (message.type === 'interactive') {
          const reply =
            message.interactive?.list_reply ??
            message.interactive?.button_reply;
          parsed.replyId = reply?.id;
          parsed.text = reply?.title;
        }
        if (MEDIA_TYPES.includes(message.type) && message[message.type]?.id) {
          const media = message[message.type] as Obj;
          parsed.media = {
            id: media.id,
            mimeType: media.mime_type ?? 'application/octet-stream',
            filename: media.filename,
            caption: media.caption,
          };
          parsed.text = media.caption;
        }
        messages.push(parsed);
      }
      for (const status of asArray(value.statuses)) {
        if (
          typeof status?.id === 'string' &&
          ['sent', 'delivered', 'read', 'failed'].includes(status.status)
        )
          statuses.push({
            id: status.id,
            status: status.status,
            error: asArray(status.errors)
              .map((error: Obj) =>
                [error?.code, error?.title].filter(Boolean).join(' '),
              )
              .join('; '),
          });
      }
    }
  }
  return { messages, statuses };
}

const asArray = (value: unknown): Obj[] =>
  Array.isArray(value) ? (value as Obj[]) : [];

// ---------- outbound ----------

export type HeaderMedia = 'image' | 'video' | 'document';

export interface HeaderFile {
  mediaType: HeaderMedia;
  storageKey: string;
  mimeType: string;
  filename: string;
}

export type OutboundPayload =
  | { kind: 'text'; to: string; body: string; interactive?: InteractiveList }
  | {
      kind: 'template';
      to: string;
      name: string;
      language: string;
      /** Body variables in template order; `key` is the placeholder name or number. */
      params: Array<{ key: string; value: string }>;
      named: boolean;
      /** The text header's variable, if it has one. */
      header?: { key: string; value: string };
      /** Link-button variables, by the button's position in the template. */
      buttons?: Array<{ index: number; value: string }>;
      /** The file for an image, video or document header. */
      headerFile?: HeaderFile;
    }
  | {
      kind: 'media';
      to: string;
      mediaType: 'image' | 'document' | 'audio' | 'video';
      storageKey: string;
      mimeType: string;
      filename: string;
      caption?: string;
    };

/** A Graph API failure. `permanent` errors are not retried automatically. */
export class MetaError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
  ) {
    super(message);
  }
  get permanent() {
    // 429 and Meta's throttling codes are worth retrying; other 4xx are not.
    if (
      this.status === 429 ||
      [4, 80007, 130429, 131048, 131056].includes(this.code ?? -1)
    )
      return false;
    return this.status >= 400 && this.status < 500;
  }
}

/** Builds the Graph API message body for text and interactive-list messages. */
export function textMessage(
  payload: Extract<OutboundPayload, { kind: 'text' }>,
) {
  const to = payload.to.replace(/\D/g, '');
  const options = payload.interactive?.options ?? [];
  if (payload.interactive?.type === 'list' && options.length) {
    return {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: payload.body.slice(0, 1024) },
        action: {
          button: payload.interactive.button.slice(0, 20),
          sections: [
            {
              title: 'Options',
              rows: options.slice(0, 10).map((option) => ({
                id: option.id,
                title: option.title.slice(0, 24),
              })),
            },
          ],
        },
      },
    };
  }
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { body: payload.body.slice(0, 4096), preview_url: false },
  };
}

// ---------- message templates ----------

/** One value a template needs. Values are sent in the order of `fields`. */
export interface TemplateField {
  part: 'header' | 'body' | 'button';
  /** The placeholder: "1", "2"... or a name. */
  key: string;
  /** What staff see beside the input. */
  label: string;
  /** For a link button: its position, caption and URL (with the placeholder). */
  index?: number;
  text?: string;
  url?: string;
}

/**
 * An approved WhatsApp message template, the only kind of message Meta accepts
 * more than 24 hours after the field agent last wrote.
 */
export interface WhatsAppTemplate {
  name: string;
  language: string;
  category: string;
  header: string | null;
  body: string;
  footer: string | null;
  /** Set when the template's header is a file, supplied each time it is sent. */
  headerMedia: HeaderMedia | null;
  /** Everything to fill in: header, body (by first appearance), then link buttons. */
  fields: TemplateField[];
  named: boolean;
  /** False when the template needs something CaseDesk can't supply yet. */
  sendable: boolean;
  reason: string | null;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

const placeholders = (text: string) => [
  ...new Set([...text.matchAll(PLACEHOLDER)].map((match) => match[1])),
];

/** Reads Meta's template objects; keeps APPROVED ones, marking those CaseDesk can't fill. */
export function parseTemplates(data: unknown): WhatsAppTemplate[] {
  const templates: WhatsAppTemplate[] = [];
  for (const item of asArray(data)) {
    if (item?.status !== 'APPROVED' || typeof item?.name !== 'string') continue;
    const components = asArray(item.components);
    const find = (type: string) =>
      components.find((component) => component?.type === type);
    const header = find('HEADER');
    const body = find('BODY');
    const footer = find('FOOTER');
    const problems: string[] = [];
    const fields: TemplateField[] = [];
    const format = String(header?.format ?? '').toLowerCase();
    const headerMedia = ['image', 'video', 'document'].includes(format)
      ? (format as HeaderMedia)
      : null;
    if (header && format !== 'text' && !headerMedia)
      problems.push(`${format} header`);
    if (format === 'text')
      for (const key of placeholders(String(header?.text ?? '')))
        fields.push({ part: 'header', key, label: `Header {{${key}}}` });
    for (const key of placeholders(String(body?.text ?? '')))
      fields.push({ part: 'body', key, label: `{{${key}}}` });
    for (const [index, button] of asArray(find('BUTTONS')?.buttons).entries()) {
      const url = String(button?.url ?? '');
      if (button?.type === 'URL') {
        const caption = String(button.text ?? 'link');
        for (const key of placeholders(url))
          fields.push({
            part: 'button',
            key,
            label: `"${caption}" link {{${key}}}`,
            index,
            text: caption,
            url,
          });
      } else if (
        !['QUICK_REPLY', 'PHONE_NUMBER'].includes(button?.type as string)
      )
        problems.push(
          `${String(button?.type).toLowerCase().replace(/_/g, ' ')} button`,
        );
    }
    if (typeof body?.text !== 'string') problems.push('no body text');
    const text = typeof body?.text === 'string' ? body.text : '';
    templates.push({
      name: item.name,
      language: String(item.language ?? ''),
      category: String(item.category ?? ''),
      header: header?.format === 'TEXT' ? String(header.text ?? '') : null,
      body: text,
      footer: typeof footer?.text === 'string' ? footer.text : null,
      headerMedia,
      fields,
      named: item.parameter_format === 'NAMED',
      sendable: problems.length === 0,
      reason: problems.length
        ? `CaseDesk can't send templates with a ${[...new Set(problems)].join(', ')} yet`
        : null,
    });
  }
  return templates.sort(
    (a, b) =>
      a.name.localeCompare(b.name) || a.language.localeCompare(b.language),
  );
}

/** The text the field agent will see, for the conversation record. */
export function renderTemplate(template: WhatsAppTemplate, values: string[]) {
  const fill = (text: string, part: TemplateField['part'], button?: number) =>
    text.replace(PLACEHOLDER, (whole, key: string) => {
      const index = template.fields.findIndex(
        (field) =>
          field.part === part && field.key === key && field.index === button,
      );
      return index >= 0 ? (values[index] ?? whole) : whole;
    });
  const links = template.fields
    .filter((field) => field.part === 'button')
    .map((f) => `${f.text}: ${fill(f.url ?? '', 'button', f.index)}`);
  return [
    template.header && fill(template.header, 'header'),
    fill(template.body, 'body'),
    template.footer,
    ...links,
  ]
    .filter((part) => part)
    .join('\n\n');
}

/** The outbox payload fields that carry a template's values. */
export function templateValues(template: WhatsAppTemplate, values: string[]) {
  const filled = template.fields.map((field, i) => ({
    ...field,
    value: values[i],
  }));
  const header = filled.find((field) => field.part === 'header');
  return {
    params: filled
      .filter((field) => field.part === 'body')
      .map(({ key, value }) => ({ key, value })),
    header: header && { key: header.key, value: header.value },
    buttons: filled
      .filter((field) => field.part === 'button')
      .map(({ index, value }) => ({ index: index ?? 0, value })),
  };
}

/**
 * Builds the Graph API body for a template message. `mediaId` is the uploaded
 * header file, for templates that have one.
 */
export function templateMessage(
  payload: Extract<OutboundPayload, { kind: 'template' }>,
  mediaId?: string,
) {
  const text = (param: { key: string; value: string }) => ({
    type: 'text',
    ...(payload.named ? { parameter_name: param.key } : {}),
    text: param.value,
  });
  const components: Obj[] = [];
  if (payload.headerFile && mediaId) {
    const { mediaType, filename } = payload.headerFile;
    components.push({
      type: 'header',
      parameters: [
        {
          type: mediaType,
          [mediaType]: {
            id: mediaId,
            ...(mediaType === 'document' ? { filename } : {}),
          },
        },
      ],
    });
  } else if (payload.header)
    components.push({ type: 'header', parameters: [text(payload.header)] });
  if (payload.params.length)
    components.push({ type: 'body', parameters: payload.params.map(text) });
  for (const button of payload.buttons ?? [])
    components.push({
      type: 'button',
      sub_type: 'url',
      index: String(button.index),
      // Link variables are always positional, even in named templates.
      parameters: [{ type: 'text', text: button.value }],
    });
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: payload.to.replace(/\D/g, ''),
    type: 'template',
    template: {
      name: payload.name,
      language: { code: payload.language },
      ...(components.length ? { components } : {}),
    },
  };
}

/** Thin client for the Graph API calls CaseDesk makes. */
export class MetaClient {
  constructor(
    private readonly accessToken = process.env.META_ACCESS_TOKEN ?? '',
    private readonly phoneNumberId = process.env.META_PHONE_NUMBER_ID ?? '',
    private readonly version = process.env.META_GRAPH_VERSION ?? 'v22.0',
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string) {
    return `https://graph.facebook.com/${this.version}/${path}`;
  }

  private async call(path: string, init: RequestInit): Promise<Obj> {
    const response = await this.fetchImpl(this.url(path), {
      ...init,
      headers: {
        authorization: `Bearer ${this.accessToken}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(30000),
    });
    const text = await response.text();
    let body: Obj = {};
    try {
      body = text ? (JSON.parse(text) as Obj) : {};
    } catch {
      body = { raw: text.slice(0, 200) };
    }
    if (!response.ok) {
      const error = (body.error ?? {}) as Obj;
      const hint =
        error.code === 131047
          ? ' (more than 24 hours since the field agent last wrote: send an approved template instead)'
          : '';
      throw new MetaError(
        `Meta API ${response.status}: ${error.message ?? body.raw ?? 'request failed'}${hint}`,
        response.status,
        typeof error.code === 'number' ? error.code : undefined,
      );
    }
    return body;
  }

  /** Throws if Meta can't be reached or refuses our token or phone number. */
  async checkConnection() {
    await this.call(`${this.phoneNumberId}?fields=id`, { method: 'GET' });
  }

  /** Sends a message body built by textMessage() or a media message; returns the wamid. */
  async send(message: Obj): Promise<string> {
    const body = await this.call(`${this.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(message),
    });
    const id = (body.messages as Obj[] | undefined)?.[0]?.id;
    if (typeof id !== 'string')
      throw new MetaError('Meta returned no message id', 502);
    return id;
  }

  /**
   * Blocks (or, with unblock, unblocks) a WhatsApp user from messaging our number.
   * Meta only allows blocking someone who wrote in the last 24 hours.
   */
  async blockUser(phone: string, unblock = false) {
    const body = await this.call(`${this.phoneNumberId}/block_users`, {
      method: unblock ? 'DELETE' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        block_users: [{ user: phone.replace(/\D/g, '') }],
      }),
    });
    const failed = asArray((body.block_users as Obj | undefined)?.failed_users);
    if (failed.length) {
      const detail = asArray(failed[0].errors)[0] as Obj | undefined;
      throw new MetaError(
        `Meta could not ${unblock ? 'unblock' : 'block'} the number: ${detail?.message ?? 'unknown reason'}`,
        400,
        typeof detail?.code === 'number' ? detail.code : undefined,
      );
    }
  }

  /** All templates on the WhatsApp Business Account, following Meta's paging. */
  async listTemplates(wabaId: string): Promise<WhatsAppTemplate[]> {
    const items: unknown[] = [];
    let after: string | undefined;
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({
        fields: 'name,language,status,category,components,parameter_format',
        limit: '100',
      });
      if (after) query.set('after', after);
      const body = await this.call(`${wabaId}/message_templates?${query}`, {
        method: 'GET',
      });
      items.push(...asArray(body.data));
      after = (body.paging as Obj | undefined)?.cursors?.after;
      if (!(body.paging as Obj | undefined)?.next || !after) break;
    }
    return parseTemplates(items);
  }

  /** Uploads a file to Meta and returns its media id (valid for 30 days). */
  async uploadMedia(file: Buffer, mimeType: string, filename: string) {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimeType);
    form.append(
      'file',
      new Blob([new Uint8Array(file)], { type: mimeType }),
      filename,
    );
    const body = await this.call(`${this.phoneNumberId}/media`, {
      method: 'POST',
      body: form,
    });
    return String(body.id);
  }

  /** Downloads an inbound media file by its Meta media id. */
  async downloadMedia(
    mediaId: string,
  ): Promise<{ body: Buffer; mimeType: string }> {
    const meta = await this.call(mediaId, { method: 'GET' });
    const response = await this.fetchImpl(String(meta.url), {
      headers: { authorization: `Bearer ${this.accessToken}` },
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok)
      throw new MetaError(
        `Media download failed: ${response.status}`,
        response.status,
      );
    return {
      body: Buffer.from(await response.arrayBuffer()),
      mimeType: String(
        meta.mime_type ??
          response.headers.get('content-type') ??
          'application/octet-stream',
      ),
    };
  }
}
