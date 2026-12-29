# NFX test vectors

Byte-for-byte copies of fifteen files from the NFX suite's `spec/test-vectors/`
(SovereignTechnology/nutflix, formerly nfx, `main`). `hashlist.json` and `hashlist-invalid.json` are
from commit `f9f80675d3d80d2d21e042900552ea0b0d3588ec`, the merge of PR #187, which writes down
how a playlist may be written (NFX-05 §3.1). The other thirteen are from
`2119bea77083e730146fc0cae076c8b6ff976c03`, the merge of PR #129, which adds hyperdht `renditions`
to `beacon-hyperdht.json`; twelve of them are unchanged since `b5fe5e4`, the merge of PR #81. They
are the golden fixtures `packages/core/src/nfx/` is written against (NFX-11 §4: the wire is pinned
by its fixtures, not by a library version).

| File                                                     | What it pins                                     |
| -------------------------------------------------------- | ------------------------------------------------ |
| `canon.json`                                             | canonical JSON (NFX-11 §9)                       |
| `manifest.json`, `manifest-open.json`, `manifest-invalid.json` | kind-38504 manifests (NFX-02)              |
| `deletion.json`                                          | manifest deletions (NFX-02 §6)                   |
| `derived.json`                                           | namespaces, video ids and derived topics (NFX-01) |
| `beacon.json`, `beacon-invalid.json`                     | kind-20464 beacons (NFX-03)                      |
| `beacon-hyperdht.json`                                   | the `hyperdht` endpoint and its `bind` (NFX-12 §2) |
| `hashlist.json`, `hashlist-invalid.json`                 | hash lists and playlists (NFX-05)                |
| `files1.json`                                            | `nfx/files/1` and `nfx/pay/1` messages (NFX-12 §§4–5) |
| `beacon-stun.json`                                       | the `stun` endpoint (NFX-10 §1)                  |
| `mesh-signal.json`, `mesh-signal-invalid.json`           | signaling over Nostr, kind 25050 `nfx-mesh/1` (NFX-10 §6) |

`SHA256SUMS` pins every file. `packages/core/src/nfx/__tests__/vectors.test.ts` recomputes the
hashes and fails on a changed, missing or unpinned file, then runs every case.

The `secret_keys_DO_NOT_USE` members are the suite's published throwaway keys, there so the
signed fixtures can be reproduced. They sign nothing real.

## Refreshing

Copy the files again from an nfx checkout at the new commit (`git show <commit>:spec/test-vectors/<file>`),
regenerate `SHA256SUMS` with `sha256sum -- *.json | sort -k2` under the comment lines, name
the commit here and in `SHA256SUMS`, and review the diff: a changed vector is a changed wire.

## Licence

The NFX specification text in `spec/` is public domain (CC0), per the nfx repository's
`spec/README.md`. The vectors are copied from that directory.
