import { serve } from './serve.ts';

// The name that the machine shows for the process, whatever its command line holds.
process.title = 'rcm-keys';
await serve(process.env);
