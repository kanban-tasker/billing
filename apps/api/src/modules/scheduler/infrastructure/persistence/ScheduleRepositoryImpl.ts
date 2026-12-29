import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { BillingSchedule, ScheduleRepository } from '../../domain/ScheduleRepository.js';
import { ScheduleDao } from './ScheduleDao.js';

@injectable()
export class ScheduleRepositoryImpl implements ScheduleRepository {
  constructor(
    @inject(TYPES.ScheduleDao) private readonly dao: ScheduleDao,
    @inject(TYPES.ScheduleQueueName) private readonly queueName: string
  ) {}

  configure(schedules: readonly BillingSchedule[], replace = false): Promise<void> {
    return this.dao.configure(this.queueName, schedules, replace);
  }

  enqueueDue(schedules: readonly BillingSchedule[]): Promise<number> {
    return this.dao.enqueueDue(this.queueName, schedules);
  }
}
