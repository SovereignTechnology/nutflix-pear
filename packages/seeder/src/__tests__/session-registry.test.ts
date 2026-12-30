import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RateLimiter } from '../net/rate-limit.js';
import { SessionRegistry } from '../net/session-registry.js';
import {
  FakeStream,
  capturedLogger,
  honestEngine,
  loadedBanList,
  noiseKey,
  tmpDir,
} from './helpers.js';

describe('SessionRegistry', () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    const t = await tmpDir();
    dir = t.dir;
    cleanup = t.rm;
  });
  afterEach(() => cleanup());

  it('a stream that has closed already takes no slot: nothing would give it back', async () => {
    const rateLimiter = new RateLimiter();
    const sessions = new SessionRegistry({
      engine: honestEngine(),
      banList: await loadedBanList(dir),
      rateLimiter,
      logger: capturedLogger().logger,
    });
    const gone = new FakeStream(noiseKey(1));
    gone.destroy();
    await gone.closed();
    expect(sessions.admit(gone)).toBeNull();
    expect(rateLimiter.activeStreams).toBe(0);
    expect(sessions.size).toBe(0);

    const open = new FakeStream(noiseKey(1));
    expect(sessions.admit(open)).not.toBeNull();
    expect(rateLimiter.activeStreams).toBe(1);
    open.destroy();
    await open.closed();
    expect(rateLimiter.activeStreams).toBe(0);
  });
});
