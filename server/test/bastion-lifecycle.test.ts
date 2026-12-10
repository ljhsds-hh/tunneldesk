import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { App } from '../src/app.js';
import type { BastionProfile, HostConfig } from '../src/types.js';

const TARGET =
  '/subscriptions/example/resourceGroups/rg-demo/providers/Microsoft.Compute/virtualMachines/vm-demo';

const PROFILE: BastionProfile = {
  name: 'bastion-demo',
  resourceGroup: 'rg-demo',
  targetResourceId: TARGET,
  rdpUsername: '',
  rdpPasswordCipher: null,
  autoStartTunnel: false,
  rdpUseAllMonitors: false,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const dataDirs: string[] = [];

afterEach(() => {
  delete process.env.TUNNELDESK_DATA_DIR;
  for (const dir of dataDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function createApp(connectionType: 'ssh' | 'azure-bastion'): Promise<App> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-lifecycle-'));
  dataDirs.push(dir);
  process.env.TUNNELDESK_DATA_DIR = dir;
  const { App: AppCtor } = await import('../src/app.js');
  const app = new AppCtor();
  const host: HostConfig = {
    id: 'host_1',
    name: 'B',
    connectionType,
    host: connectionType === 'azure-bastion' ? '127.0.0.1' : '10.0.0.1',
    port: connectionType === 'azure-bastion' ? 50022 : 22,
    username: 'u',
    keyPath: path.join(dir, 'key'),
    keyComment: 'test',
    hostKeyFingerprint: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  await app.store.update((draft) => {
    draft.hosts = [host];
    draft.activeHostId = host.id;
    draft.bastion = PROFILE;
  });
  return app;
}

describe('Bastion lifecycle vs active SSH', () => {
  it('does not disconnect a direct SSH link when the Bastion target changes', async () => {
    const app = await createApp('ssh');
    const disconnect = vi.spyOn(app.link, 'disconnect');

    await app.saveBastion({
      name: 'bastion-demo-2',
      resourceGroup: 'rg-demo',
      targetResourceId: TARGET,
      rdpUsername: '',
      autoStartTunnel: false,
    });

    expect(disconnect).not.toHaveBeenCalled();
    expect(app.store.get().bastion?.name).toBe('bastion-demo-2');
    await app.shutdown();
  });

  it('still disconnects when the active host actually uses the 50022 tunnel', async () => {
    const app = await createApp('azure-bastion');
    const disconnect = vi.spyOn(app.link, 'disconnect');

    await app.saveBastion({
      name: 'bastion-demo-2',
      resourceGroup: 'rg-demo',
      targetResourceId: TARGET,
      rdpUsername: '',
      autoStartTunnel: false,
    });

    expect(disconnect).toHaveBeenCalled();
    await app.shutdown();
  });

  it('does not disconnect direct SSH when stopping the 50022 tunnel', async () => {
    const app = await createApp('ssh');
    const disconnect = vi.spyOn(app.link, 'disconnect');

    await app.stopBastionTunnel();
    expect(disconnect).not.toHaveBeenCalled();

    await app.resetBastion();
    expect(disconnect).not.toHaveBeenCalled();
    await app.shutdown();
  });

  it('only pauses SSH auto-reconnect for tunnel failures when the host is using Bastion', async () => {
    const direct = await createApp('ssh');
    const directAuto = vi.spyOn(direct.link, 'setAutoReconnect');
    direct.bastion.emit('down');
    expect(directAuto).not.toHaveBeenCalledWith(false);
    await direct.shutdown();

    const bastion = await createApp('azure-bastion');
    const bastionAuto = vi.spyOn(bastion.link, 'setAutoReconnect');
    bastion.bastion.emit('down');
    expect(bastionAuto).toHaveBeenCalledWith(false);
    await bastion.shutdown();
  });
});
