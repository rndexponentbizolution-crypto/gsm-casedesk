/**
 * Re-computes the audit log's hash chain and reports the first broken event.
 * Exit code 0 = intact, 1 = broken (suitable for a scheduled job or alert).
 *
 *   npm run audit:verify
 *
 * Or checks copies downloaded from the Drive "Audit log" folder, in order: each
 * file's events, that consecutive files link up, and (when the database is
 * reachable) that each file is byte-for-byte the one CaseDesk uploaded.
 *
 *   npm run audit:verify -- --file "2026-12-10 09.00 audit log (42 events).jsonl" [--file next.jsonl ...]
 */
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { loadEnv } from '../load-env';
import { sha256, verifyExport } from '../audit-export';
import { AuditService } from '../audit.service';
import { PrismaService } from '../prisma.service';

// src/cli and dist/cli are both two levels below apps/api.
loadEnv(resolve(__dirname, '..', '..'));

async function verifyFiles(paths: string[]) {
  let previous: string | null | undefined;
  let prisma: PrismaService | null = null;
  if (process.env.DATABASE_URL) prisma = new PrismaService();
  try {
    for (const path of paths) {
      const content = readFileSync(path, 'utf8');
      const name = basename(path);
      const result = verifyExport(content);
      if (!result.ok) {
        console.error(`${name}: BROKEN: ${result.problem}`);
        process.exitCode = 1;
        return;
      }
      if (previous !== undefined && result.previousHash !== previous) {
        console.error(
          `${name}: does not follow on from the file before it (events are missing between them, or the files are out of order).`,
        );
        process.exitCode = 1;
        return;
      }
      previous = result.lastHash;
      let match = '';
      if (prisma) {
        const record = await prisma.auditExport
          .findFirst({ where: { sha256: sha256(content) } })
          .catch(() => null);
        match = record
          ? ' and identical to the copy CaseDesk uploaded'
          : ' (no upload with this exact content is on record: it was changed, or comes from another database)';
        if (!record) process.exitCode = 1;
      }
      console.log(`${name}: ${result.count} events intact${match}.`);
    }
  } finally {
    await prisma?.$disconnect();
  }
}

async function main() {
  const files = process.argv.flatMap((arg, index, all) =>
    all[index - 1] === '--file' ? [arg] : [],
  );
  if (files.length) return verifyFiles(files);
  const prisma = new PrismaService();
  try {
    const result = await new AuditService(prisma).verify();
    if (result.brokenAt) {
      console.error(
        `Audit chain BROKEN at event ${result.brokenAt} after ${result.checked} good events: ${result.reason}`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      `Audit chain intact: ${result.checked} events` +
        (result.purgedThrough
          ? ` (events up to ${result.purgedThrough} were deleted by the retention job)`
          : '') +
        (result.linkOnly
          ? ` (${result.linkOnly} older events predate content hashing; only their links were checked)`
          : ''),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
