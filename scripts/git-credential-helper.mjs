#!/usr/bin/env node
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks).toString('utf8');
const host = input.match(/^host=(.+)$/m)?.[1]?.trim().toLowerCase();
const protocol = input.match(/^protocol=(.+)$/m)?.[1]?.trim().toLowerCase();
const endpoint = process.argv[2] || '';
if (host !== 'github.com' || protocol !== 'https') process.exit(0);
if (!/^http:\/\/127\.0\.0\.1:\d+\/credential$/.test(endpoint)) process.exit(0);
try {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: input,
    signal: AbortSignal.timeout(5_000)
  });
  if (response.status === 204 || !response.ok) process.exit(0);
  process.stdout.write(await response.text());
} catch {
  process.exit(0);
}
