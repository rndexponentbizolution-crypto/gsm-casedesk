import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { type Access, requirePermission } from './permissions';
import { MetaClient, type WhatsAppTemplate } from './whatsapp';

/** How long Meta's template list is reused before asking again. */
const CACHE_MS = 5 * 60 * 1000;

export interface TemplateCatalogue {
  /** False until META_WABA_ID and META_ACCESS_TOKEN are set. */
  configured: boolean;
  templates: WhatsAppTemplate[];
}

/**
 * The approved WhatsApp message templates on the business account. They are
 * created and approved in Meta's WhatsApp Manager, not in CaseDesk; this reads
 * them so staff can send one when the 24-hour window has closed.
 */
@Injectable()
export class TemplatesService {
  private readonly log = new Logger('Templates');
  private cache?: { at: number; templates: WhatsAppTemplate[] };

  constructor(private readonly meta: MetaClient) {}

  private get wabaId() {
    return process.env.META_WABA_ID?.trim() ?? '';
  }

  get configured() {
    return Boolean(this.wabaId && process.env.META_ACCESS_TOKEN?.trim());
  }

  private async load(fresh = false): Promise<WhatsAppTemplate[]> {
    if (!this.configured) return [];
    if (!fresh && this.cache && Date.now() - this.cache.at < CACHE_MS)
      return this.cache.templates;
    try {
      const templates = await this.meta.listTemplates(this.wabaId);
      this.cache = { at: Date.now(), templates };
      return templates;
    } catch (error) {
      this.log.warn(`Could not load templates: ${(error as Error).message}`);
      throw new ServiceUnavailableException(
        "Couldn't load WhatsApp templates from Meta; try again shortly",
      );
    }
  }

  async list(actor: Access, fresh = false): Promise<TemplateCatalogue> {
    requirePermission(actor, 'tickets.reply');
    return { configured: this.configured, templates: await this.load(fresh) };
  }

  /**
   * The template to send, checked against Meta's current list (refreshed once if
   * it isn't in the cached copy, e.g. approved a minute ago).
   */
  async resolve(name: string, language: string, values: unknown) {
    if (!this.configured)
      throw new BadRequestException(
        'WhatsApp templates are not set up: META_WABA_ID is missing',
      );
    const match = (list: WhatsAppTemplate[]) =>
      list.find((item) => item.name === name && item.language === language);
    const template = match(await this.load()) ?? match(await this.load(true));
    if (!template)
      throw new BadRequestException(
        `No approved template "${name}" (${language}) on the WhatsApp account`,
      );
    if (!template.sendable)
      throw new BadRequestException(
        template.reason ?? 'Template not supported',
      );
    const given = Array.isArray(values) ? values : [];
    if (given.length !== template.fields.length)
      throw new BadRequestException(
        `"${name}" needs ${template.fields.length} value(s), got ${given.length}`,
      );
    const cleaned = given.map((value, index) => {
      const text = typeof value === 'string' ? value.trim() : '';
      const { label, part } = template.fields[index];
      if (!text) throw new BadRequestException(`Fill in ${label}`);
      // Meta rejects parameters with new lines, tabs or more than 4 spaces in a row.
      if (/[\n\t]| {5,}/.test(text))
        throw new BadRequestException(
          `${label} can't contain line breaks, tabs or long runs of spaces`,
        );
      if (part === 'button' && /\s/.test(text))
        throw new BadRequestException(`${label} can't contain spaces`);
      if (text.length > (part === 'header' ? 60 : 1024))
        throw new BadRequestException(`${label} is too long`);
      return text;
    });
    return { template, values: cleaned };
  }
}
