import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Query,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { type CaseExpectation, AppService, MAX_MEDIA_BYTES } from './app.service';
import { type Actor, CurrentActor, Public } from './auth';
import { messagingMode } from './config';
import { TemplatesService } from './templates';

const upload = FileInterceptor('file', {
  limits: { fileSize: MAX_MEDIA_BYTES, files: 1 },
});

/** Multipart fields arrive as strings. */
function jsonArray(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? [];
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new BadRequestException('values must be a JSON array');
  }
}

/** RFC 6266 filename, safe for any characters. */
const disposition = (name: string) =>
  `attachment; filename="${name.replace(/[^\w.\- ]+/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

@Controller()
export class AppController {
  constructor(
    private readonly app: AppService,
    private readonly templates: TemplatesService,
  ) {}

  @Public()
  @Get('health')
  async health() {
    const database = (await this.app.databaseReachable()) ? 'ok' : 'error';
    return {
      status: database === 'ok' ? 'ok' : 'degraded',
      database,
      mode: messagingMode(),
      timestamp: new Date().toISOString(),
    };
  }

  /** The signed-in user, as CaseDesk knows them, with their effective permissions. */
  @Get('api/me')
  me(@CurrentActor() actor: Actor) {
    return actor;
  }

  @Get('api/dashboard')
  dashboard(@CurrentActor() actor: Actor) {
    return this.app.dashboard(actor);
  }

  /** Open tickets, as summaries. */
  @Get('api/tickets')
  tickets(@CurrentActor() actor: Actor) {
    return this.app.tickets(actor);
  }

  /** Closed tickets, a page at a time. Declared before ":id", which would match it. */
  @Get('api/tickets/closed')
  closedTickets(
    @CurrentActor() actor: Actor,
    @Query('q') q?: string,
    @Query('type') type?: string,
    @Query('mine') mine?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.app.closedTickets(actor, {
      q,
      type,
      cursor,
      mine: mine === '1' || mine === 'true',
    });
  }

  /** Ticket counts per field agent. */
  @Get('api/field-agents/activity')
  fieldAgentActivity(@CurrentActor() actor: Actor) {
    return this.app.fieldAgentActivity(actor);
  }

  @Get('api/tickets/:id')
  async ticket(@CurrentActor() actor: Actor, @Param('id') id: string) {
    const ticket = await this.app.ticket(actor, id);
    if (!ticket)
      throw new BadRequestException('Ticket not found or not authorised');
    return ticket;
  }

  @Post('api/tickets/:id/reply')
  reply(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body()
    body: { text?: string; templateId?: string; expectedStatus?: string },
  ) {
    return this.app.reply(
      actor,
      id,
      body.text,
      body.templateId,
      body.expectedStatus,
    );
  }

  /** Approved WhatsApp templates from Meta (`?fresh=1` skips the 5-minute cache). */
  @Get('api/whatsapp/templates')
  whatsappTemplates(
    @CurrentActor() actor: Actor,
    @Query('fresh') fresh?: string,
  ) {
    return this.templates.list(actor, fresh === '1' || fresh === 'true');
  }

  /**
   * Send an approved template; `values` fill its fields in order. JSON, or multipart
   * (with `values` as a JSON array and a "file") when the template has a file header.
   */
  @Post('api/tickets/:id/template')
  @UseInterceptors(upload)
  async sendTemplate(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: { name?: string; language?: string; values?: unknown },
  ) {
    if (typeof body?.name !== 'string' || typeof body?.language !== 'string')
      throw new BadRequestException('Template name and language are required');
    // Check the ticket is reachable before asking Meta about the template.
    if (!(await this.app.ticket(actor, id)))
      throw new BadRequestException('Ticket not found or not authorised');
    const { template, values } = await this.templates.resolve(
      body.name,
      body.language,
      jsonArray(body.values),
    );
    return this.app.sendTemplate(actor, id, template, values, file);
  }

  /** Send a file (multipart field "file", optional "caption") to the field agent. */
  @Post('api/tickets/:id/media')
  @UseInterceptors(upload)
  sendMedia(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: { caption?: string },
  ) {
    return this.app.sendMedia(actor, id, file, body?.caption);
  }

  /** Download an attachment. Always served as a download, never rendered inline. */
  @Get('api/attachments/:id')
  async attachment(@CurrentActor() actor: Actor, @Param('id') id: string) {
    const file = await this.app.attachment(actor, id);
    return new StreamableFile(file.body, {
      type: file.mimeType,
      disposition: disposition(file.name),
      length: file.body.length,
    });
  }

  @Patch('api/tickets/:id/case')
  updateCase(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body()
    body: {
      queryType?: string;
      details?: Record<string, unknown>;
      expected?: CaseExpectation;
    },
  ) {
    return this.app.updateCase(actor, id, body ?? {});
  }

  @Get('api/query-types')
  queryTypes() {
    return this.app.queryTypes();
  }

  @Get('api/responses')
  responses() {
    return this.app.responses();
  }

  @Post('api/tickets/:id/reassign')
  reassign(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: { userId: string; expectedUserId?: string | null },
  ) {
    return this.app.reassign(actor, id, body.userId, body.expectedUserId);
  }

  @Post('api/tickets/:id/status')
  status(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: { status: string; expectedStatus?: string },
  ) {
    return this.app.changeStatus(
      actor,
      id,
      body.status,
      body.expectedStatus,
    );
  }

  @Get('api/reports')
  reports(
    @CurrentActor() actor: Actor,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.app.reports(actor, { from, to });
  }

  @Get('api/reports.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header(
    'Content-Disposition',
    'attachment; filename="gsm-casedesk-report.csv"',
  )
  reportCsv(
    @CurrentActor() actor: Actor,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.app.reportCsv(actor, { from, to });
  }

  /** SOP Step 6 daily log for one day (YYYY-MM-DD, Lusaka time; defaults to today). */
  @Get('api/reports/daily-log.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="gsm-daily-log.csv"')
  async dailyLog(@CurrentActor() actor: Actor, @Query('date') date?: string) {
    return (await this.app.dailyLogCsv(actor, date)).csv;
  }
}
