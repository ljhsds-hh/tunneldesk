import { afterEach, describe, expect, it } from 'vitest';
import net from 'node:net';
import {
  findFreePort,
  isLoopbackHost,
  isPortFree,
  isValidBindAddress,
} from '../src/util/net.js';

const opened: net.Server[] = [];

afterEach(async () => {
  await Promise.all(
    opened.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

describe('port helpers', () => {
  it('detects a free port', async () => {
    expect(await isPortFree(0, '127.0.0.1')).toBe(true);
  });

  it('detects an occupied port', async () => {
    const server = net.createServer();
    opened.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    expect(await isPortFree(address.port, '127.0.0.1')).toBe(false);
  });

  it('only accepts loopback hosts for the console', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('127.0.0.2')).toBe(false);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('192.168.1.10')).toBe(false);
  });

  it('accepts localhost or a literal IP as a mapping bind address', () => {
    expect(isValidBindAddress('127.0.0.1')).toBe(true);
    expect(isValidBindAddress('0.0.0.0')).toBe(true);
    expect(isValidBindAddress('::1')).toBe(true);
    expect(isValidBindAddress('localhost')).toBe(true);
    expect(isValidBindAddress('example.com')).toBe(false);
    expect(isValidBindAddress('')).toBe(false);
  });

  it('finds the next free port', async () => {
    const server = net.createServer();
    opened.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const free = await findFreePort(address.port + 1);
    expect(free).toBe(address.port + 1);
  });
});
