# png-squeeze-20261128

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ketong112/png-squeeze-20261128/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ketong112/png-squeeze-20261128/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG squeezer for make.fun's [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty. It reads 1280x720 RGBA screenshots from `/input/<id>/image.png` and writes the smallest lossless PNG it can to `/output/<id>/image.png`.

How it works: each image is tried as a palette, grey, grey+alpha, RGB and RGBA form, with per-row filter choices (fixed Sub/Up/Paeth, minimum-sum, repeated-pair count, and a brute-force filter picked by a small zlib probe). The best form/filter by zlib level 6 is then re-encoded with a from-scratch optimal-parse DEFLATE encoder — hash-chain longest matches plus a near-distance second candidate, a shortest-path dynamic program iterated over a package-merge Huffman cost model, in 256 KiB blocks sharing one bit writer — with a round-trip inflate check as a safety net.

## Run locally

```sh
MAKEFUN_INPUT_DIR=path/to/input MAKEFUN_OUTPUT_DIR=path/to/output node main.ts
```

Node 22+, standard library only, no dependencies.
