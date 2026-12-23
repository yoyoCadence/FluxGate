#!/usr/bin/env node
// A stand-in CLI for tests. FAKE_CLI_LINES holds JSON lines to print; FAKE_CLI_SLEEP_MS keeps the process
// alive afterwards (to be killed by a timeout); FAKE_CLI_EXIT sets the exit code.
const lines = JSON.parse(process.env.FAKE_CLI_LINES ?? '[]');
for (const line of lines) process.stdout.write(JSON.stringify(line) + '\n');
const sleep = Number(process.env.FAKE_CLI_SLEEP_MS ?? 0);
setTimeout(() => process.exit(Number(process.env.FAKE_CLI_EXIT ?? 0)), sleep);
