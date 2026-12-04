#!/usr/bin/env node
import net from 'node:net';

const command = process.argv[2];
if (!['show-access-key', 'rotate-access-key'].includes(command) || process.argv.length !== 3) {
  process.stderr.write('Usage: node scripts/admin.mjs show-access-key | rotate-access-key\n');
  process.exit(2);
}

const socket = net.createConnection('/tmp/deltacodex-admin.sock');
let received = '';
const timeout = setTimeout(() => {
  process.stderr.write('DeltaCodex admin socket timed out. Is the server running?\n');
  socket.destroy();
  process.exit(1);
}, 3000);

socket.on('connect', () => socket.write(`${command}\n`));
socket.on('data', chunk => {
  received += chunk.toString('utf8');
  if (received.includes('\n')) {
    clearTimeout(timeout);
    const value = received.trim();
    if (!/^[A-Za-z0-9_-]{40,}$/.test(value)) {
      process.stderr.write('The server returned an invalid access key response.\n');
      process.exitCode = 1;
    } else {
      process.stdout.write(`${value}\n`);
    }
    socket.end();
  }
});
socket.on('error', error => {
  clearTimeout(timeout);
  process.stderr.write(`Could not access the protected owner key: ${error.message}\n`);
  process.exitCode = 1;
});
