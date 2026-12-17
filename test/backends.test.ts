import { describe, expect, it } from 'vitest';
import { defaultBackendKind, nativeAvailable, parseBackendKind, resolveBackendFactory, resolveServerBuilder, type NativeLoader } from '../src/backends.js';
import { createBackend } from '../src/backend.js';
import { buildMcpServer } from '../src/mcp.js';
import { UserError } from '../src/types.js';

const mac = { platform: 'darwin' as const, helperPresent: () => true, helperBuildable: () => false };

describe('backends', () => {
  it('icloud resolves to createBackend and buildMcpServer', async () => {
    expect(await resolveBackendFactory('icloud')).toBe(createBackend);
    expect(await resolveServerBuilder('icloud')).toBe(buildMcpServer);
  });
  it('apple-native loads the bundled native module and builds a backend with this package\'s UserError', async () => {
    const factory = await resolveBackendFactory('apple-native', { readOnly: true });
    const backend = factory({ appleId: '', appPassword: '' });
    for (const k of ['mail', 'calendar', 'contacts', 'reminders', 'notes', 'messages', 'photos', 'music'] as const) expect(backend).toHaveProperty(k);
    await expect(backend.contacts.create({ fullName: 'x' })).rejects.toBeInstanceOf(UserError);
  });
  it('the native config enables sending only on an explicit allowSend', async () => {
    const seen: unknown[] = [];
    const load: NativeLoader = async () => ({
      buildNativeConfig: (o) => { seen.push(o); return {} as never; },
      createAppleNativeBackend: (() => ({})) as never,
      registerExtraTools: (() => []) as never,
      resolveToolsets: (() => new Set()) as never,
    });
    await resolveBackendFactory('apple-native', {}, load);
    await resolveBackendFactory('apple-native', { allowSend: true, readOnly: true }, load);
    expect(seen).toEqual([{}, { allowSend: true, readOnly: true }]);
  });
  it('a failure inside the native module is reported, not hidden', async () => {
    await expect(resolveBackendFactory('apple-native', {}, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
  });
  it('nativeAvailable: macOS and a helper that is built or buildable', () => {
    expect(nativeAvailable(mac)).toBe(true);
    expect(nativeAvailable({ ...mac, helperPresent: () => false, helperBuildable: () => true })).toBe(true);
    expect(nativeAvailable({ ...mac, helperPresent: () => false })).toBe(false);
    expect(nativeAvailable({ ...mac, platform: 'linux' })).toBe(false);
  });
  it('default kind: flag, then saved config, then native on a Mac where it is usable, else icloud', async () => {
    expect(await defaultBackendKind('icloud', 'apple-native', 'darwin', mac)).toBe('icloud');
    expect(await defaultBackendKind('apple-native', 'icloud', 'darwin', mac)).toBe('apple-native');
    expect(await defaultBackendKind(undefined, 'icloud', 'darwin', mac)).toBe('icloud');
    expect(await defaultBackendKind(undefined, 'apple-native', 'linux', mac)).toBe('apple-native');
    expect(await defaultBackendKind(undefined, undefined, 'darwin', mac)).toBe('apple-native');
    expect(await defaultBackendKind(undefined, undefined, 'linux', mac)).toBe('icloud');
    expect(await defaultBackendKind(undefined, undefined, 'darwin', { ...mac, helperPresent: () => false })).toBe('icloud');
  });
  it('rejects an unknown kind', () => {
    expect(() => parseBackendKind('x')).toThrow(UserError);
  });
});
