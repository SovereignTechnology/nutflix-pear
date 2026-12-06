# 20. Speak NFX beside the legacy protocol

Date: 2026-10-21

## Status

Accepted (Cameron, 2026-10-19). Amends ADR 0019's scope. The matching record on the nfx side is
its [ADR 0101](https://github.com/SovereignTechnology/nfx/blob/main/docs/decisions/0101-nutflix-pear-interop.md).
Amended 2026-10-29 by [ADR 0021](0021-speak-iroh-through-a-helper.md): the app also speaks iroh
(NFX-06), through a thin helper process, because nfx will not speak HyperDHT. Amended 2026-10-30
(Phase 1 slice 4a): the identity change is contracts version 9; a manifest links back to its legacy
event with an `e` tag; the beacon publisher and its seeder key live in the host. Amended 2026-10-31
(Phase 1 slice 4b): how NFX videos are listed, below. Amended 2026-11-09 by
[ADR 0022](0022-a-web-client-for-nfx.md): the web-portal ruling this record kept from ADR 0019 no
longer covers an NFX-only web client, which `packages/app-web` now holds. Amended 2026-11-26 by
[ADR 0026](0026-no-single-relay.md): catalog reads ask the scoped and the read relays at once, and
beacons are read from both (the 2026-11-19 amendment below is replaced).

## Context

This app and [nfx](https://github.com/SovereignTechnology/nfx) are two peer-to-peer,
pay-per-chunk video implementations that share nothing on the wire. This app announces with NIP-71
(kinds 21 and 22) on public relays, moves faststart MP4 in a shared Hyperblobs core, and pays with
a binary `pay/1` per 64 KiB block with two P2PK-locked proof sets. nfx speaks the NFX suite: kind
38504 manifests and kind 20464 beacons on scoped relays, CMAF files named by sha256, iroh, and
NFX-07 `nfx/pay/1` per file with one unlocked token. Each side rejects the other's events, so a
viewer on one never sees a video on the other.

ADR 0019 kept this repository to the Hypercore stack and left the multi-network design to nfx.

## Decision

**The app becomes a second, independent NFX implementation, beside its legacy protocol.**

- **NFX runs beside the legacy protocol; it does not replace it.** NIP-71, Hyperblobs and the
  binary `pay/1` stay as they are, so existing videos, seeders and payments keep working.
- **It is written from the NFX specs and their test vectors**, not from nfx's Rust code: NFX-01 to
  NFX-05 (namespaces, manifests, beacons, scoped relays, segments and hash lists), NFX-07
  (payments) and NFX-12 (the HyperDHT transport). The vectors are vendored and pinned by sha256.
- **The transport is NFX-12, files over Protomux on HyperDHT.** The app dials a seeder by its Noise
  public key and requests whole files by sha256 over `nfx/files/1`; NFX-07 rides the same
  connection as `nfx/pay/1`. There is no Hypercore or Hyperdrive in that path. The app does not
  speak iroh: it reaches nfx seeders that advertise `hyperdht`, and an nfx seeder that speaks both
  carries its videos onward to iroh. *(Amended 2026-10-29, ADR 0021: nfx speaks no HyperDHT after
  its spike S5′, so the app also speaks iroh, NFX-06, through a helper; NFX-12 stays the profile
  between this app's own peers.)*
- **NFX files have a store of their own**, keyed by sha256 and counted in the disk cap. They never
  go into the shared `blobs` core, which is priced and joined to the legacy swarm.
- **Phase 1 is free videos only.** Only videos their creator marks free are published to NFX, so
  the free path never undercuts a paid legacy video. Paid NFX follows once NFX-07 is frozen and
  nfx's M2.1 lands, in this repository's locked money directories with a security stage of its
  own; a creator share on NFX follows nfx's ADR 0102 after that.
- ADR 0019 still holds otherwise: Pear/desktop only, no web portal. *(Amended 2026-11-09,
  [ADR 0022](0022-a-web-client-for-nfx.md): except an NFX-only web client in `packages/app-web`,
  which runs nfx's web player as a library. The desktop app stays the independent implementation.)*

## Consequences

- `VideoManifest` gains an address identity (`a` of kind 38504) beside the event id of kinds 21
  and 22: a contracts change, version 7 to 8. *(Amended 2026-10-30: version 8 went to
  `UploadInput.nfx`, so the identity is version 9.)*
- The studio encodes once in H.264 and packages CMAF, playlists and a hash list for NFX; the VP9 to
  WebM ladder stays legacy-only.
- The worker gains a HyperDHT server (only while seeding) with keys per NFX network, separate from
  the legacy swarm's, a `files/1` server and client, and a beacon publisher signed by a local
  seeder key, not the user's (possibly NIP-46) key. *(Amended 2026-10-30: the beacon publisher
  and its seeder key live in the host, because the worker has no relay access (Bare has no
  WebSocket; nostr runs in Node). The worker supplies the endpoints it serves. Beacons are
  published only once a transport serves the files, with slice 5's wiring.)*
- The catalog merges an NFX source with the NIP-71 one, de-duplicating a video published both ways
  only when the two events have the same author. *(Amended 2026-10-30: the kind-38504 manifest
  carries `["e", <legacy event id>]`, which nfx ignores (NFX-02 §3, unknown tags). NFX-02's
  Annex A links the other way, with an `a` tag on a NIP-71 mirror, but this app publishes the
  legacy event first and derives the NFX address from its id.)*
- The creator signs a free upload's manifest with the same user signer as its legacy event, and it
  goes to the user's write relays (NFX-04 §4: manifests are mirrored to public relays) and the
  network's scoped relays.
- A video published both ways is stored twice, in two containers.
- The README's "How it works" describes the legacy protocol; NFX is added to it as it ships.

## Amendment 2026-10-31: listing NFX videos (slice 4b)

Cameron delegated these choices to "the best options for the core values of the project, a p2p
video streaming platform": interop on open standards, honesty about what plays, and users'
data surviving.

1. **A union, not optional fields.** `VideoManifest` stays the NIP-71 type. `NfxVideo` and
   `CatalogVideo = VideoManifest | NfxVideo` are used only where NFX videos can appear: `feed`
   and `search`. The compiler then finds every consumer, so an NFX video cannot reach pricing,
   payment or the player by accident.
2. **The identity is the NIP-01 address** `38504:<author>:<d>`. It is stable across revisions
   and is the coordinate other Nostr clients use. It has a method of its own, `nfxVideo(addr)`.
   Comments, reactions, zaps, reports and library sets stay keyed by event id until NFX play.
   They need `a`/`A` tags, and builds before that change drop `a` items from NIP-51 sets on read
   and erase them on the next save, so that change needs its own upgrade path.
3. **Phase 1 lists free NFX videos only:** `license open`, with `price_hint` absent or `0`.
   This app cannot pay on NFX yet, so a priced video would be listed and unplayable.
4. **Twins:** when a manifest's `e` names a NIP-71 event by the same author, the NIP-71 entry
   is shown and the NFX one dropped, because the NIP-71 one plays today. A link to another
   author's event is ignored.
5. **Dormant until a network is chosen.** The NFX catalog source runs only when the host is
   given a namespace. Today's NFX videos are on `nfx:testnet:1` and none can play before slice
   5, so production lists none.
6. **Merged feeds:** subscriptions, tags, author and search. Trending ranks by nutzaps, which
   NFX has none of; shorts has no NFX kind; related, notifications and Studio stay NIP-71.
7. **No new image fetches.** An NFX thumbnail is a file in the NFX store, reachable once a
   transport is (slice 5); until then the card shows its placeholder, and nothing is fetched
   by URL.

Readers follow NFX-02 §4 (the current revision; one more than 15 minutes ahead is ignored),
NFX-02 §6 (a valid deletion by the author withdraws the manifest), and NFX-04 §4 (public relays
first, scoped relays as the fallback).

## Amendment 2026-10-31: the NFX setting (slice 5a)

Taking part in an NFX network is a user setting, contracts version 10. It is off by default, and
off means no NFX query, listing, seeding or beacon.
- **One network in Phase 1:** `nfx:testnet:1`, the only member of `NFX_NETWORKS`.
- **Scoped relays:**
  - `wss://`, or `ws://` to a loopback address only, so a local node's embedded relay (which nfxd
    serves without TLS) can be used. Beacons never leave this computer in cleartext.
  - At most 8, and unique.
  - Not checked for private addresses: a scoped relay on the LAN or a tailnet is a legitimate
    setup, the same rule as for ordinary relays.
- **NIP-66 discovery** (kind 30166) waits until someone publishes it; nfxd does not.


## Amendment 2026-10-31: seeding and beacons (slices 5b and 5c)

- **Serving.** The worker serves its NFX store over NFX-12 in free mode only while seeding AND
  the NFX setting are both on.
  - It listens on the swarm's DHT with one key pair per network,
    `Corestore.createKeyPair('nfx:<namespace>:seeder')`. That key is never the legacy swarm's, so
    the two identities cannot be linked.
  - It never runs `nfx/pay/1`: a free seeder does not quote (NFX-07 §2).
- **The seeder key** that signs beacons is a separate Nostr key per network and per user.
  - It is held by core's `LocalSigner`, which is still the only code holding a Nostr private
    key, in a `LocalSigner` key file under `<userData>/nfx/`.
  - The key file's random passphrase is sealed NIP-44-to-self by the user's signer, the recovery
    file's pattern. It works on every platform; a NIP-46 user approves one decryption per launch.
  - It signs kind 20464 only, and is never the user's identity.
  - A signer that is merely unavailable never causes the key to be replaced.
- **Beacons** go to the scoped relays only, never to public ones (NFX-03 §7).
  - Each lives 120 s and is republished every 60 s, carrying `free: true` and `price_hint: 0`.
  - A video is beaconed only while its current manifest by the recorded author names the
    verified root, and is not deleted (NFX-02 §6). This is rechecked every 10 minutes.
  - The author of each seeded video is recorded when it becomes known, because the store keeps
    files by address only.

## Amendment 2026-10-31: free uploads and twins (slice 5d-4)

- **Free uploads.** Studio allows a price of 0 only while the NFX setting is on.
  - A free upload always goes to NFX too, so there is no separate choice. A priced upload never
    does: every boundary still refuses `nfx` on a priced video.
  - The NIP-71 event is still published, with a price of 0, so legacy clients see the video.
- **Twins.** An NFX manifest whose one `e` names a NIP-71 event by the same author is that
  event's copy, and only one of the two is listed.
  - **The NFX copy wins** when the network's videos can play here (its scoped relays are set,
    because beacons are read only there) and the NIP-71 video is free. The copy plays from the
    network's seeders without a wallet. Its comments stay the NIP-71 event's (`legacyId`).
  - **The NIP-71 video stays** otherwise. A priced one is never undercut by a free copy, and
    without scoped relays the copy cannot play.
  - **When the two are pages apart,** a free NIP-71 video is dropped only when its copy is sure
    to be listed by the same feed: author and subscription feeds, and a tag feed when the copy
    carries one of its tags. Search pairs within a page only, since a relay's search may not
    find the copy. Each page asks once, in one bounded `#e` query, for the copies of its free
    NIP-71 videos.
- **Paging.** A merged page holds nothing older than the oldest item of a side that has more,
  so dropping twins never loses a video. A page left empty by twins is stepped past (at most 3
  times).

## Amendment 2026-10-31: the network's iroh relays (slice 5e-2)

Contracts version 12 adds the network's own iroh relays to the NFX setting, as `irohRelays`.
Every NFX network runs its own `iroh-relay` (NFX-06 §1, NFX-11 §4), and a client dials only its
own network's relays ([ADR 0021](0021-speak-iroh-through-a-helper.md): "the network's relays
only").
- **A local setting.** The user lists them, as with the scoped relays. A beacon or a ticket never
  adds one: a relay a ticket names that is not on the list is dropped.
- **iroh's normal form only:** `https://host[:port]/`, lower-case, with the trailing slash and no
  path, so a ticket's relay is matched as a string.
  - `http://` only to a loopback address, for a local relay (CI, a local nfxd setup). A relay sees
    which nodes talk to whom, so a cleartext one elsewhere would show that to the path, which
    could also swap it for its own.
- **At most 4, unique, and optional.** Absent or empty means none: iroh then connects directly or
  not at all. A stored version 10 or 11 setting stays valid.
- **Not used yet.** The worker hands them to the iroh helper in slice 5e-3, and its beacons name
  them from then on.

## Amendment 2026-10-31: seeding over iroh (slice 5e-3)

The worker also serves its NFX store over NFX-06, through the iroh helper
([ADR 0021](0021-speak-iroh-through-a-helper.md)), beside NFX-12, under the same rule: only while
seeding AND the NFX setting are both on.
- **One helper per worker,** started when a stored video is to be served and stopped when serving
  goes off. Its path comes in `init` (`irohHelper`): dev and CI name it in `NUTFLIX_IROH_HELPER`,
  and slice 5e-5 supplies a packaged build's own copy. Without one the worker speaks HyperDHT
  only, and that is not an error.
  - **Its key** is `Corestore.createKeyPair('nfx:<namespace>:iroh')`: never the HyperDHT
    listener's or the legacy swarm's. Its Ed25519 seed is the helper's iroh secret, sent in
    `init` and nowhere else, so the node id survives restarts. A helper that reports another node
    id is stopped.
  - **The network's iroh relays only** (slice 5e-2), sent with `nfx.configure`; a change restarts
    the helper with the new list.
  - **Its store is a cache** under the worker's `tmp/`, emptied at every worker start and at every
    stop, so it serves only what this run imported into it.
- **What it serves.** Every file is imported by its path in the NFX store, which names a path
  only for a file of a stored video's verified hash list, so nothing outside one can be served.
  Nothing is hashed again: the store checked every file when it took it.
  - The collections are NFX-06 §2's: `meta` (the hash list, then the playlists, thumbs and
    subtitles in `files` order), then one per rendition (its init, then its segments in its
    playlist's order). Spike S-D's code for this moved into the worker.
  - A video whose playlists do not resolve, or with more than 16 renditions, is not served over
    iroh. It is still served over NFX-12.
  - Each collection is tagged under its hash list's root, and the tags go when the video does.
- **Beacons per video.** `nfx.endpoint` takes the video and answers both endpoints: the
  `hyperdht` one as before, and an `iroh` one while that video is served over iroh (the node, its
  relay when that is one of the network's or else `''`, its direct addresses, and a ticket per
  collection). It answers at once; a video still being imported has no iroh endpoint yet. The
  beacon names the iroh endpoint first, then the `hyperdht` one, and core writes the tickets in
  key order.
- **Tested in CI** against the real helper: `ci.yml` builds it for the test job, and its suite
  fails there, never skips, without one.
- **Not yet:** fetching over iroh (slice 5e-4) and packaging the helper (5e-5).

## Amendment 2026-11-06: fetching over iroh (slice 5e-4)

A play session also fetches over NFX-06, so this app can watch a seeder that speaks iroh only
(nfxd), the other half of the Phase 1 exit's cross pairs.
- **The host passes both kinds of endpoint.** From the same verified, free, newest-per-seeder
  beacons, `nfx.play.open` carries the `iroh` endpoints (at most 8, unique nodes) beside the
  `hyperdht` ones, and at least one of either. An iroh endpoint's relay is kept only when it is one
  of the network's (`Settings.nfx.irohRelays`), and only the addresses and tickets the wire can
  carry cross; one without a `meta` ticket is skipped, so a hostile beacon cannot make the worker
  refuse the session.
- **iroh first, then HyperDHT** (NFX-06 §6), per file: the first that serves it wins, and the
  reasons of every source that did not are kept for the error.
- **A watching node of its own.** The worker dials from a SECOND helper with an ephemeral id (no
  key pair: the helper makes a fresh key at every start), never the serving node, as NFX-12 §1
  keeps the HyperDHT watcher key apart from the seeder's. It starts on the first fetch that needs
  it, stops when no session that could use it is left, runs with the network's relays, and keeps
  its store (a cache of what it fetched) under the worker's `tmp/`. A worker without a helper
  refuses an iroh-only session with `no-seeders`.
- **NFX-06 §2's fetch, file by file.** A file is asked for by sha256 and fetched by its position
  in a collection:
  - the hash list is `meta`'s first member, fetched with `meta` capped at `segs + 1` members;
  - the list then places `meta`'s other members, and each playlist places its rendition's
    members (init, then segments), whichever transport brought it;
  - a file not placed yet is refused (`unmapped`), never guessed.
  - Each collection is fetched alone first, then held to exactly the count the list or playlist
    gives, and every file comes back only under its hash-list sha256, at most its listed size.
- **Tickets and sources.** A ticket must name its endpoint's node and a collection; only the
  network's relays survive from it. A source that cannot be reached, stalls, sends what the hash
  list contradicts or a collection of the wrong size, or has a bad ticket is dropped for the
  session. The helper's own `busy` is retried, and a connection from a restarted helper is dialled
  again; neither is held against the source.
- **Tested** on a stand-in helper (placing, refusals, drops, retries, close) and in CI against
  the real one: a worker with no payment providers plays the test video from a second worker
  that serves it over iroh only, byte for byte.
- **Not yet:** packaging the helper (5e-5) and the exit run against nfxd (5f).

## Amendment 2026-11-06: the packaged app ships the helper (slice 5e-5)

- **Where.** `resources/app.asar.unpacked/iroh/nutflix-iroh-helper` (`.exe` on Windows), unpacked
  beside the worker: a spawned binary cannot live in an archive. Main passes it to the host as
  `--iroh-helper`, which wins over `NUTFLIX_IROH_HELPER`. With it the variable is never read, so
  nothing in a user's environment can swap the binary a release ships. A packaged build without
  the file (a `--without-iroh-helper` build) still passes the path; the worker finds no executable
  there and speaks HyperDHT only.
- **Built for the release.** `release.yml` builds it from the tagged commit, with the crate's
  pinned toolchain and `--locked`, and never from a cache. Linux x64 only, like the release
  itself. The inactive GitLab release jobs pass `--without-iroh-helper` until they build one.
- **Checked twice.** Staging requires a regular file (never a symlink), executable, at most 64
  MiB, and an executable for the target, read from its header (an x64 ELF for linux-x64). That
  last check catches a helper built for the build machine, which would otherwise fail only on a
  user's computer. After packaging, the layout check requires it unpacked, a regular file, and
  executable.
- **A choice, never an omission.** `packaging/cli.ts` refuses to run without `--iroh-helper
  <file>` or `--without-iroh-helper`.

## Amendment 2026-11-06: the exit run (slice 5f)

Phase 1's exit (nfx ADR 0101 §6, ADR 0103 §3) is a CI workflow, `.github/workflows/nfx-exit.yml`,
and its suite `packages/app-desktop/src/host/__tests__/nfx-exit.integration.test.ts`.
- **What runs.** nfxd and nfx-package built from nfx at a pinned commit, nfxd's embedded scoped
  relay as the network's Nostr relay, the stock iroh-relay over plain HTTP on loopback as its
  iroh relay, the iroh helper, and this app's real worker and host NFX code: the catalogue, the
  beacon reader, the manifest builder, the beacon publisher with a real seeder key, and the
  host's Nostr pool. Nothing on the wire is mocked, and every file is checked under its sha256.
- **What it proves.** Both directions, over iroh only, free, on `nfx:testnet:1`:
  - nfxd seeds and this app plays every rendition (layout C byte for byte, a range, an ffmpeg
    decode);
  - this app packages the way Studio does and seeds; nfxd fetches it, passes its own checks and
    serves it as HLS that ffmpeg decodes;
  - nfx's relay accepts this app's manifest and beacons, which nfx-proto checks.
- **When.** On pull requests that touch the NFX worker, iroh or host code, the helper or the suite,
  and by hand. Not a required check yet.
- **Tier 3, the app itself** (job `exit-app`, `packages/app-desktop/e2e/nfx-exit-app.e2e.ts`):
  the shipping runtime, Electron with its sandbox on, the host, main's media proxy and the Bare
  worker spawning the helper, finds nfxd's video through its own search, plays it from the NFX
  page and switches quality, so the path a user takes is proved, not only the worker's.
- **The two-host run** (`nfx-exit-two-host.yml`, dispatch only; **passed 2026-11-06, run
  42300979880**: two runners with different public addresses, both directions, every file checked,
  and about 3.7 MB came direct against 55 KB over the relays, so the two implementations
  holepunched through cloud NAT):
  Cameron's release gate asks for the cross tests on separate machines. Two GitHub-hosted
  runners, each a VM of its own behind its own cloud NAT, run one role each of
  `src/host/__tests__/nfx-exit-two-host.integration.test.ts` (nfxd on one, this app's worker
  and helper on the other), both directions at once. Neither accepts a connection: they meet on
  the relays given as inputs (scoped Nostr relays, wss://; iroh relays, https://, by default
  n0's, publicly trusted, with address discovery, so the runners can holepunch), and derive
  every key and address from the run id. A's expected layout C hashes and the run's progress
  travel as ephemeral signals. Each runner records milestones and counts the bytes it received
  over a relay against those that came direct (`spikes/iroh/two-host/meter.sh`). The same suite
  takes a home ⇄ VPS relay set through the same inputs; a private relay CA reaches nfxd
  (`--iroh-relay-ca`), not yet this app's worker.
- **Not yet.** A mixed swarm with a seeder lost mid-stream. The NAT matrix runs the same
  transports, nfxd against the helper (spike-iroh).

## Amendment 2026-11-06: beacons are read live (found by the exit run)

NFX-04 keeps beacons ephemeral: a scoped relay forwards kind 20464 to live subscribers and never
stores it. Slice 5d-3 read beacons with a one-shot query, which against nfxd's embedded relay, or
any conforming one, finds nothing whoever is seeding. Our tests had hidden it: core's fake relay
stored every kind.
- **A play waits on a live subscription** (`host/nfx/beacon-watch.ts`) on the scoped relays and
  opens as soon as a beacon names a source, at most one republish interval (62 s: seeders republish
  at TTL/2, NFX-03 §3, and TTL is at most 120 s); `no-seeders` after that.
- **The Watch page opens it early.** The renderer's `nfxVideo` starts the video's subscription,
  and beacons seen are kept for their lifetime (at most 16 videos and 64 beacons each), so Play
  usually opens at once.
- **The fake relay follows NIP-01:** kinds 20000–29999 reach live subscriptions only.

## Amendment 2026-11-07: the Network feed (contracts v13)

Home listed NFX videos only through Subscriptions, Your tags and Search, so on a fresh install a network
full of free videos looked empty: Trending ranks by sats paid and never lists them, and the other two
need a signer and a follow. A viewer had no way to see what the network holds.
- **`FeedQuery.source: 'network'`** (contracts v13, additive): every free video on the chosen NFX
  network, newest first, whoever made it. No sign-in. A catalogue with no NFX network returns an
  empty page.
- **Both relay sets are read** and merged by address (the newest revision wins): the scoped relays
  are the network's own, the read relays carry its mirrors (NFX-04 §4), and a video listed on only
  one must still show. The other NFX feeds stay "read relays first". The page cursor is the same
  time cursor, taken from the merged page. It fails only when both relay sets do.
- **A Home tab, "Network", shown only while `Settings.nfx.enabled`.** Off, the tab is hidden and a
  route to it lands on Trending. The IPC guard accepts the new source.

## Amendment 2026-11-08: NFX on by default, on the test network's public relays

Decided by the maintainer, 2026-11-08, once `nfx:testnet:1` had public relays (both run by SovTech,
on alpha): the scoped relay `wss://relay.nutflix.xyz` (nfx-node, NIP-50 with titles) and the iroh
relay `https://iroh.nutflix.xyz/`. Until now NFX was off and empty, so a new user saw no free video
and had to find and type both relays.
- **`DEFAULT_NFX`** (`host/settings/settings.ts`): `enabled: true`, `nfx:testnet:1`, those two
  relays. It is a default, not a constant: Settings › NFX network switches it off and edits both
  lists, and a stored `nfx` always wins. No contract changes (`Settings.nfx` stays optional).
- **An install that never touched NFX** (no stored `nfx`) gets the default, so an upgrade turns NFX
  on there. One whose stored `nfx` this build cannot read gets the defaults switched **off**: an
  unreadable value never becomes "on".
- **The cost:** two more operators, SovTech's, see a running app's IP address: the scoped relay
  what it lists and plays, the iroh relay its node id and traffic volume (never content: end to
  end encrypted). Seeding stays off by default, so a fresh install announces nothing.

## Amendment 2026-11-19: catalog reads go to the network's own relay first

*(Replaced 2026-11-26 by [ADR 0026](0026-no-single-relay.md): both relay sets are read at once and
merged, and beacons are read from both. Kept for the record.)*

Decided by the maintainer, 2026-11-19: a deliberate deviation from NFX-04 §4's SHOULD ("Catalog
reads SHOULD go to public relays first, scoped relays as fallback"). NFX-04 is frozen and nfx keeps
§4 as written, so the deviation is recorded here. It replaces slice 4b's "public relays first,
scoped relays as the fallback" (above) for the app and the web client, which share `NfxCatalog` in
core.
- **The scoped relays first.** The Subscriptions, tags and author feeds, search and
  `nfxVideo(addr)` read the network's scoped relays (`wss://relay.nutflix.xyz` by default) before
  anything else: the network's own relay first, so third-party relays are only a fallback.
- **The read relays stay as the fallback,** so an outage, or an empty in-memory relay after a
  restart, never blanks or shrinks the catalog. `relay.nutflix.xyz` keeps manifests in memory:
  after a restart it answers but is empty, or partly refilled, until seeders re-send them (up to
  6 hours; seen 2026-11-16 and 2026-11-17). The read relays are asked when the scoped read throws
  or times out, when it finds nothing, and when it returns a short page (fewer items than the
  query's limit). A short page is merged with theirs: one video per address (kind:pubkey:d), the
  newest revision winning and the scoped copy winning a tie, newest first, at most the limit. If
  the read relays fail too, a short scoped page still stands. Without scoped relays the read
  relays are read alone, as before.
- **Search** reads the scoped relays first only when every one of them lists NIP-50 in its NIP-11
  document; `relay.nutflix.xyz` (nfx-node) does. A scoped relay that does not is only scanned
  (ADR 0022): a page downloads up to 100 manifests and matches them locally, few matches are
  normal however healthy the relay is, and the page's cursor marks how far it read. Putting it
  first would add a heavy scan in front of nearly every search, so search keeps §4's order there.
- **Twins (slice 5d-4).** The lookup of a NIP-71 video's NFX copy outside the page reads the scoped
  relays only, which every feed page reads first, so a copy found there is one a feed lists. A copy
  only the read relays hold is not found, and its NIP-71 video stays (a duplicate, never a gap).
- **Unchanged:** beacons (the scoped relays only, never public: NFX-03 §7), manifest publishing
  (the write relays and the scoped relays, keeping §4's mirroring), and the Network feed, which
  asks both relay sets at once (the 2026-11-07 note). Its merge already let the scoped copy win a
  tie; it now also keeps a cursor when two short pages together run past the limit, where it
  dropped the overflow before.
- **The cost.** SovTech's scoped relay now sees every catalog read: which authors a Subscriptions
  feed follows, the tags and search text, the videos opened. The read relays see them only when it
  falls short. A scoped relay that is partial but still fills a page is taken at its word for that
  page: videos only the read relays hold, newer than where its pages run short, show in the Network
  feed but not in that feed until it refills. A tie between two different revisions of the same
  second goes to the scoped copy, not to NFX-02 §4's lowest id, which still decides within one
  relay set.

## Amendment 2026-11-27: free videos are seeded by their own switch, and on by default

[ADR 0027](0027-keep-and-seed-what-is-watched.md) (contracts v21, the maintainer's decision of
2026-11-26) changes two things above:
- **Serving** (the 2026-10-31 seeding note): the worker serves its NFX store, and the host beacons
  the whole videos in it, while NFX is on and `NfxSettings.seed` is not off (absent = on). It no
  longer takes the paid seeder's switch (`seeding.enabled`), which now covers paid videos only.
- **"A fresh install announces nothing"** (the 2026-11-08 note) no longer holds. A signed-in app
  beacons its own uploads, and the free videos its user watched for a minute are offered in their
  WebRTC rooms (beacons for those come later), unless the user switches seeding free videos off. A
  notice says so once.
