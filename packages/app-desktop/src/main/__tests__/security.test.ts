/**
 * Design §3 rows 1, 4, 5: window-open deny and navigation `preventDefault` on a fake
 * webContents; permission request/check handlers (only `fullscreen` and
 * `clipboard-sanitized-write`, top-frame `app://nutflix` only); session policy; the window's
 * literal webPreferences; and `scripts/electron-security-lint.mjs` over this package.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserWindowConstructorOptions } from 'electron';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_PERMISSIONS,
  PACKAGED_REFUSED_SWITCHES,
  REMOTE_DEBUGGING_SWITCHES,
  SANDBOX_BYPASS_SWITCHES,
  allowPermissionCheck,
  allowPermissionRequest,
  hardenWebContents,
  installSessionPolicy,
  PACKAGED_ALLOWED_FEATURES,
  packagedRefusedFeature,
  packagedRefusedSwitch,
  remoteDebuggingSwitch,
  sandboxBypassSwitch,
  type HardenableWebContents,
  type PolicySession,
} from '../security.js';
import { createMainWindow, createPromptWindow, type BrowserWindowCtor } from '../window.js';
import { isAppOrigin, isAppUrl, privilegedSchemes } from '../schemes.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..', '..', '..');

type Listener = (event: { preventDefault(): void }, ...rest: unknown[]) => void;

class FakeWebContents implements HardenableWebContents {
  readonly id = 7;
  openHandler: ((details: unknown) => { action: 'deny' }) | undefined;
  readonly listeners = new Map<string, Listener[]>();
  setWindowOpenHandler(h: (details: unknown) => { action: 'deny' }): void {
    this.openHandler = h;
  }
  on(event: string, listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  /**
   * Emits like Electron: the event object carries the navigation's fields (`url`, `isMainFrame`;
   * Electron 45's `will-*-navigate` details), the deprecated positional URL follows. Returns
   * whether any listener called preventDefault.
   */
  emit(
    event: string,
    details: { readonly url?: string; readonly isMainFrame?: boolean } = {
      url: 'https://evil.example/',
      isMainFrame: true,
    },
  ): boolean {
    let prevented = false;
    for (const l of this.listeners.get(event) ?? []) {
      l(
        {
          ...details,
          preventDefault: () => {
            prevented = true;
          },
        },
        details.url,
      );
    }
    return prevented;
  }
}

const ALL_PERMISSIONS = [
  'ar',
  'clipboard-read',
  'clipboard-sanitized-write',
  'display-capture',
  'fullscreen',
  'geolocation',
  'hid',
  'idle-detection',
  'local-fonts',
  'media',
  'mediaKeySystem',
  'midi',
  'midiSysex',
  'notifications',
  'openExternal',
  'pointerLock',
  'serial',
  'storage-access',
  'usb',
  'window-management',
  'unknown',
];

describe('hardenWebContents', () => {
  it('denies every window.open (a Markdown _blank link opens nothing)', () => {
    const wc = new FakeWebContents();
    hardenWebContents(wc);
    expect(wc.openHandler?.({ url: 'https://example.com/', disposition: 'new-window' })).toEqual({
      action: 'deny',
    });
  });

  it('F25: hands the URL and the webContents id to main — and still denies, even if that throws', () => {
    const wc = new FakeWebContents();
    const seen: unknown[] = [];
    hardenWebContents(wc, (url, id) => {
      seen.push([url, id]);
      throw new Error('boom');
    });
    expect(wc.openHandler?.({ url: 'https://example.com/a' })).toEqual({ action: 'deny' });
    expect(wc.openHandler?.(null)).toEqual({ action: 'deny' });
    expect(seen).toEqual([
      ['https://example.com/a', 7],
      [undefined, 7],
    ]);
  });

  it.each(['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview'])(
    'prevents %s',
    (event) => {
      const wc = new FakeWebContents();
      hardenWebContents(wc);
      expect(wc.emit(event)).toBe(true);
    },
  );

  it('2026-12 review: a main-frame navigation is reported once, from will-frame-navigate; a subframe one is not; all are prevented', () => {
    const wc = new FakeWebContents();
    const seen: unknown[] = [];
    hardenWebContents(wc, undefined, (url, id) => {
      seen.push([url, id]);
      throw new Error('boom'); // blocked either way
    });
    const link = { url: 'lightning:lnbc10n1pexample', isMainFrame: true };
    // Electron emits will-frame-navigate first; a prevented one never reaches will-navigate,
    // but even if both fired the URL is reported once.
    expect(wc.emit('will-frame-navigate', link)).toBe(true);
    expect(wc.emit('will-navigate', link)).toBe(true);
    expect(wc.emit('will-redirect', link)).toBe(true);
    expect(wc.emit('will-frame-navigate', { url: 'https://ad.example/', isMainFrame: false })).toBe(
      true,
    );
    expect(wc.emit('will-frame-navigate', { url: 'https://x.example/' })).toBe(true); // no flag: not reported
    expect(seen).toEqual([['lightning:lnbc10n1pexample', 7]]);
  });
});

describe('permissions', () => {
  const app = 'app://nutflix/index.html';

  it('grants only fullscreen and clipboard-sanitized-write, only to the app top frame', () => {
    expect([...ALLOWED_PERMISSIONS].sort()).toEqual(['clipboard-sanitized-write', 'fullscreen']);
    for (const p of ALL_PERMISSIONS) {
      const want = ALLOWED_PERMISSIONS.has(p);
      expect(allowPermissionRequest(p, { isMainFrame: true, requestingUrl: app })).toBe(want);
      expect(allowPermissionCheck(p, 'app://nutflix', { isMainFrame: true })).toBe(want);
    }
  });

  it.each([
    ['a subframe', { isMainFrame: false, requestingUrl: app }],
    ['another origin', { isMainFrame: true, requestingUrl: 'https://evil.example/' }],
    ['no url', { isMainFrame: true }],
    ['a look-alike', { isMainFrame: true, requestingUrl: 'app://nutflix.evil/' }],
  ])('refuses fullscreen to %s', (_n, details) => {
    expect(allowPermissionRequest('fullscreen', details)).toBe(false);
  });

  it('check handler refuses subframes, embedded origins and other origins', () => {
    expect(allowPermissionCheck('fullscreen', 'app://nutflix', { isMainFrame: false })).toBe(false);
    expect(
      allowPermissionCheck('fullscreen', 'app://nutflix', {
        isMainFrame: true,
        embeddingOrigin: 'https://x',
      }),
    ).toBe(false);
    expect(allowPermissionCheck('fullscreen', 'https://evil.example', { isMainFrame: true })).toBe(
      false,
    );
  });

  it('installSessionPolicy wires both handlers, refuses devices, downloads and spell-check downloads', () => {
    const calls: string[] = [];
    let request: Parameters<PolicySession['setPermissionRequestHandler']>[0] | undefined;
    let check: Parameters<PolicySession['setPermissionCheckHandler']>[0] | undefined;
    let device: (() => boolean) | undefined;
    let download: ((e: { preventDefault(): void }) => void) | undefined;
    const ses: PolicySession = {
      setPermissionRequestHandler: (h) => {
        request = h;
      },
      setPermissionCheckHandler: (h) => {
        check = h;
      },
      setDevicePermissionHandler: (h) => {
        device = h;
      },
      setSpellCheckerEnabled: (on) => {
        calls.push(`spell:${String(on)}`);
      },
      on: (_event, l) => {
        download = l;
      },
    };
    installSessionPolicy(ses);
    const granted: boolean[] = [];
    request?.({}, 'geolocation', (g) => granted.push(g), {
      isMainFrame: true,
      requestingUrl: 'app://nutflix/',
    });
    request?.({}, 'fullscreen', (g) => granted.push(g), {
      isMainFrame: true,
      requestingUrl: 'app://nutflix/',
    });
    expect(granted).toEqual([false, true]);
    expect(check?.({}, 'notifications', 'app://nutflix', { isMainFrame: true })).toBe(false);
    expect(device?.()).toBe(false);
    expect(calls).toEqual(['spell:false']);
    let prevented = false;
    download?.({
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
  });
});

describe('schemes', () => {
  it('registers app and nf-media as standard + secure + stream (nf-media CORS too), and nothing more', () => {
    expect(privilegedSchemes()).toEqual([
      { scheme: 'app', privileges: { standard: true, secure: true, stream: true } },
      {
        scheme: 'nf-media',
        privileges: { standard: true, secure: true, stream: true, corsEnabled: true },
      },
    ]);
  });

  it('recognises the app origin exactly', () => {
    expect(isAppUrl('app://nutflix/index.html')).toBe(true);
    for (const u of ['app://nutflix.x/', 'app://x/', 'http://nutflix/', 'app://a@nutflix/', 42]) {
      expect(isAppUrl(u)).toBe(false);
    }
    expect(isAppOrigin('app://nutflix')).toBe(true);
    expect(isAppOrigin('app://nutflix/')).toBe(false);
  });
});

describe('the window (design §3 row 1)', () => {
  it('uses literal contextIsolation/sandbox/nodeIntegration and never touches webSecurity/webviewTag', () => {
    let seen: BrowserWindowConstructorOptions | undefined;
    const Ctor = function (this: unknown, o: BrowserWindowConstructorOptions) {
      seen = o;
    } as unknown as BrowserWindowCtor;
    createMainWindow(Ctor, '/app/dist/preload.cjs');
    const wp = seen?.webPreferences;
    expect(wp).toMatchObject({
      preload: '/app/dist/preload.cjs',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      spellcheck: false,
    });
    expect(wp && 'webSecurity' in wp).toBe(false);
    expect(wp && 'webviewTag' in wp).toBe(false);
    expect(wp && 'allowRunningInsecureContent' in wp).toBe(false);
    expect(wp && 'experimentalFeatures' in wp).toBe(false);
  });

  it('ADR 0013: the prompt window has the same literal posture, devtools off, modal to the app', () => {
    let seen: BrowserWindowConstructorOptions | undefined;
    const Ctor = function (this: unknown, o: BrowserWindowConstructorOptions) {
      seen = o;
    } as unknown as BrowserWindowCtor;
    const parent = {} as never;
    createPromptWindow(Ctor, '/app/dist/prompt-preload.cjs', parent);
    expect(seen).toMatchObject({ parent, modal: true, resizable: false, show: false });
    const wp = seen?.webPreferences;
    expect(wp).toMatchObject({
      preload: '/app/dist/prompt-preload.cjs',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      devTools: false,
    });
    expect(wp && 'webSecurity' in wp).toBe(false);
    expect(wp && 'webviewTag' in wp).toBe(false);
    createPromptWindow(Ctor, '/p.cjs', undefined);
    expect(seen && 'parent' in seen).toBe(false);
  });

  it('scripts/electron-security-lint.mjs passes on this package and sees the window', () => {
    const r = spawnSync(
      process.execPath,
      [join(repo, 'scripts', 'electron-security-lint.mjs'), join(repo, 'packages', 'app-desktop')],
      { encoding: 'utf8' },
    );
    expect(r.stdout).toBe('');
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(
      /[1-9]\d* window constructor\(s\), [1-9]\d* webPreferences object\(s\), 0 violations/,
    );
  });
});

describe('never --no-sandbox (D4)', () => {
  it('detects every sandbox bypass switch', () => {
    for (const s of SANDBOX_BYPASS_SWITCHES) {
      expect(sandboxBypassSwitch({ hasSwitch: (n) => n === s })).toBe(s);
    }
    expect(sandboxBypassSwitch({ hasSwitch: () => false })).toBeUndefined();
  });

  // Cross-lane review (round 4, LOW): D4's three plus the rest of Chromium's sandbox-off and
  // in-process switches. Written out here so dropping one from security.ts fails this test.
  it.each([
    'no-sandbox',
    'disable-gpu-sandbox',
    'no-zygote',
    'no-zygote-sandbox',
    'disable-seccomp-filter-sandbox',
    'disable-namespace-sandbox',
    'disable-setuid-sandbox',
    'disable-landlock-sandbox',
    'allow-sandbox-debugging',
    'gpu-sandbox-allow-sysv-shm',
    'disable-webnn-compiler-sandbox',
    'single-process',
    'in-process-gpu',
  ])('--%s is a sandbox bypass (refused in every build)', (sw) => {
    expect(SANDBOX_BYPASS_SWITCHES).toContain(sw);
    expect(sandboxBypassSwitch({ hasSwitch: (n) => n === sw })).toBe(sw);
  });

  it('the sandbox list is exactly those thirteen', () => {
    expect(SANDBOX_BYPASS_SWITCHES).toHaveLength(13);
    expect(new Set(SANDBOX_BYPASS_SWITCHES).size).toBe(13);
  });
});

describe('no process wrappers, V8 flags or isolation overrides in a packaged build (round 4)', () => {
  it.each([
    'renderer-cmd-prefix',
    'utility-cmd-prefix',
    'gpu-launcher',
    'zygote-cmd-prefix',
    'browser-subprocess-path',
    'js-flags',
    'disable-site-isolation-trials',
    'disable-web-security',
    // ADR 0017 Q12 (Cameron, 2026-10-03): the other ways to switch Chromium features.
    'enable-blink-features',
    'disable-blink-features',
    'force-fieldtrials',
    'force-fieldtrial-params',
  ])('--%s is refused when packaged', (sw) => {
    expect(PACKAGED_REFUSED_SWITCHES).toContain(sw);
    expect(packagedRefusedSwitch({ hasSwitch: (n) => n === sw })).toBe(sw);
  });

  it('exactly those twelve; none absent is reported; no switch sits in two lists', () => {
    expect(PACKAGED_REFUSED_SWITCHES).toHaveLength(12);
    expect(packagedRefusedSwitch({ hasSwitch: () => false })).toBeUndefined();
    const all = [
      ...SANDBOX_BYPASS_SWITCHES,
      ...REMOTE_DEBUGGING_SWITCHES,
      ...PACKAGED_REFUSED_SWITCHES,
    ];
    expect(new Set(all).size).toBe(all.length);
    // Chromium's own switch names: lower-case words joined by `-`, no `--` or `=value`.
    for (const s of all) expect(s).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });
});

describe('no DevTools protocol in a packaged build (issue #6, independent review)', () => {
  it('detects both remote-debugging switches (main refuses them when packaged)', () => {
    expect([...REMOTE_DEBUGGING_SWITCHES]).toEqual([
      'remote-debugging-port',
      'remote-debugging-pipe',
    ]);
    for (const s of REMOTE_DEBUGGING_SWITCHES)
      expect(remoteDebuggingSwitch({ hasSwitch: (n) => n === s })).toBe(s);
    expect(remoteDebuggingSwitch({ hasSwitch: () => false })).toBeUndefined();
  });
});

describe('feature lists in a packaged build: the allow-list only (ADR 0017 open question 11)', () => {
  /** A fake `app.commandLine`: the value Chromium reports for each switch present. */
  const cl = (v: Record<string, string> = {}) => ({
    hasSwitch: (n: string) => n in v,
    getSwitchValue: (n: string) => v[n] ?? '',
  });

  it('allows exactly the Wayland features, on either switch, with or without spaces', () => {
    expect([...PACKAGED_ALLOWED_FEATURES]).toEqual([
      'UseOzonePlatform',
      'WaylandWindowDecorations',
    ]);
    const wayland = 'UseOzonePlatform,WaylandWindowDecorations';
    expect(packagedRefusedFeature(cl({ 'enable-features': wayland }), [])).toBeUndefined();
    expect(
      packagedRefusedFeature(cl(), [
        `--enable-features=${wayland}`,
        '--disable-features=UseOzonePlatform',
      ]),
    ).toBeUndefined();
    expect(
      packagedRefusedFeature(cl(), [
        '--enable-features= UseOzonePlatform , WaylandWindowDecorations',
      ]),
    ).toBeUndefined();
    expect(
      packagedRefusedFeature(cl(), ['--ozone-platform=wayland', 'some-file.mp4']),
    ).toBeUndefined();
  });

  it.each([
    [
      'a sandbox layer turned off',
      ['--disable-features=NetworkServiceSandbox'],
      'NetworkServiceSandbox',
    ],
    [
      'the network service in process',
      ['--enable-features=NetworkServiceInProcess'],
      'NetworkServiceInProcess',
    ],
    ['one bad name among good ones', ['--enable-features=UseOzonePlatform,Evil'], 'Evil'],
    [
      'a field-trial suffix',
      ['--enable-features=UseOzonePlatform<Trial'],
      'UseOzonePlatform<Trial',
    ],
    ['field-trial params', ['--enable-features=UseOzonePlatform:p/1'], 'UseOzonePlatform:p/1'],
    ['a default override', ['--enable-features=*UseOzonePlatform'], '*UseOzonePlatform'],
    ['another case', ['--enable-features=useozoneplatform'], 'useozoneplatform'],
    ['an empty list', ['--enable-features='], '(empty)'],
    ['no value at all', ['--disable-features'], '(empty)'],
    ['an empty entry', ['--enable-features=UseOzonePlatform,,WaylandWindowDecorations'], '(empty)'],
    ['one dash', ['-disable-features=NetworkServiceSandbox'], 'NetworkServiceSandbox'],
    ['a Windows slash', ['/disable-features=NetworkServiceSandbox'], 'NetworkServiceSandbox'],
    ['an upper-case switch', ['--DISABLE-FEATURES=NetworkServiceSandbox'], 'NetworkServiceSandbox'],
  ])('refuses %s', (_why, argv, refused) => {
    expect(packagedRefusedFeature(cl(), argv)).toBe(refused);
  });

  it('a repeated switch: every occurrence is read, whichever one Chromium keeps', () => {
    // The last occurrence is clean, the first is not: refused.
    expect(
      packagedRefusedFeature(cl({ 'enable-features': 'UseOzonePlatform' }), [
        '--enable-features=NetworkServiceInProcess',
        '--enable-features=UseOzonePlatform',
      ]),
    ).toBe('NetworkServiceInProcess');
    // What Chromium reports is read too, even with nothing matching in argv.
    expect(packagedRefusedFeature(cl({ 'disable-features': 'NetworkServiceSandbox' }), [])).toBe(
      'NetworkServiceSandbox',
    );
  });
});
