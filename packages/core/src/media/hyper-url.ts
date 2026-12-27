/**
 * Default imeta `url` for a Hyperblobs reference: the manifest lane's encoder, which is the one
 * `buildVideoEvent` checks a rendition's `hyperUrl` against. Never format it here: a second
 * version that left out `+<byteOffset>` could publish only the first blob of a shared core.
 */
export { encodeHyperUrl as defaultHyperUrl } from '../manifest/hyper-url.js';
