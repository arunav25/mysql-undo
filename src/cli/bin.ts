#!/usr/bin/env node
import { realIo } from './io.js';
import { main } from './main.js';

const code = await main(process.argv.slice(2), realIo());
process.exitCode = code;
// Output is written. If a handle still keeps the loop alive, do not hang: leave after a short grace period.
setTimeout(() => process.exit(code), 3000).unref();
