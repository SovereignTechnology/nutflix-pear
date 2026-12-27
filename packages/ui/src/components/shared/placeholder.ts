import type { VideoManifest } from '@sovit/core';

/** Raster formats only: an SVG is a document, whose size on screen its author sets. */
const INLINE_RASTER_RE = /^data:image\/(?:avif|gif|jpe?g|png|webp)[;,]/i;

/**
 * The manifest's inline blur-up placeholder, only when it really is an inline raster image.
 * Anything else (a remote URL, which would bypass the T16 hash check, an SVG, another scheme) is
 * ignored: the publisher of the video writes this value.
 */
export function safePlaceholder(video: Pick<VideoManifest, 'renditions'>): string | undefined {
  const p = video.renditions.find((r) => r.placeholder !== undefined)?.placeholder;
  return p !== undefined && INLINE_RASTER_RE.test(p) ? p : undefined;
}
