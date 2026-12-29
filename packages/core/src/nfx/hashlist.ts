/**
 * Hash lists, content names and playlists (NFX-05 §§2–4). The hash list is the only object a
 * manifest anchors, by `root`: its bytes are checked against `root` before anything is parsed.
 * Integer fields are `bigint`, as the reader keeps every u64 nfx-proto keeps.
 */
import { fail, ok, type NfxResult } from './errors.js';
import { JsonNumber, JsonObject, isJsonArray, parseJson, type JsonValue } from './json.js';
import type { Manifest } from './manifest.js';
import type { VideoAddr } from './namespace.js';
import { decodeUtf8, isLowerHex, sha256Hex, utf8 } from './util.js';

/** Rendition id reserved for the metadata collection (NFX-03 §4, NFX-06 §2). */
export const RESERVED_RENDITION_ID = 'meta';

/** Renditions in one hash list (NFX-05 §2); every fetcher looks for a file in each of them. */
export const MAX_RENDITIONS = 32;
/*
 * This reader's own bounds (NFX-05 has none for a playlist). A playlist is the creator's bytes,
 * and whoever reads it (the app's media worker) has one thread for everything.
 */
/** Segments in one playlist: what one `sidx` can index, 36 hours of 2 s segments. */
export const MAX_PLAYLIST_SEGMENTS = 65_535;
/** One playlist, in bytes: far above `MAX_PLAYLIST_SEGMENTS` lines with their tags. */
export const MAX_PLAYLIST_BYTES = 16 * 1024 * 1024;

export const ROLES = [
  'playlist-master',
  'playlist',
  'init',
  'segment',
  'thumb',
  'subtitle',
] as const;
export type Role = (typeof ROLES)[number];

/** Whether a file of this role is a playlist, which NFX-05 §3 binds. */
const isPlaylist = (role: Role): boolean => role === 'playlist-master' || role === 'playlist';

/** One content-addressed file. */
export interface FileEntry {
  readonly name: string;
  readonly role: Role;
  readonly sha256: string;
  readonly size: bigint;
  readonly durMs: bigint | undefined;
}

export interface Rendition {
  readonly id: string;
  readonly playlist: string;
  readonly bandwidth: bigint;
  readonly codecs: string | undefined;
  readonly resolution: string | undefined;
}

/** The NFX-05 hash list. */
export interface HashList {
  readonly v: 1;
  readonly video: string;
  readonly files: readonly FileEntry[];
  readonly renditions: readonly Rendition[];
}

const bad = (reason: string): NfxResult<never> => fail('hash-list', reason);

/**
 * Verify hash-list `bytes` against a manifest's `root` (64 hex), address and `segs`. `root`
 * commits to the exact bytes, so the hash is checked before anything is parsed.
 */
export function verifyHashList(
  bytes: Uint8Array,
  root: string,
  video: VideoAddr,
  segs: bigint,
): NfxResult<HashList> {
  if (sha256Hex(bytes) !== root) return bad('sha256(bytes) does not equal the manifest root');
  const text = decodeUtf8(bytes);
  if (text === undefined) return bad('not a hash list: not UTF-8');
  const json = parseJson(text);
  if (!json.ok) return bad(`not a hash list: ${json.error}`);
  const list = decodeHashList(json.value);
  if (!list.ok) return list;
  const checked = check(list.value, video, segs);
  return checked === undefined ? list : bad(checked);
}

/** `verifyHashList` against the manifest that anchors it. */
export function verifyHashListFor(bytes: Uint8Array, manifest: Manifest): NfxResult<HashList> {
  return verifyHashList(bytes, manifest.root, manifest.addr, manifest.segs);
}

/**
 * The publisher's rendering: two-space indented JSON plus a trailing newline, the bytes
 * Python's `json.dumps(indent=2, ensure_ascii=False) + "\n"` and nfx-proto's `render` produce
 * for this structure. Only the root hash makes the bytes authoritative, not this layout.
 */
export function renderHashList(list: HashList): Uint8Array {
  const q = (s: string): string => JSON.stringify(s);
  const files = list.files.map((f) => {
    const members = [
      `"name": ${q(f.name)}`,
      `"role": ${q(f.role)}`,
      `"sha256": ${q(f.sha256)}`,
      `"size": ${f.size.toString()}`,
    ];
    if (f.durMs !== undefined) members.push(`"dur_ms": ${f.durMs.toString()}`);
    return pretty('{', members, '}', 4);
  });
  const renditions = list.renditions.map((r) => {
    const members = [
      `"id": ${q(r.id)}`,
      `"playlist": ${q(r.playlist)}`,
      `"bandwidth": ${r.bandwidth.toString()}`,
    ];
    if (r.codecs !== undefined) members.push(`"codecs": ${q(r.codecs)}`);
    if (r.resolution !== undefined) members.push(`"resolution": ${q(r.resolution)}`);
    return pretty('{', members, '}', 4);
  });
  const top = [
    '"v": 1',
    `"video": ${q(list.video)}`,
    `"files": ${pretty('[', files, ']', 2)}`,
    `"renditions": ${pretty('[', renditions, ']', 2)}`,
  ];
  return utf8(`${pretty('{', top, '}', 0)}\n`);
}

/**
 * Each hash list's files by sha256; of several entries with one hash the first counts. Made once
 * for a list, not for each playlist or name looked up in it: a list may name very many of both.
 */
const FILES = new WeakMap<HashList, ReadonlyMap<string, FileEntry>>();

function filesByHash(list: HashList): ReadonlyMap<string, FileEntry> {
  const known = FILES.get(list);
  if (known !== undefined) return known;
  const files = new Map<string, FileEntry>();
  for (const f of list.files) if (!files.has(f.sha256)) files.set(f.sha256, f);
  FILES.set(list, files);
  return files;
}

/** Resolve a content name (`<sha256-hex>.<ext>`, NFX-05 §3) to its file entry. */
export function resolveContentName(list: HashList, contentName: string): FileEntry | undefined {
  const hash = contentHash(contentName);
  return hash === undefined ? undefined : filesByHash(list).get(hash);
}

/**
 * The rendition whose playlist has this content name (`<sha256>.m3u8`): how a stream maps to
 * its rendition (NFX-10 §2). `undefined` for anything else.
 */
export function renditionForPlaylist(list: HashList, contentName: string): Rendition | undefined {
  const hash = contentHash(contentName);
  if (hash === undefined) return undefined;
  const file = list.files.find((f) => f.role === 'playlist' && f.sha256 === hash);
  return file === undefined ? undefined : list.renditions.find((r) => r.playlist === file.name);
}

/**
 * NFX-05 §3.1: every address in a playlist is a content name listed in `files`, and the text is
 * written the one way all players read alike. They disagree on where a line ends, where a tag
 * begins and which attribute counts, so anything else is refused: a player could find an address
 * in it that this check does not see. The reasons name a line, never what stands there.
 */
export function checkPlaylist(list: HashList, bytes: Uint8Array): NfxResult<void> {
  return readPlaylist(list, bytes, () => undefined);
}

/**
 * NFX-05 §4: what a file must be besides the bytes its hash names, checked before use or storage.
 * A playlist keeps to `checkPlaylist`. Any other file does not begin as a playlist: a seeder
 * serves it under any extension, so a player could be pointed at it as one.
 */
export function checkFile(list: HashList, role: Role, bytes: Uint8Array): NfxResult<void> {
  if (isPlaylist(role)) return checkPlaylist(list, bytes);
  return beginsAsPlaylist(bytes)
    ? fail('playlist', 'a file listed as another kind begins as a playlist')
    : ok(undefined);
}

/** One rendition's files, as its playlist orders them (NFX-06 §2's collection order). */
export interface RenditionFiles {
  readonly init: FileEntry;
  readonly segments: readonly FileEntry[];
}

/**
 * A rendition's init (its one `#EXT-X-MAP`) and its segments in playlist order (nfx-node
 * `video.rs`): what NFX-06 collects and what a progressive view concatenates. Membership comes
 * from the playlist, which must pass `checkPlaylist`, never from the hash list's file order, and
 * every line that is a name alone must name a segment.
 */
export function renditionMembers(
  list: HashList,
  playlistBytes: Uint8Array,
): NfxResult<RenditionFiles> {
  let init: FileEntry | undefined;
  const segments: FileEntry[] = [];
  const read = readPlaylist(list, playlistBytes, (tag, file) => {
    if (tag === 'EXT-X-MAP') {
      init = file;
    } else if (tag === '' && file !== undefined) {
      if (file.role !== 'segment') return 'the file it names is not listed as a segment';
      if (segments.length === MAX_PLAYLIST_SEGMENTS)
        return `more than ${String(MAX_PLAYLIST_SEGMENTS)} segments`;
      segments.push(file);
    }
    return undefined;
  });
  if (!read.ok) return read;
  if (init === undefined) return fail('playlist', 'no EXT-X-MAP');
  if (segments.length === 0) return fail('playlist', 'no segments');
  return ok({ init, segments });
}

/**
 * A partial seeder's beacon `chunks` (NFX-03 §4): how many of `list`'s entries it holds, an entry
 * being held when its file (by sha256) is in `held`. Two entries with one hash both count, and
 * the hash list itself is not an entry, as nfx-node's `seed.rs` counts it.
 */
export function heldEntryCount(list: HashList, held: ReadonlySet<string>): bigint {
  let n = 0n;
  for (const f of list.files) if (held.has(f.sha256)) n += 1n;
  return n;
}

/** The Blossom rule (NFX-05 §4): `sha256(bytes) == expected`, checked before use or storage. */
export function verifyFile(expectedSha256: string, bytes: Uint8Array): NfxResult<void> {
  if (!isLowerHex(expectedSha256, 64)) return bad('expected sha256 is not 64 lowercase hex');
  return sha256Hex(bytes) === expectedSha256
    ? ok(undefined)
    : bad('file bytes do not match their sha256');
}

/** The hash in a content name (NFX-05 §3): 64 lowercase hex, `.`, ASCII letters and digits. */
function contentHash(contentName: string): string | undefined {
  return /^([0-9a-f]{64})\.[0-9A-Za-z]+$/.exec(contentName)?.[1];
}

/**
 * Reads a playlist as `checkPlaylist` allows it, and hands `each` line's tag (`''` for a line that
 * has none) and the file it names to `each`, which may refuse it with a reason.
 */
function readPlaylist(
  list: HashList,
  bytes: Uint8Array,
  each: (tag: string, file: FileEntry | undefined) => string | undefined,
): NfxResult<void> {
  if (bytes.length > MAX_PLAYLIST_BYTES)
    return fail('playlist', `over ${String(MAX_PLAYLIST_BYTES)} bytes`);
  const text = decodeUtf8(bytes);
  if (text === undefined) return fail('playlist', 'not UTF-8');
  const isStream = (tag: string): boolean => tag.startsWith('EXT-X-STREAM-INF');
  let n = 0;
  let before = '';
  let init = false;
  const refused = (reason: string): NfxResult<never> =>
    fail('playlist', `line ${String(n)}: ${reason}`);
  for (const line of lines(text)) {
    n++;
    if (n === 1) {
      if (line !== '#EXTM3U') return refused('it is not `#EXTM3U`');
      continue;
    }
    const read = readLine(line);
    if (typeof read === 'string') return refused(read);
    const { tag, name } = read;
    const stream = isStream(before);
    if (stream && (name === undefined || tag !== ''))
      return refused('a stream’s content name belongs here');
    const file = name === undefined ? undefined : resolveContentName(list, name);
    if (name !== undefined && file === undefined) return refused('not a listed content name');
    const playlist = stream || tag.includes('STREAM-INF') || tag.startsWith('EXT-X-MEDIA');
    if (playlist && file !== undefined && !isPlaylist(file.role))
      return refused('the file it names is not listed as a playlist');
    if (tag === 'EXT-X-MAP') {
      if (file?.role !== 'init') return refused('`#EXT-X-MAP` names no init');
      if (init) return refused('a second `#EXT-X-MAP`');
      init = true;
    }
    const reason = each(tag, file);
    if (reason !== undefined) return refused(reason);
    before = tag;
  }
  if (n === 0) return fail('playlist', 'empty');
  // With no line end after it, hls.js reads the end of its title as an address.
  if (isStream(before) || (before === 'EXTINF' && !text.endsWith('\n')))
    return fail('playlist', 'nothing follows its last tag');
  return ok(undefined);
}

/**
 * The most bytes of a tag's value that is no attribute list (NFX-05 §3.1 (3)). A player may look
 * for an attribute at every place in such a value, and a long one would hold up its page.
 */
const MAX_PLAIN_VALUE = 200;

/** What NFX-05 §3.1 (1) keeps out of a line: control characters and the two line separators. */
const ODD = /[\p{Cc}\u2028\u2029]/u;
const ODD_BUT_TAB = /(?!\t)[\p{Cc}\u2028\u2029]/u;
/**
 * What a player could take for the address of another server: `//`, `\` (a browser reads it as
 * `/`), or a scheme, which is a word and a `:` with no space after it.
 */
const ADDRESS = /\/\/|\\|(?<![0-9A-Za-z+.-])[A-Za-z][0-9A-Za-z+.-]*:(?! |$)/;

/**
 * A playlist's line after the first (NFX-05 §3.1): its tag's name, empty when it is none, and the
 * one address in it, for the caller to look up. Or why the line is refused.
 */
function readLine(line: string): { tag: string; name?: string | undefined } | string {
  if (line === '') return { tag: '' };
  const comment = line.startsWith('#') && !line.startsWith('#EXT');
  const tab = comment || line.startsWith('#EXTINF:');
  if ((tab ? ODD_BUT_TAB : ODD).test(line)) return 'a control character or a line separator';
  if (line.lastIndexOf('#EXT') > 0) return '`#EXT` after the start of the line';
  const elsewhere = 'an address where none belongs';
  // VLC and Kodi take some comments for tags of their own.
  if (comment) return ADDRESS.test(line) ? elsewhere : { tag: '' };
  if (!line.startsWith('#')) return { tag: '', name: line };
  const [, tag, value = ''] = /^#([0-9A-Za-z_-]+)(?::(.*))?$/.exec(line) ?? [];
  if (tag === undefined) return 'a tag’s name is letters, digits, `-` and `_`';
  if (tag === 'EXTINF') {
    const info = /^[0-9]+(?:\.[0-9]+)?(?:,(.*))?$/.exec(value);
    if (info === null) return '`#EXTINF` needs a number, then nothing or a comma and a title';
    return ADDRESS.test(info[1] ?? '') ? elsewhere : { tag };
  }
  if (!/[="]/.test(value)) {
    if (utf8(value).length > MAX_PLAIN_VALUE) return 'a long value that is no attribute list';
    return ADDRESS.test(value) ? elsewhere : { tag };
  }
  // An attribute list: `NAME=value` or `NAME="value"`, one comma between two, none after the last.
  const attribute = /([0-9A-Z-]+)=(?:"([^"]*)"|([0-9A-Za-z._-]+))(,|$)/y;
  let uri: string | undefined;
  for (let more = true; more;) {
    const found = attribute.exec(value);
    if (found === null) return 'a malformed attribute list';
    const [, name = '', quoted, plain = '', comma] = found;
    const v = quoted ?? plain;
    if (ADDRESS.test(v)) return elsewhere;
    if (name === 'URI') {
      if (uri !== undefined) return 'more than one `URI`';
      uri = v;
    } else if (/(?:URI|X-ASSET-LIST)$/.test(name.replace(/[0-9]/g, ''))) {
      // VLC reads a name without its digits, and ExoPlayer finds one at another's end.
      return 'an attribute other than `URI` names a file';
    }
    more = comma === ',';
  }
  return { tag, name: uri };
}

/**
 * Whether a player could read `bytes` as an HLS playlist: `#EXTM3U`, after nothing but white
 * space, control characters or a byte order mark, which ExoPlayer skips.
 */
function beginsAsPlaylist(bytes: Uint8Array): boolean {
  const mark = [0x23, 0x45, 0x58, 0x54, 0x4d, 0x33, 0x55]; // #EXTM3U
  const start = bytes.indexOf(0x23);
  if (start < 0 || mark.some((c, i) => bytes[start + i] !== c)) return false;
  // A piece at a time: a file is up to 64 MiB, and all of it may be white space.
  const piece = 64 * 1024;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  try {
    for (let at = 0; at < start; at += piece) {
      const end = Math.min(at + piece, start);
      const text = decoder.decode(bytes.subarray(at, end), { stream: end < start });
      // `\s` has U+FEFF and all of Unicode's White_Space but U+0085, a control character.
      if (!/^[\s\p{Cc}]*$/u.test(text)) return false;
    }
    return true;
  } catch {
    return false; // not UTF-8
  }
}

function check(list: HashList, video: VideoAddr, segs: bigint): string | undefined {
  if (list.video !== video.toString()) return "`video` does not equal the manifest's address";
  if (list.files.length === 0) return '`files` is empty';
  if (BigInt(list.files.length) !== segs) return 'manifest `segs` does not equal len(files)';
  const names = new Set<string>();
  const playlists = new Map<string, boolean>();
  for (const f of list.files) {
    if (f.name === '') return 'file with an empty name';
    // NFX-05 §2: a name is a position (licensed mode binds ciphertext to it).
    if (names.has(f.name)) return 'file names must be unique';
    names.add(f.name);
    if (!isLowerHex(f.sha256, 64)) return 'file sha256 is not 64 lowercase hex';
    if (f.durMs === 0n) return '`dur_ms` must be >= 1';
    // NFX-05 §2: whichever entry a reader finds by hash, it knows a playlist for one.
    const playlist = isPlaylist(f.role);
    if ((playlists.get(f.sha256) ?? playlist) !== playlist)
      return 'a playlist is listed under another role too';
    playlists.set(f.sha256, playlist);
  }
  if (list.renditions.length === 0) return '`renditions` is empty';
  if (list.renditions.length > MAX_RENDITIONS)
    return `more than ${String(MAX_RENDITIONS)} renditions`;
  // Names are unique by now. A map, not a `find` per rendition: a 16 MiB list could hold
  // ~10^5 of each, and that product would stall the worker.
  const playlistFiles = new Map(
    list.files.filter((f) => f.role === 'playlist').map((f) => [f.name, f] as const),
  );
  const ids = new Set<string>();
  const playlistNames = new Set<string>();
  const playlistHashes = new Set<string>();
  for (const r of list.renditions) {
    if (r.id === '' || r.id === RESERVED_RENDITION_ID || ids.has(r.id)) {
      return 'rendition ids must be unique, non-empty and not `meta`';
    }
    ids.add(r.id);
    const playlist = playlistFiles.get(r.playlist);
    if (playlist === undefined) return 'rendition `playlist` does not name a playlist file';
    // NFX-05 §2: a playlist's content name identifies its rendition (NFX-10 §2).
    if (playlistNames.has(r.playlist) || playlistHashes.has(playlist.sha256)) {
      return 'renditions must name distinct playlists';
    }
    playlistNames.add(r.playlist);
    playlistHashes.add(playlist.sha256);
    if (r.bandwidth === 0n) return '`bandwidth` must be >= 1';
    if (r.resolution !== undefined && !/^[0-9]+x[0-9]+$/.test(r.resolution)) {
      return '`resolution` must be <w>x<h>';
    }
  }
  return undefined;
}

/**
 * The hash list's fields, read as nfx-proto's serde structs read them: unknown fields are
 * ignored, a known field given twice is an error, an optional field may be absent or `null`.
 */
function decodeHashList(value: JsonValue): NfxResult<HashList> {
  const obj = struct(value, 'hash list', ['v', 'video', 'files', 'renditions']);
  if (!obj.ok) return obj;
  const v = u64(obj.value, 'v');
  if (!v.ok) return v;
  if (v.value !== 1n) return bad('`v` must be 1');
  const video = str(obj.value, 'video');
  if (!video.ok) return video;
  const rawFiles = obj.value.get('files');
  if (!isJsonArray(rawFiles)) return bad('missing or invalid `files`');
  const files: FileEntry[] = [];
  for (const raw of rawFiles) {
    const f = decodeFile(raw);
    if (!f.ok) return f;
    files.push(f.value);
  }
  const rawRenditions = obj.value.get('renditions');
  if (!isJsonArray(rawRenditions)) return bad('missing or invalid `renditions`');
  const renditions: Rendition[] = [];
  for (const raw of rawRenditions) {
    const r = decodeRendition(raw);
    if (!r.ok) return r;
    renditions.push(r.value);
  }
  return ok<HashList>({ v: 1, video: video.value, files, renditions });
}

function decodeFile(value: JsonValue): NfxResult<FileEntry> {
  const obj = struct(value, 'file', ['name', 'role', 'sha256', 'size', 'dur_ms']);
  if (!obj.ok) return obj;
  const name = str(obj.value, 'name');
  if (!name.ok) return name;
  const role = obj.value.get('role');
  if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
    return bad('`role` is not one of the six roles');
  }
  const sha256 = str(obj.value, 'sha256');
  if (!sha256.ok) return sha256;
  const size = u64(obj.value, 'size');
  if (!size.ok) return size;
  const durMs = optional(obj.value, 'dur_ms', u64);
  if (!durMs.ok) return durMs;
  return ok({
    name: name.value,
    role: role as Role,
    sha256: sha256.value,
    size: size.value,
    durMs: durMs.value,
  });
}

function decodeRendition(value: JsonValue): NfxResult<Rendition> {
  const obj = struct(value, 'rendition', ['id', 'playlist', 'bandwidth', 'codecs', 'resolution']);
  if (!obj.ok) return obj;
  const id = str(obj.value, 'id');
  if (!id.ok) return id;
  const playlist = str(obj.value, 'playlist');
  if (!playlist.ok) return playlist;
  const bandwidth = u64(obj.value, 'bandwidth');
  if (!bandwidth.ok) return bandwidth;
  const codecs = optional(obj.value, 'codecs', str);
  if (!codecs.ok) return codecs;
  const resolution = optional(obj.value, 'resolution', str);
  if (!resolution.ok) return resolution;
  return ok({
    id: id.value,
    playlist: playlist.value,
    bandwidth: bandwidth.value,
    codecs: codecs.value,
    resolution: resolution.value,
  });
}

function struct(value: JsonValue, what: string, fields: readonly string[]): NfxResult<JsonObject> {
  if (!(value instanceof JsonObject)) return bad(`${what} is not an object`);
  const { duplicates } = value;
  const repeated = fields.find((f) => duplicates.has(f));
  if (repeated !== undefined) return bad(`duplicate field \`${repeated}\` in ${what}`);
  return ok(value);
}

function str(obj: JsonObject, name: string): NfxResult<string> {
  const value = obj.get(name);
  return typeof value === 'string' ? ok(value) : bad(`missing or invalid \`${name}\``);
}

function u64(obj: JsonObject, name: string): NfxResult<bigint> {
  const value = obj.get(name);
  return value instanceof JsonNumber && value.int !== undefined && value.int >= 0n
    ? ok(value.int)
    : bad(`missing or invalid \`${name}\``);
}

/** An `Option` field: absent or `null` is `undefined`, anything else must parse. */
function optional<T>(
  obj: JsonObject,
  name: string,
  read: (obj: JsonObject, name: string) => NfxResult<T>,
): NfxResult<T | undefined> {
  const value = obj.get(name);
  return value === undefined || value === null ? ok(undefined) : read(obj, name);
}

/**
 * Rust's `str::lines`: split at LF or CRLF, no final empty line. A CR that no LF follows stays in
 * the line. One line at a time: a file of newlines only is millions of them.
 */
function* lines(text: string): Generator<string, void, undefined> {
  for (let at = 0; at < text.length;) {
    const lf = text.indexOf('\n', at);
    const next = lf < 0 ? text.length : lf;
    const cr = lf > at && text.charCodeAt(lf - 1) === 0x0d;
    yield text.slice(at, cr ? lf - 1 : next);
    at = next + 1;
  }
}

function pretty(open: string, items: readonly string[], close: string, indent: number): string {
  if (items.length === 0) return `${open}${close}`;
  const inner = ' '.repeat(indent + 2);
  return `${open}\n${items.map((i) => inner + i).join(',\n')}\n${' '.repeat(indent)}${close}`;
}
