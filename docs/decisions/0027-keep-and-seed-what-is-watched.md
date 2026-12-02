# 27. Keep and seed what is watched, with a history

Date: 2026-11-27

## Status

Accepted. Decided by the maintainer on 2026-11-26: "it should seed videos i watch too along with the
ability to keep history this is how all nutflix apps should work", then "what watched history
downloaded history will seed to viewers". He settled the details the same day:

- it is on by default, with a notice and an off switch;
- a free video is kept once about a minute of it has been watched, and the rest of the watched
  quality is fetched in the background;
- a paid video keeps only what was watched;
- there is a Download button, and browsers get all of this too.

It is contracts **v21**. It amends [ADR 0020](0020-speak-nfx.md): free videos are no longer served
only while the paid seeder is on, and a fresh install serves what it keeps, findable over WebRTC
(beacons for kept videos come later: see Consequences). The rule shared by every Nutflix app is
nfx's NFX-18 ("Keeping and seeding what is watched", Draft) and its decision 0110, which amends
nfx's L4 ("seeding is opt-in").

This record covers the desktop app's free videos: the history, keeping, serving and the settings.
Download, paid videos and the web client come in later changes under the same contract version.
They add their own optional members, and each will amend this record.

## Context

Until now a Nutflix app seeded only what its user uploaded. When the desktop app played a free
video, it fetched the files into a temporary folder and deleted them when the play closed. A browser
held them in memory and lost them when the tab closed. So whether a video could be found depended on
its uploader and on SovTech's seeders, not on the people watching it.

History existed only for paid videos. It is a NIP-51 set (kind 30005, `d=history`) keyed by NIP-71
event id. An NFX video is named by its address, so it had no history at all, and a signed-out user
had none either.

The pieces below this layer already exist:

- the store keeps a video by rendition, with the reasons it is kept (P1);
- the worker serves the store without a mint (P3a);
- a beacon can name a partial seeder's renditions (P2), and the worker serves by rendition (P3b);
  the host's beacons still list whole videos only;
- the worker finishes a played rendition and resumes it after a restart (P3c, `NfxKeeping`).

What was missing is the layer that decides when to keep a video and shows the user what happens.

## Decision

1. **A minute played marks a free video watched.** The watch page counts the seconds that play
   (a seek or a stall counts nothing) and calls `NfxPlaySession.markWatched()` at 60 s. The host
   acts on it only while the user keeps a history (`Settings.history`, absent = on) and NFX is on.
   In order, it:
   - records the author in `seeded.json`;
   - adds the video to the NFX history;
   - asks the worker to keep the session's rendition (`nfx.play.keep`). The worker checks the
     minute again, because the renderer's word is not enough.

   A video left within a minute keeps nothing.

2. **The NFX history is its own private event.** It is kind 30078 (NIP-78), `d=nutflix/nfx-history`,
   with items `["nfx", <address>, <positionSec>, <at>]`. All items are encrypted to the user's own
   key with NIP-44, as a NIP-51 set's private items are; relays see only the `d` tag. It holds at most
   500 entries, one per address, newest first. Signed out, the same entries live in
   `<userData>/nfx/history.json` on this device and are not published when the user signs in.

   It is deliberately not `d=history`, and not a kind 30005 set:
   - an older build's `recordProgress` rewrites `d=history` without the items it cannot read, which
     would drop every NFX entry;
   - an older build lists every 30005 set it does not know as a playlist.

   A history that cannot be decrypted at the moment (`unreadable`) is never written over. A relay
   that returns no event after this run has read the list once does not empty it: the list as last
   read is the base of the next change.

3. **Free videos are seeded while NFX is on and `NfxSettings.seed` is not off** (absent = on). The
   paid seeder's switch (`seeding.enabled`) has no say over free videos since v21. The same gate
   decides serving in the worker (NFX-12, iroh, WebRTC) and beacons in the host. Switching it off
   stops all of them at once. The files stay and still play. The host's beacons list whole videos
   only for now (what the user published), because they say `chunks: "all"`; a video kept by
   watching is found only in its WebRTC room.

4. **What a kept video is doing is shown.** `NetworkAdapter.kept` lists it as `fetching`,
   `waiting`, `seeding`, `kept` (seeding is off) or `failed` with a short reason. It also offers
   `remove`, `retry` and `onChange`. A video is named by its address, rebuilt from the author in
   `seeded.json`; one whose author was never recorded is not listed. A keep that stalled is resumed
   from the seeders its live beacons name:
   - 15 s after the worker is ready;
   - on Retry;
   - only while the video's current manifest still has the same root.

5. **The user sees it and controls it.**
   - Library › History lists the free videos watched, signed in or out, each with a state chip
     (Seeding, Downloading n%, Kept, Waiting for seeders, Not kept, Failed · Retry). "Remove from
     history" (`library.forget`) also stops keeping the video as watched; a video downloaded or
     published stays.
   - Settings › Playback has "Keep a watch history". Settings › NFX network has "Seed free videos",
     with a line saying what others can see.
   - The watch page shows a one-time notice, dismissed into `Settings.notices.keep`, and a line
     saying what the app now does with the video.
   - A position recorded on pause, at the end and on close resumes the video from Library.

6. **Contracts v21 is additive.** Every new member is optional:
   - `NfxPlaySession.markWatched`;
   - `library.nfxHistory`, `recordNfxProgress` and `forget`;
   - `NetworkAdapter.kept`;
   - `NfxSettings.seed`, `Settings.history` and `Settings.notices`.

   An adapter without them keeps nothing, and the screens hide what they would drive. History off
   also stops the paid `recordProgress`; it deletes nothing.

## Consequences

- **What others can see of what a user keeps.** The viewers who fetch from the app see its IP
  address. A signed-in desktop app announces each video it published about once a minute, under its
  seeder key, to the scoped relays. The videos its user watched are not announced yet: they are
  found only in their WebRTC rooms, signed in or out (at most 32 rooms at a time). Each kept
  video's room is joined under a random session key of its own, new each run; the published
  videos' rooms share one, which their beacons already tie to the seeder key (#184). So anyone
  reading the signaling relays cannot list what the app keeps under one key, nor tie it to the
  seeder key by key. The relays themselves still can (one connection and one subscription carry
  every room), and so can a peer that connects in several rooms (one address) or timing to the
  second (fresh keys appear together when the app starts). The notice and the Seed switch say
  what others see, and the switch stops it at once. The
  iroh helper hands out no LAN, loopback or CGNAT address (#160). Free videos hide local
  addresses on HyperDHT too, on dials and in the listener's replies (`localAddressesByBind`, #173).
  The paid network's own HyperDHT connections keep hyperdht's defaults, which name them, so the
  notice makes no promise about local addresses.
- **People seed whatever they watch for a minute,** on a network where anyone can publish.
- **Existing installs turn on at upgrade.** A stored settings file has no `nfx.seed` and no
  `history`, so both read as on; the notice shows once. ADR 0020's 2026-11-08 amendment and WebRTC
  (contracts v17) turned on at upgrade the same way.
- **Going back to an older build:** a settings file with `nfx.seed` in it fails that build's check of
  `nfx`, which then falls back to NFX off. That is the safe direction, the same as earlier `nfx`
  additions. `history` and `notices` are top-level keys an older build ignores.
- **The signed-out history stays on the device.** It is not merged into the account's when the user
  signs in. Merging means publishing what was watched signed out under the user's key, and that
  needs its own decision.
- **The history is read in full for each change** (one relay read, then one publish). That is the
  same cost as the paid history's, and it happens once per video watched and once per pause.
