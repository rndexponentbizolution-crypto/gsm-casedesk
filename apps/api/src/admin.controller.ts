import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  AdminService,
  type FieldAgentInput,
  type StaffInput,
} from './admin.service';
import { type Actor, CurrentActor } from './auth';
import { UnregisteredSendersService } from './unregistered';

@Controller('api')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly unregistered: UnregisteredSendersService,
  ) {}

  // ---------- staff (staff.manage) ----------

  /** Permission catalogue and role defaults, for the admin screens. */
  @Get('staff/permissions')
  catalog(@CurrentActor() actor: Actor) {
    return this.admin.catalog(actor);
  }

  @Get('staff')
  listStaff(@CurrentActor() actor: Actor) {
    return this.admin.listStaff(actor);
  }

  /** Creates the account; the response carries a one-time temporary password. */
  @Post('staff')
  createStaff(@CurrentActor() actor: Actor, @Body() body: StaffInput) {
    return this.admin.createStaff(actor, body ?? {});
  }

  @Patch('staff/:id')
  updateStaff(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: StaffInput,
  ) {
    return this.admin.updateStaff(actor, id, body ?? {});
  }

  @Post('staff/:id/reset-password')
  resetPassword(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.admin.resetPassword(actor, id);
  }

  /** Lost phone: a new authenticator app and a new one-time password. */
  @Post('staff/:id/reset-authenticator')
  resetAuthenticator(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.admin.resetAuthenticator(actor, id);
  }

  // ---------- your own availability ----------

  @Get('me/availability')
  availability(@CurrentActor() actor: Actor) {
    return this.admin.availability(actor);
  }

  @Post('me/availability')
  setAvailability(
    @CurrentActor() actor: Actor,
    @Body() body: { available?: unknown },
  ) {
    return this.admin.setAvailability(actor, body?.available);
  }

  // ---------- field agents ----------

  /** Any signed-in staff member can look agents up. */
  @Get('field-agents')
  fieldAgents() {
    return this.admin.listFieldAgents();
  }

  @Post('field-agents')
  createFieldAgent(
    @CurrentActor() actor: Actor,
    @Body() body: FieldAgentInput,
  ) {
    return this.admin.createFieldAgent(actor, body ?? {});
  }

  /**
   * Allowlist upload: multipart "file" (CSV, up to 1 MB). Form fields dryRun=true to
   * preview, deactivateMissing=true to make the file the whole allowlist.
   */
  @Post('field-agents/import')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 1024 * 1024, files: 1 } }),
  )
  importFieldAgents(
    @CurrentActor() actor: Actor,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: { dryRun?: string; deactivateMissing?: string },
  ) {
    if (!file) throw new BadRequestException('Attach the CSV file as "file"');
    return this.admin.importFieldAgents(actor, file.buffer.toString('utf8'), {
      dryRun: body?.dryRun === 'true',
      deactivateMissing: body?.deactivateMissing === 'true',
    });
  }

  // ---------- numbers that are not on the allowlist ----------

  @Get('unregistered-senders')
  unregisteredSenders(@CurrentActor() actor: Actor) {
    return this.unregistered.list(actor);
  }

  @Post('unregistered-senders/:id/review')
  reviewSender(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.unregistered.review(actor, id);
  }

  @Post('unregistered-senders/:id/unblock')
  unblockSender(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.unregistered.unblock(actor, id);
  }

  @Patch('field-agents/:id')
  updateFieldAgent(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: FieldAgentInput,
  ) {
    return this.admin.updateFieldAgent(actor, id, body ?? {});
  }
}
