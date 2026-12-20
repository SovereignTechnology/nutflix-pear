/**
 * `src/ipc/` runs in every process, including the Bare worker (Bare 1.31: no TextEncoder,
 * TextDecoder, crypto, AbortController, process). These checks keep it that way; the sidecar
 * test (src/types/__tests__/sidecar.test.ts) proves it under the real `bare` binary.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const IPC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const sources = readdirSync(IPC_DIR)
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ f, src: readFileSync(join(IPC_DIR, f), 'utf8') }));

/** Source without comments and string/template/regex contents (keeps the code tokens). */
function code(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/`(?:[^`\\]|\\.)*`/g, '``');
}

describe('src/ipc boundaries', () => {
  it('has the expected modules', () => {
    // Issue #6 (ADR 0017) added `asar-path.ts`: a string-only helper main and the host share to
    // find the unpacked tree of a packaged build; it is held to the same rules as the rest.
    // Lane I2-paygate (ADR 0012 amendment) added `deadlines.ts`: numbers the host and the worker
    // share (the worker's `pay.build` deadline, the mint timeouts), held to the same rules.
    // Lane N2 (ADR 0016) added `recovery-checksum.ts`: main's re-check of a typed recovery
    // phrase's BIP-39 checksum from its word indices (main's bundle holds only src/main + src/ipc).
    // Pear #196 (2026-12 review, round 4) added `nfx-endpoints.ts`: the servers NFX reaches, by
    // the host's defaults and rules, which main's consent question reads too.
    expect(sources.map((s) => s.f).sort()).toEqual([
      'asar-path.ts',
      'codec.ts',
      'deadlines.ts',
      'errors.ts',
      'framing.ts',
      'guards.ts',
      'index.ts',
      'nfx-endpoints.ts',
      'protocol.ts',
      'recovery-checksum.ts',
      'wiremap.ts',
      'worker-guards.ts',
      'worker-protocol.ts',
    ]);
  });

  it.each(sources.map((s) => [s.f, s.src] as const))(
    '%s: imports only ./ modules at runtime and only TYPES from @sovit/core',
    (_f, src) => {
      const imports = [...src.matchAll(/^(import|export)\s+(type\s+)?[^;]*?from\s+'([^']+)'/gm)];
      for (const [stmt, , isType, spec] of imports) {
        if (spec === undefined) continue;
        if (spec.startsWith('./')) continue;
        expect(spec, stmt).toBe('@sovit/core');
        expect(
          isType,
          `runtime import from the @sovit/core root barrel (loads nostr-tools): ${stmt}`,
        ).toBe('type ');
      }
      expect(src).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
    },
  );

  it.each(sources.map((s) => [s.f, code(s.src)] as const))(
    '%s: uses no global Bare lacks (or that is Node/Electron-only)',
    (_f, c) => {
      for (const re of [
        /\bTextEncoder\b/,
        /\bTextDecoder\b/,
        /\bcrypto\b/,
        /\bAbortController\b/,
        /\bprocess\b/,
        /\bBuffer\b/,
        /\bBare\b/,
        /\bglobalThis\b/,
        /\bwindow\b/,
        /\bdocument\b/,
        /\bfetch\b/,
        /\bnew URL\b/,
        /\bsetTimeout\b|\bsetInterval\b/,
      ])
        expect(c).not.toMatch(re);
    },
  );
});
