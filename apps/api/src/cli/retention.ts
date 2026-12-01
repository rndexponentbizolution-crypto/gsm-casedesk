/**
 * Runs one retention pass now, using the RETENTION_* settings. The API also runs it
 * daily on its own; this is for previewing and for one-off runs.
 *
 *   npm run retention -- --dry-run     (counts only, deletes nothing)
 *   npm run retention
 *   container: node dist/cli/retention.js [--dry-run]
 */
import { resolve } from 'node:path';
import { loadEnv } from '../load-env';
import { AuditService } from '../audit.service';
import { PrismaService } from '../prisma.service';
import {
  RetentionService,
  retentionEnabled,
  retentionSettings,
  summarise,
} from '../retention';
import { StorageService } from '../storage';

// src/cli and dist/cli are both two levels below apps/api.
loadEnv(resolve(__dirname, '..', '..'));

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const settings = retentionSettings();
  if (!retentionEnabled(settings)) {
    console.log(
      'No RETENTION_* setting is present, so CaseDesk keeps everything. Nothing to do.',
    );
    return;
  }
  const prisma = new PrismaService();
  try {
    const result = await new RetentionService(
      prisma,
      new AuditService(prisma),
      new StorageService(),
    ).run({ dryRun, settings });
    console.log(
      `Retention ${dryRun ? 'dry run' : 'pass'}: ${summarise(result)}`,
    );
    if (result.filesFailed) {
      console.error(
        `${result.filesFailed} stored files could not be deleted; the bucket lifecycle rule will remove them.`,
      );
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
