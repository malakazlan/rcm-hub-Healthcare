import { createLogger } from '@rcm/logger';
import { seed } from './seed.ts';

await seed(createLogger({ service: 'seed', build: 'dev' }));
