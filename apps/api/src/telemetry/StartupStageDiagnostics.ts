import { performance } from 'node:perf_hooks';

type StartupStage = 'telemetry' | 'migration' | 'database-compatibility' | 'google-play-authority' |
  'rate-limits' | 'scheduler' | 'http-listening';
type Completion = 'completed' | 'failed';
type StartupEvent = {
  message: 'billing.startup-stage';
  stage: StartupStage | 'composition-ready';
  outcome: 'started' | Completion;
  durationMs: number;
  timingMeasured: boolean;
};

const stages = new Set(['telemetry', 'migration', 'database-compatibility', 'google-play-authority',
  'rate-limits', 'scheduler', 'http-listening']);
const unmeasured = { durationMs: 0, timingMeasured: false };

export class StartupStageDiagnostics {
  constructor(
    private readonly write: (event: StartupEvent) => void = event => console.log(JSON.stringify(event)),
    private readonly now: () => number = () => performance.now()
  ) {}

  compositionReady(): void {
    this.emit({ message: 'billing.startup-stage', stage: 'composition-ready', outcome: 'completed', ...unmeasured });
  }

  start(stage: StartupStage): (outcome: Completion) => void {
    if (!stages.has(stage)) return () => undefined;

    const started = this.readTime();
    this.emit({ message: 'billing.startup-stage', stage, outcome: 'started', ...unmeasured });
    let finished = false;

    return outcome => {
      if (finished || outcome !== 'completed' && outcome !== 'failed') return;
      finished = true;
      this.emit({ message: 'billing.startup-stage', stage, outcome, ...this.duration(started) });
    };
  }

  async measureAsync<T>(stage: StartupStage, work: () => PromiseLike<T>): Promise<T> {
    const finish = this.start(stage);
    try {
      const result = await work();
      finish('completed');
      return result;
    } catch (error) {
      finish('failed');
      throw error;
    }
  }

  private duration(started: number | undefined) {
    const ended = this.readTime();
    if (started === undefined || ended === undefined) return unmeasured;

    const elapsed = Math.round(ended - started);
    return Number.isSafeInteger(elapsed) && elapsed >= 0 && elapsed <= 3600000
      ? { durationMs: elapsed, timingMeasured: true }
      : unmeasured;
  }

  private readTime(): number | undefined {
    try {
      const value = this.now();
      return Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  private emit(event: StartupEvent): void {
    try {
      this.write(event);
    } catch {
      // Startup observation must not change the original gate or its failure.
    }
  }
}
