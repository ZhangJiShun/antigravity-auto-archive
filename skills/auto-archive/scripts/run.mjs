#!/usr/bin/env node
import { CliError, runCli } from '../../../scripts/auto-archive.mjs';

runCli().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`[auto-archive] error: ${err.message}`);
    process.exitCode = err instanceof CliError ? err.exitCode : 1;
  }
);
