/**
 * Round 3 of the 2026-12 review (pear #196, contracts v22; the maintainer's decision: confirm above
 * an amount, no aggregate cap): the host's question for a paid play above the amount set, as main
 * checks it (`isConfirmForm`) and words it (`describeHostConfirm`).
 */
import { describe, expect, it } from 'vitest';

import { isConfirmForm } from '../../ipc/guards.js';
import type { PlayPriceForm } from '../../ipc/protocol.js';
import { describeHostConfirm } from '../host-confirm.js';

const FORM: PlayPriceForm = {
  kind: 'play-price',
  title: 'Hohmann transfers explained with a garden hose',
  rendition: '1080p',
  satsPerBlock: 2 as never,
  blocks: 7_191,
  budgetBlocks: 14_386,
  worstSats: 28_772 as never,
  aboveSats: 10_000 as never,
};

describe('the paid-play question (contracts v22)', () => {
  it('names the video, the worst case, the per-block price, a full watch and the amount set', () => {
    expect(isConfirmForm(FORM)).toBe(true);
    const p = describeHostConfirm(FORM);
    expect(p.title).toBe('Paid video');
    expect(p.message).toBe(
      'Play “Hohmann transfers explained with a garden hose”? It may cost up to 28,772 sats.',
    );
    expect(p.detail).toContain('2 sats per block of video');
    expect(p.detail).toContain('Watching all of 1080p once is 7,191 blocks, 14,382 sats.');
    expect(p.detail).toContain('up to 14,386 blocks');
    expect(p.detail).toContain('more than 10,000 sats, the amount you set');
    expect(p.confirmLabel).toBe('Play (up to 28,772 sats)');
  });

  it('a creator’s title cannot steer the dialog: control and direction characters go, it is clipped', () => {
    const p = describeHostConfirm({ ...FORM, title: `Free‮${'x'.repeat(300)}` });
    expect(p.message).not.toContain('‮');
    expect(p.message.length).toBeLessThan(200);
  });

  it('main refuses a question whose sums do not add up, that was not due, or that is out of shape', () => {
    const bad: unknown[] = [
      { ...FORM, worstSats: 28_771 },
      { ...FORM, budgetBlocks: 14_387 },
      { ...FORM, aboveSats: 28_772 }, // not more than the amount: never asked
      { ...FORM, blocks: 14_387 }, // a full watch past the budget
      { ...FORM, satsPerBlock: 0, worstSats: 0 },
      { ...FORM, satsPerBlock: -2, worstSats: -28_772 },
      { ...FORM, satsPerBlock: 1.5, worstSats: 21_579 },
      { ...FORM, aboveSats: 10_000_001 },
      { ...FORM, title: 'tab\tin title' },
      { ...FORM, rendition: '' },
      { ...FORM, extra: true },
    ];
    for (const f of bad) expect(isConfirmForm(f), JSON.stringify(f)).toBe(false);
  });
});
