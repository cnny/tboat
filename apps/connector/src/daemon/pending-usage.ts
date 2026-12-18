import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import type { ConnectorUsageReport, DesktopUsageReport } from '@tboat/protocol';

// A report is removed only after acknowledgement. A lost HTTP response is safe:
// the server deduplicates the desktop event ID or the connector job + attempt.
export class PendingUsage<T extends DesktopUsageReport | ConnectorUsageReport> {
  private readonly directory: string;
  private flushing = false;

  constructor(
    root: string,
    scope: string[],
    private readonly schema: z.ZodType<T>,
    private readonly send: (report: T) => Promise<boolean>,
  ) {
    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    this.directory = path.join(root, 'pending-usage', key);
  }

  public async record(report: T): Promise<void> {
    try {
      const data = this.schema.parse(report);
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const file = path.join(this.directory, randomUUID());
      await writeFile(file, JSON.stringify(data), { mode: 0o600 });
      await rename(file, file + '.json');
      void this.flush();
    } catch {
      console.warn('[TBoat] Could not save usage report');
    }
  }

  // Called after a turn and on the existing connection heartbeat, never on a separate timer.
  public async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      const files = await readdir(this.directory);
      for (const name of files) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(this.directory, name);
        const report = this.schema.safeParse(JSON.parse(await readFile(file, 'utf8')));
        if (!report.success) continue;
        if (!(await this.send(report.data))) break;
        await unlink(file);
      }
    } catch {
      // No pending files or the connection is down. Leave unacknowledged reports in place.
    } finally {
      this.flushing = false;
    }
  }
}
