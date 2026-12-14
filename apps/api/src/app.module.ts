import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { SentryGlobalFilter, SentryModule } from '@sentry/nestjs/setup';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { AppController } from './app.controller';
import { EmailController, EmailService, Mailer } from './email';
import { KeycloakAdmin } from './keycloak-admin';
import { AppService } from './app.service';
import { AuditExportService } from './audit-export';
import { AuditService } from './audit.service';
import { DriveFilingService } from './drive-filing';
import { AuthGuard, TokenVerifier } from './auth';
import { MessagingController } from './messaging.controller';
import { MessagingService } from './messaging.service';
import { MonitorController, MonitorService } from './monitor';
import { PrismaService } from './prisma.service';
import { RetentionService } from './retention';
import { RoutingService } from './routing';
import { ScannerService } from './scanner';
import { StorageService } from './storage';
import { TemplatesService } from './templates';
import { UnregisteredSendersService } from './unregistered';
import { MetaClient } from './whatsapp';

@Module({
  imports: [
    // Error tracking; does nothing unless SENTRY_DSN is set (see instrument.ts).
    SentryModule.forRoot(),
    // Per client IP, per instance. The Meta webhook and /health skip it.
    ThrottlerModule.forRoot([
      {
        ttl: 60_000,
        limit: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 300),
      },
    ]),
  ],
  controllers: [
    AppController,
    AdminController,
    MessagingController,
    MonitorController,
    EmailController,
  ],
  providers: [
    AdminService,
    AppService,
    EmailService,
    KeycloakAdmin,
    Mailer,
    AuditService,
    AuditExportService,
    DriveFilingService,
    MessagingService,
    MonitorService,
    PrismaService,
    RetentionService,
    RoutingService,
    ScannerService,
    StorageService,
    TemplatesService,
    TokenVerifier,
    UnregisteredSendersService,
    { provide: MetaClient, useFactory: () => new MetaClient() },
    // Reports unexpected errors (not 4xx HttpExceptions), then responds as Nest normally would.
    { provide: APP_FILTER, useClass: SentryGlobalFilter },
    // Throttle first so floods are rejected before token verification work.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AppModule {}
