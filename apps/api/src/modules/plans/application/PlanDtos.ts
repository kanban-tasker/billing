import type { z } from 'zod';
import type { planSchema, planUpdateSchema } from '../infrastructure/http/plan.schema.js';

export type PlanCreateInput = z.infer<typeof planSchema>;
export type PlanUpdateInput = z.infer<typeof planUpdateSchema>;
