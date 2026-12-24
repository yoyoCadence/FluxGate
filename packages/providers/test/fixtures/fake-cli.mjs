#!/usr/bin/env node
// A stand-in CLI for tests. FAKE_CLI_LINES holds JSON lines to print; FAKE_CLI_SLEEP_MS keeps the process
// alive afterwards (to be killed by a timeout); FAKE_CLI_EXIT sets the exit code. With FAKE_CLI_RECORD set,
// it first writes {argv, stdin, outputSchema} there (outputSchema: the file named after --output-schema).
import { readFileSync, writeFileSync } from 'node:fs';

const lines = JSON.parse(process.env.FAKE_CLI_LINES ?? '[]');
const finish = () => {
  for (const line of lines) process.stdout.write(JSON.stringify(line) + '\n');
  const sleep = Number(process.env.FAKE_CLI_SLEEP_MS ?? 0);
  setTimeout(() => process.exit(Number(process.env.FAKE_CLI_EXIT ?? 0)), sleep);
};

if (process.env.FAKE_CLI_RECORD) {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { stdin += d; });
  process.stdin.on('end', () => {
    const argv = process.argv.slice(2);
    const i = argv.indexOf('--output-schema');
    const outputSchema = i >= 0 ? JSON.parse(readFileSync(argv[i + 1], 'utf8')) : null;
    writeFileSync(process.env.FAKE_CLI_RECORD, JSON.stringify({ argv, stdin, outputSchema }));
    finish();
  });
} else {
  finish();
}
