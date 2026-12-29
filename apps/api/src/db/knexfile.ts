import type { Knex } from 'knex';
import { createKnexConfig } from './knex.js';

export default createKnexConfig() satisfies Knex.Config;
