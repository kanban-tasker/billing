import type { z } from 'zod';
import type { productSchema, productUpdateSchema } from '../infrastructure/http/product.schema.js';

export type ProductCreateInput = z.infer<typeof productSchema>;
export type ProductUpdateInput = z.infer<typeof productUpdateSchema>;
