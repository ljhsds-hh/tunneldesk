import { describe, expect, it } from 'vitest';
import { openSshPublicKey } from '../src/ssh/keys.js';
import { generateKeyPairSync } from 'node:crypto';
import { Server, utils } from 'ssh2';
import { connectClient, HostKeyMismatchError, powershell } from '../src/ssh/client.js';

describe('ssh key encoding', () => {
  it('produces a parseable OpenSSH public key line', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    const { publicKey, fingerprint } = openSshPublicKey(privateKey, 'tunneldesk@test');
    expect(publicKey.startsWith('ssh-rsa AAAA')).toBe(true);
    expect(publicKey.endsWith('tunneldesk@test')).toBe(true);
    expect(fingerprint.startsWith('SHA256:')).toBe(true);
  });
});

describe('powershell encoder', () => {
  it('wraps scripts in -EncodedCommand', () => {
    const command = powershell("Write-Output 'ok'");
    expect(command).toContain('-EncodedCommand');
    const encoded = command.split(' ').at(-1) ?? '';
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toContain("Write-Output 'ok'");
  });
});

describe('host key verification', () => {
  it('blocks a changed fingerprint and accepts the pinned one', async () => {
    const hostKey = utils.generateKeyPairSync('rsa', { bits: 2048 }).private;
    const server = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on('authentication', (ctx) => ctx.accept());
      client.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const first = await connectClient({ host: '127.0.0.1', port, username: 'demo', password: 'x' });
      const fingerprint = first.hostKeyFingerprint;
      first.client.end();
      expect(fingerprint).toMatch(/^SHA256:/);

      try {
        await connectClient({
          host: '127.0.0.1',
          port,
          username: 'demo',
          password: 'x',
          expectedFingerprint: 'SHA256:not-the-same',
        });
        expect.fail('expected a host key mismatch');
      } catch (error) {
        expect(error).toBeInstanceOf(HostKeyMismatchError);
        expect((error as HostKeyMismatchError).actual).toBe(fingerprint);
      }

      const pinned = await connectClient({
        host: '127.0.0.1',
        port,
        username: 'demo',
        password: 'x',
        expectedFingerprint: fingerprint,
      });
      pinned.client.end();
    } finally {
      server.close();
    }
  });
});
