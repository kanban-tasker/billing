export interface BillingSchedule {
  name: string;
  jobType: string;
  payload: Record<string, unknown>;
  enabled: boolean;
  intervalMs: number;
}

export interface ScheduleRepository {
  configure(schedules: readonly BillingSchedule[], replace?: boolean): Promise<void>;
  enqueueDue(schedules: readonly BillingSchedule[]): Promise<number>;
}
