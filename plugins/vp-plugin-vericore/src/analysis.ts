import type { DaemonHandle } from '@vplatform/contracts';

export const BUILD = 'vericore/workspace/buildIndex';
export const LINT = 'vericore/analysis/runLint';
export const RELOAD = 'vericore/workspace/reloadConstraints';
export const POLICY = 'vericore/workspace/getPolicy';
export const STATUS = 'vericore/workspace/analysisStatus';
const FINISHED = 'vericore/workspace/analysisFinished';

export interface FindingCounts {
  active_findings?: number;
  waived_findings?: number;
}

interface Job {
  job_id: number;
  method: string;
  state: 'running' | 'completed' | 'failed' | 'idle';
  phase?: string;
  elapsed_ms?: number;
  error?: { message?: string };
  result?: FindingCounts;
}

const stages: Record<string, string> = {
  queued: 'Queued', inputs: 'Reading inputs', index: 'Building index', symbols: 'Resolving symbols',
  modules: 'Checking modules', design: 'Checking design', diagnostics: 'Collecting diagnostics',
};

/** The initial wait is an RPC acknowledgement budget, never a wall-clock budget for the job. */
export async function runJob(
  daemon: DaemonHandle, method: string, params: Record<string, unknown>,
  waitMs: number | undefined, pollMs: number, current: () => boolean,
  progress: (message: string) => void,
): Promise<FindingCounts> {
  const label = method === BUILD ? 'Index' : method === RELOAD ? 'Reload' : 'Lint';
  const started = Date.now();
  const check = () => {
    if (!current()) throw new Error('Analysis daemon session changed');
  };
  check();
  progress(label + ' · Starting…');
  let jobId: number | undefined;
  let finished: Job | undefined;
  let wake: (() => void) | undefined;
  // Subscribe before submitting. A fast job can finish before the caller even sees its ID.
  const off = waitMs === undefined ? undefined : daemon.onNotification<Job>(FINISHED, event => {
    if (event?.method !== method || (jobId !== undefined && event.job_id !== jobId)) return;
    finished = event;
    wake?.();
  });
  const clock = setInterval(() => {
    if (current() && jobId === undefined) progress(label + ' · ' + Math.floor((Date.now() - started) / 1000) + ' s');
  }, 1000);
  try {
    const reply = await daemon.request<Record<string, unknown>, Job | FindingCounts>(
      method, waitMs === undefined ? params : { ...params, wait_ms: waitMs }, { timeoutMs: 0 });
    check();
    if (!reply || typeof reply !== 'object') throw new Error('Missing analysis response');
    if (!('state' in reply)) return reply;
    let job = reply;
    jobId = job.job_id;
    while (true) {
      check();
      if (!Number.isSafeInteger(jobId) || job.job_id !== jobId || job.method !== method) {
        throw new Error('Analysis job was replaced. Refresh the current target.');
      }
      if (job.state === 'failed') throw new Error(job.error?.message || label + ' failed');
      if (job.state === 'completed' && job.result) return job.result;
      if (job.state !== 'running') throw new Error('Invalid analysis job status');
      const seconds = Math.floor((job.elapsed_ms ?? Date.now() - started) / 1000);
      progress([label + ' #' + jobId, stages[job.phase ?? ''] ?? job.phase ?? 'Running', seconds + ' s'].join(' · '));
      if (finished?.job_id !== jobId) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, pollMs);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
      }
      check();
      job = finished?.job_id === jobId ? finished : await daemon.request(STATUS, {});
    }
  } finally {
    clearInterval(clock);
    off?.();
  }
}
