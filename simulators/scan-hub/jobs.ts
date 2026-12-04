import { uuid } from '@ph/kernel';
import { newReport, runHubJob } from './hub';
import type { HubJobSpec, HubReport } from './hub';

interface Job {
  spec: HubJobSpec;
  report: HubReport;
  abort: AbortController;
}

/** Keeps the jobs of this simulator process (in memory: a simulator has no database). */
export class JobManager {
  private readonly jobs = new Map<string, Job>();

  /**
   * `mintHubToken` lets a job say "upload the same batch as hub X" without carrying X's credentials: the simulator is part of
   * the platform's test harness and shares its JWT secret, so it can sign a hub token like the identity service would.
   */
  constructor(
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly mintHubToken?: (hubId: string) => string,
    private readonly keep = 200,
  ) {}

  start(spec: HubJobSpec): string {
    const jobId = uuid();
    if (spec.asHubId && spec.asHubId !== spec.hubId && !spec.asToken && this.mintHubToken) spec = { ...spec, asToken: this.mintHubToken(spec.asHubId) };
    const job: Job = { spec, report: newReport(jobId, spec.sheets.length), abort: new AbortController() };
    this.jobs.set(jobId, job);
    // forget the oldest finished jobs so a long-running simulator does not grow without bound
    for (const [id, j] of this.jobs) {
      if (this.jobs.size <= this.keep) break;
      if (j.report.state === 'DONE' || j.report.state === 'FAILED' || j.report.state === 'CANCELLED') this.jobs.delete(id);
    }
    void runHubJob(spec, job.report, { now: this.now, signal: job.abort.signal }).catch((e) => {
      job.report.state = 'FAILED';
      job.report.done = true;
      job.report.errors.push(String(e));
    });
    return jobId;
  }

  get(jobId: string): HubReport | undefined {
    return this.jobs.get(jobId)?.report;
  }

  list(): Array<Pick<HubReport, 'jobId' | 'state' | 'sheetsPlanned' | 'uploaded' | 'duplicates' | 'conflicts'>> {
    return [...this.jobs.values()].map(({ report: r }) => ({ jobId: r.jobId, state: r.state, sheetsPlanned: r.sheetsPlanned, uploaded: r.uploaded, duplicates: r.duplicates, conflicts: r.conflicts }));
  }

  cancel(jobId: string): boolean {
    const j = this.jobs.get(jobId);
    if (!j) return false;
    j.abort.abort();
    return true;
  }

  stats() {
    const all = [...this.jobs.values()].map((j) => j.report);
    const sum = (k: 'sheetsPlanned' | 'uploaded' | 'duplicates' | 'conflicts' | 'retries' | 'resumed' | 'bytesSent' | 'restarts' | 'drops') => all.reduce((a, r) => a + r[k], 0);
    return {
      jobs: { total: all.length, running: all.filter((r) => r.state === 'RUNNING').length, done: all.filter((r) => r.state === 'DONE').length, failed: all.filter((r) => r.state === 'FAILED').length },
      sheetsPlanned: sum('sheetsPlanned'),
      uploaded: sum('uploaded'),
      duplicates: sum('duplicates'),
      conflicts: sum('conflicts'),
      retries: sum('retries'),
      resumed: sum('resumed'),
      bytesSent: sum('bytesSent'),
      restarts: sum('restarts'),
      drops: sum('drops'),
    };
  }
}
