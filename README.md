# Nutflix

> **Canonical copy:** [`nostr://npub1s0vtechh66tx7vrwdud8zfyheu9zca7swwfrzd4qu2a4f93mxs6qvn9adx/git.sovit.xyz/nutflix-pear`](https://gitworkshop.dev/npub1s0vtechh66tx7vrwdud8zfyheu9zca7swwfrzd4qu2a4f93mxs6qvn9adx/git.sovit.xyz/nutflix-pear), on Nostr (NIP-34). Issues are taken there and on GitHub; pull requests are on GitHub, where CI runs. Both carry the same `main`.

[![CI](https://github.com/SovereignTechnology/nutflix-pear/actions/workflows/ci.yml/badge.svg)](https://github.com/SovereignTechnology/nutflix-pear/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/SovereignTechnology/nutflix-pear)](https://github.com/SovereignTechnology/nutflix-pear/releases/latest)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

**Peer-to-peer video where the people who seed a video are paid by the people who watch it.**
Videos are announced on [Nostr](https://nostr.com), streamed from other people's computers over
[Hypercore](https://docs.pears.com), and paid for block by block in [Cashu](https://cashu.space)
ecash. The creator chooses the mint and sets the price, and the price is shown before you press
Play.

<!-- Screenshots go here (docs/images/), once the screenshots workflow has produced them. -->

This repository, `nutflix-pear`, is the JavaScript implementation: an Electron desktop app with a
[Bare](https://github.com/holepunchto/bare) worker, plus the seeder and gateway daemons. A Rust
implementation built on iroh lives in [nutflix](https://github.com/SovereignTechnology/nutflix)
(formerly nfx).

> **Status: experimental.** Desktop 0.1.4 for Linux x86_64 was released on 2026-11-26. It is a
> demo, not a product you should trust with money you cannot afford to lose. Read
> [Known limitations](#known-limitations) before you install it.

## Contents

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Known limitations](#known-limitations)
- [Install](#install)
- [Run from source](#run-from-source)
- [Run a seeder or gateway](#run-a-seeder-or-gateway)
- [Repository layout](#repository-layout)
- [Documentation](#documentation)
- [Contributing](#contributing) · [Security](#security) · [Licence](#licence)

## What it does

- **Watch.** Home (your subscriptions, and Trending), search, Shorts, channel pages, and a watch page
  with a quality menu that shows each rendition's price, a mini-player, likes, comments and reports.
  Opening a video does not start it: you see the price first.
- **Pay per block.** Seeders send the video in blocks (64 KiB by default) and are paid as they go.
  Pausing stops the payments. Auto top-up is off until you turn it on.
- **Publish.** Studio transcodes an upload to one size, 720p by default, or to the sizes you pick
  from 2160p down to 360p (never upscaled; issue #97), signs a Nostr video event with your key, and
  lets you set the price per block, the mints you accept and how each payment is split between the
  seeder and you (50/50 by default).
- **Seed.** Turn seeding on to serve paid videos from your own disk and earn the seeder's share. It
  is off by default, with a 10 GiB cap. Free videos are seeded by their own switch (below).
- **Keep what you watch.** A free video you watch for a minute is kept and seeded to other viewers,
  and goes into your history (ADR 0027).
- **Wallet.** A NIP-60 Cashu wallet with a balance per mint. Fund it by paying a Lightning invoice;
  withdraw by pasting one. A 12-word recovery phrase (NUT-13) is shown once so you can restore it.
- **Library.** History, watch later, playlists and likes, stored as Nostr lists encrypted to
  yourself (a playlist can be made public). The history of free videos is kept on this device while
  you are signed out.
- **Sign in** with a local key (kept encrypted on disk) or a NIP-46 remote signer such as a bunker.

Defaults are chosen for privacy and safety: no default mint, paid seeding off, remote images off, and
two public relays (`relay.primal.net`, `relay.ditto.pub`) that see your IP address and
what you ask them for. NFX (free video) is on, on its test network's public relays, which SovTech
runs: `wss://relay.nutflix.xyz` and `https://iroh.nutflix.xyz/`, and they see your IP address too.
With NFX on, the app also trades video with web browsers over WebRTC (since 0.1.3): the
peers it connects to see your IP address, as do the STUN servers (the network's own
`relay.nutflix.xyz:3478`, then `stun.cloudflare.com` and `stun.l.google.com`), and the signaling relays (the network's own `wss://relay.nutflix.xyz`,
then `relay.primal.net` and `relay.ditto.pub`) learn which videos you seed or watch.
Free videos you publish or watch for a minute are seeded by default (since contracts v21), and the
viewers who fetch from you see your IP address. While you are signed in, the app announces each one
you published about once a minute on the scoped relays. The ones you watched are not announced yet:
viewers find them only over WebRTC, each in its room under a random key of its own, new each run,
so their keys tie them neither to each other nor to what you published.
You can change the relays and mints in Settings, switch NFX or seeding free videos off or change
NFX's relays in Settings › NFX network, and stop keeping a history in Settings › Playback.

## How it works

1. **Discovery.** A video is a signed Nostr event (NIP-71, kinds 21 and 22). It names the Hypercore
   that holds the video, lists the renditions, and states the price per block and the mints the
   creator accepts.
2. **Transport.** Your app joins the swarm for that Hypercore with Hyperswarm and reads Hyperblobs
   from the peers that have it. Hypercore checks every block against its Merkle tree before the
   block counts.
3. **Payment.** `pay/1` runs on the same encrypted connection. A seeder lets a small window of
   blocks go out unpaid (4 by default, wider when the creator's minimum payment needs it). The
   viewer then pays for the blocks it has received. A viewer that does not pay is cut off and its
   key is banned.
4. **Money.** Each payment carries two sets of Cashu proofs, one for the seeder and one for the
   creator, each locked to its recipient (NUT-11) and carrying a DLEQ proof (NUT-12). The seeder
   checks them offline before it acknowledges.
5. **The mint.** The creator picks the mints. A viewer pays only at a mint that is in the video's
   list, in the seeder's list and in the viewer's own wallet. Neither side is ever more than the
   unpaid window of blocks ahead of the other, which bounds what a cheat can gain.

That is the protocol the app speaks for paid videos. For free videos it also speaks
[NFX](https://github.com/SovereignTechnology/nutflix), the protocol suite nutflix speaks, so the
two share one network ([ADR 0020](docs/decisions/0020-speak-nfx.md)): over iroh through the
bundled helper with nutflixd (`nfxd` before its 0.2.0, and at the commits this repository's CI
pins) and other apps ([ADR 0021](docs/decisions/0021-speak-iroh-through-a-helper.md)), over
HyperDHT between Nutflix apps, and over WebRTC with web browsers, signaled over Nostr
([ADR 0023](docs/decisions/0023-webrtc-in-the-helper.md)). The protocol above stays as it is.

The threat model, the money-path invariants and the review of the implementation are in
[SECURITY.md](SECURITY.md) and [docs/security-review.md](docs/security-review.md).

## Known limitations

These are the things you would otherwise find out by trying them. Release 0.1.4:

- **Free videos (NFX) use SovTech's test-network relays unless you change them.** NFX is on by
  default, on `nfx:testnet:1`'s public scoped relay `wss://relay.nutflix.xyz` (where videos are
  listed and seeders announce themselves) and its iroh relay `https://iroh.nutflix.xyz/` (which
  connects peers behind home routers; its operator, limits and what it can see are in
  [nutflix's testnet page](https://github.com/SovereignTechnology/nutflix/blob/main/docs/nfx/testnet.md)).
  Both see your IP address. Switch NFX off, or replace or remove either relay, in Settings › NFX
  network; a list you saved is never overwritten, and a setting this version cannot read turns NFX
  off rather than on. A play waits for a seeder's next beacon, up to a minute, when the Watch page
  has not already seen one. Only free videos are on NFX. Home's **Network** tab lists every free
  video on the network. Search finds one only through a relay that answers NIP-50 text search; an
  nfxd 0.1.0 relay matches a video's description only, so a video published there without one
  shows in Network but not in Search (nfxd 0.1.1 matches titles too).
- **It has not been run end to end against real relays, real peers and a real mint.** The
  real-mint tests use two mint implementations (Nutshell 0.21.0 and cdk-mintd 0.18.1) on a local
  machine with a fake Lightning backend. No real payment is on record. Cashu ecash is bearer money
  and a mint can lose or withhold it, so keep balances small.
- **Not independently audited.** The security review was done in-house with AI assistance. The
  repository has an adversary test suite and a [fuzz workflow](.github/workflows/fuzz.yml), but no
  outside party has reviewed it.
- **Some screens are unfinished.** The "Your tags" tab on Home is always empty, the Nutzap button
  opens its sheet but every send is refused, and nobody's NIP-05 name is ever looked up, so there
  are no "verified" badges. A creator who is not the seeder is paid with a Nostr nutzap, and the
  app has no code to find and redeem incoming ones.
- **Linux x86_64 only.** There is no Windows, macOS or arm64 build, no automatic update, and no
  operating-system code signing. You verify downloads yourself ([below](#verify-a-download)).
- **The web client plays free NFX videos only.** `packages/app-web` is the client at
  https://web.nutflix.xyz/ ([ADR 0022](docs/decisions/0022-a-web-client-for-nfx.md)); paid videos,
  the wallet and Studio are in the desktop app alone. The site is built and tested here, and its
  deployment lives outside this repository. The web portal of the early plans, with Hypercore in
  the page, is not part of this repository.

## Install

Download the files for the latest release from the
[Releases page](https://github.com/SovereignTechnology/nutflix-pear/releases/latest).

| File                             | Use it on                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| `nutflix_<version>_amd64.deb`    | Debian and Ubuntu, including Ubuntu 24.04 and later (recommended)                            |
| `Nutflix-<version>-x64.AppImage` | Other distributions. **Not Ubuntu 24.04 or later**: it cannot start there, so use the `.deb` |

```sh
sudo apt install ./nutflix_0.1.4_amd64.deb      # the ./ matters
nutflix                                          # or start Nutflix from your menu
```

`sudo apt remove nutflix` uninstalls it and keeps your data. Studio needs `ffmpeg` and `ffprobe` on
your `PATH` to transcode uploads (`sudo apt install ffmpeg`); the package only recommends them.

### Verify a download

The files are not signed by an operating-system vendor, and there is no signed apt/rpm channel yet —
if some repository offers "nutflix" packages other than these release files, it is not this project.
The `.deb` also installs a setuid-root Chromium sandbox helper (`/usr/lib/nutflix/chrome-sandbox`).
Chromium uses it only where unprivileged user namespaces are restricted (Ubuntu 24.04 and later);
elsewhere it sandboxes with user namespaces. Either way Nutflix never runs without a sandbox. A
security scanner may flag the setuid file; that is why it is there. Integrity rests on two things
published with every release:

- `SHA256SUMS`. Check a download with `sha256sum -c SHA256SUMS --ignore-missing`. This shows the
  file is intact; it does not show who made it, because it comes from the same page.
- A signed Nostr release notice (kind 30071, `d` tag `nutflix-desktop`), attached to the release as
  `release-event.json` and signed by the SovTech key
  `npub1s0vtechh66tx7vrwdud8zfyheu9zca7swwfrzd4qu2a4f93mxs6qvn9adx`.

To check the signature, use a checkout of this repository (Node 22.22.2 or newer; see
[Run from source](#run-from-source)):

```sh
git clone https://github.com/SovereignTechnology/nutflix-pear.git && cd nutflix-pear
npm ci --ignore-scripts
node scripts/release-verify.mjs release-event.json nutflix_0.1.4_amd64.deb   # one or more files
node scripts/release-verify.mjs release-event.json --all ~/Downloads          # needs both files
```

It checks the signature, that the key is SovTech's, and each file's size and sha256. Keep the
original file names. An older genuine release also verifies, so compare the version and date it
prints with the current notice on the relays.

## Run from source

You need Node 22.22.2 or newer (`package.json` declares it and `.npmrc` makes npm refuse older
ones: the test environment, jsdom 30, needs 22.22.2, and the build scripts run TypeScript files
directly, which needs 22.18) and a Linux machine.

```sh
git clone https://github.com/SovereignTechnology/nutflix-pear.git
cd nutflix-pear
npm ci --ignore-scripts                          # .npmrc turns lifecycle scripts off
node node_modules/electron/install.js            # so fetch Electron's binary explicitly
npm run build
npm start -w packages/app-desktop
```

`npm start` runs an **offline demo**: a mock wallet with fake sats, fixture videos, in-memory
relays and a local test DHT. Nothing leaves your machine. A packaged build refuses these flags and
always uses the real network.

Chromium's sandbox has to be able to start, and Nutflix refuses to run without it. On Ubuntu 24.04
and later, which restricts unprivileged user namespaces, give your checkout's sandbox helper the
setuid bit:

```sh
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

## Run a seeder or gateway

The repository also holds a headless **seeder** daemon and a **gateway** (a seeder plus a WebSocket
bridge and a Blossom HTTP server), each with a hardened systemd unit. They are not part of the
desktop release. [`deploy/systemd/README.md`](deploy/systemd/README.md) covers the config, the key
file, the exit codes and what each hardening directive does. The gateway is a network service, so
the AGPL's section 13 applies: users who interact with a modified version are entitled to its source.

## Repository layout

| Package                | Name                 | What it is                                                                         |
| ---------------------- | -------------------- | ---------------------------------------------------------------------------------- |
| `packages/core`        | `@sovit/core`        | Protocol library: contracts, Nostr, manifests, media, payments, wallet, `pay/1`    |
| `packages/seeder`      | `@sovit/seeder`      | Seeder daemon (Corestore and Hyperblobs, the `pay/1` server side)                  |
| `packages/gateway`     | `@sovit/gateway`     | Seeder plus a WebSocket bridge and Blossom HTTP                                    |
| `packages/ui`          | `@sovit/ui`          | React design system and screens; talks only to the `NetworkAdapter` contract       |
| `packages/app-desktop` | `@sovit/app-desktop` | The Electron app: main process, host process, Bare worker, packaging               |
| `packages/app-web`     | `@sovit/app-web`     | Web client for NFX videos (ADR 0022), deployed at web.nutflix.xyz                  |

The packages are internal to this workspace and are not published to npm. "Nutflix" is the brand
name. The package scope is `@sovit/*` and the wire protocol is `pay/1`, but a few persisted
formats embed the brand (the release notice's `d` tag, the key-file and wallet-journal formats, the
`NUTFLIX_*` environment variables), so the name is not purely cosmetic.

`packages/core/src/contracts/` is the frozen interface surface, versioned by `CONTRACTS_VERSION`.
The payment, signer, `pay/1` and auth code is the **audit surface**: nothing there logs, and it
imports only the audited libraries (`scripts/check-locked-dirs.sh`, [SECURITY.md](SECURITY.md)).

## Documentation

[`docs/README.md`](docs/README.md) indexes everything. The ones most readers want:

- [`SECURITY.md`](SECURITY.md): reporting a vulnerability, the threat model and the invariants.
- [`docs/decisions/`](docs/decisions/): architecture decision records, with the reasons for each
  choice. [ADR 0017](docs/decisions/0017-packaging.md) covers packaging and release.
- [`docs/security-review.md`](docs/security-review.md): every security finding, its state and its
  residual risk.
- [`deploy/systemd/README.md`](deploy/systemd/README.md): running the daemons.

## Contributing

Open an issue, or a pull request on GitHub; see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). CI runs on GitHub Actions
([`ci.yml`](.github/workflows/ci.yml)) for every pull request. The canonical copy of the repository
is on Nostr (NIP-34), and the maintainer syncs `main` to it; to clone from there, install
[ngit](https://ngit.dev) and run:

```sh
git clone nostr://npub1s0vtechh66tx7vrwdud8zfyheu9zca7swwfrzd4qu2a4f93mxs6qvn9adx/git.sovit.xyz/nutflix-pear
```

Much of this code was written with AI assistance.

## Security

Please do not open a public issue for a vulnerability. [SECURITY.md](SECURITY.md) says how to
report one.

## Licence

Copyright (C) 2026 Sovereign Technology. [AGPL-3.0-or-later](LICENSE). The documents under
`docs/vendor/` are copies of other projects' specifications and documentation and keep their own
licences.
