/**
 * What the screens get from the shell. The coordinator's wrapper has to hand on every member the
 * adapter has, with every argument: what it leaves out is missing in the app, while the screens'
 * own tests, which use the adapter itself, stay green. So these mount real screens on the wrapper.
 */
import { act, createElement } from 'react';
import { mocks } from '@sovit/core';
import type { NetworkAdapter, Profile, Sha256Hex } from '@sovit/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, type Rendered } from '../../components/testing/render.js';
import { Settings } from '../../screens/Settings/Settings.js';
import { NfxWatch } from '../../screens/Watch/NfxWatch.js';
import { useIdentity } from '../hooks.js';
import { createShellModel } from '../model.js';

const { MockNetworkAdapter, NFX_VIDEOS, CHANNELS } = mocks;
const NFX_ON = { enabled: true, network: 'nfx:testnet:1', scopedRelays: [] } as const;
const SHA = 'ab'.repeat(32) as Sha256Hex;
const PEAR_IMAGE = `hyper://${'c'.repeat(64)}/3-1`;

const rendered: Rendered[] = [];
afterEach(() => {
  for (const r of rendered.splice(0)) r.unmount();
  vi.restoreAllMocks();
});

async function flush(rounds = 10): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

type Mock = InstanceType<typeof MockNetworkAdapter>;

/** `keeps: false`: a shell that keeps no videos, as the web client. */
async function shell(
  opts: { readonly keeps?: boolean } = {},
): Promise<{ readonly base: Mock; readonly wrapped: NetworkAdapter }> {
  const base = new MockNetworkAdapter({ nfx: true });
  await base.updateSettings({ nfx: NFX_ON });
  if (opts.keeps === false) delete (base as { kept?: unknown }).kept;
  return { base, wrapped: createShellModel(base).adapter };
}

async function seedSwitch(adapter: NetworkAdapter): Promise<boolean> {
  const r = render(createElement(Settings, { adapter, navigate: () => undefined }));
  rendered.push(r);
  await flush();
  return r.all('[id$="-nfx-seed"]').length > 0;
}

async function keepNotice(adapter: NetworkAdapter): Promise<boolean> {
  const r = render(
    createElement(NfxWatch, {
      adapter,
      navigate: () => undefined,
      videoId: NFX_VIDEOS[0]!.id,
      now: mocks.FIXTURE_NOW,
    }),
  );
  rendered.push(r);
  await flush();
  return r.all('.nf-nfxwatch__notice').length > 0;
}

describe('keeping free videos, through the shell (ADR 0027)', () => {
  it('Settings has "Seed free videos"', async () => {
    expect(await seedSwitch((await shell()).wrapped)).toBe(true);
  });

  it('the watch page says once what is shared', async () => {
    expect(await keepNotice((await shell()).wrapped)).toBe(true);
  });

  it('a shell that keeps nothing offers neither', async () => {
    const { wrapped } = await shell({ keeps: false });
    expect('kept' in wrapped).toBe(false);
    expect(await seedSwitch(wrapped)).toBe(false);
    expect(await keepNotice(wrapped)).toBe(false);
  });
});

describe('pictures, through the shell (ADR 0015)', () => {
  it('an image is asked for with exactly the arguments the screen gave', async () => {
    const { base, wrapped } = await shell();
    const image = vi.spyOn(base, 'image').mockResolvedValue('blob:x');
    await wrapped.image(PEAR_IMAGE, SHA, 7);
    await wrapped.image('https://a.example/x.png', SHA);
    await wrapped.image('https://a.example/x.png');
    expect(image.mock.calls).toEqual([
      [PEAR_IMAGE, SHA, 7],
      ['https://a.example/x.png', SHA],
      ['https://a.example/x.png'],
    ]);
  });

  it("the header's own avatar, stored over Pear, is asked for with its hash and size", async () => {
    const { base, wrapped } = await shell();
    const profile: Profile = {
      ...CHANNELS[0]!.profile,
      picture: PEAR_IMAGE,
      pictureSha256: SHA,
      pictureSize: 4321,
    };
    vi.spyOn(base, 'profile').mockResolvedValue(profile);
    const image = vi.spyOn(base, 'image').mockResolvedValue('blob:avatar');
    let shown: string | undefined;
    const Probe = (): null => {
      const id = useIdentity(wrapped);
      shown = id.status === 'signed-in' ? id.avatarSrc : undefined;
      return null;
    };
    rendered.push(render(createElement(Probe)));
    await flush();
    expect(image).toHaveBeenCalledWith(PEAR_IMAGE, SHA, 4321);
    expect(shown).toBe('blob:avatar');
  });
});
