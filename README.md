# png-squeeze — smallest lossless PNG for 1280×720 screenshots

[![make.fun competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun rank](https://make.fun/badge/png-squeeze-01-run-20261127/Tenguu0/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![make.fun reward](https://make.fun/badge/png-squeeze-01-run-20261127/Tenguu0/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
— squeeze screenshots into the smallest PNG. One program, `main.ts` at the
repo root (Node 22, built-ins only), reads `/input/<id>/image.png` for
`i001`..`i008` and writes a lossless `/output/<id>/image.png` for each, in
one run of at most 60 seconds.

## What it does

1. **Decode** — a general PNG decoder (inflate + all five unfilter types).
2. **Colour-type reduction** — per image it tries every exact form:
   palette (colour type 3, ≤256 colours, transparent entries first, ordered
   by count or by luminance, with `tRNS`), grey (0), grey+alpha (4), RGB
   (2), RGBA (6), and `tRNS`-keyed grey/RGB when a single fully-transparent
   value can stand in for the alpha channel. A flat screenshot becomes a
   palette image at a third of the bytes; a grey one drops three channels.
3. **Filter search** — per row it tries the fixed filters (None, Sub, Up,
   Paeth), the minimum-signed-sum heuristic and the fewest-distinct-pairs
   heuristic, screened by zlib level 6; the winner is kept. (A brute-force
   per-row pass was measured at ~0.7% for ~25% of the 60 s wall budget and
   is deliberately skipped — the optimal-parse deflate recovers most of it.)
4. **Custom deflate** — the winner's filtered bytes are compressed by a
   hand-written DEFLATE stream: hash-chain lazy matching over the whole
   stream (one warm dictionary, so matches may cross Huffman-block
   boundaries), a shortest-path (optimal-parse) pass per 256 KiB chunk with
   fixed Huffman costs, and length-limited dynamic Huffman per block (with
   a fixed-Huffman fallback per block). Whenever Node's zlib level 9 writes
   fewer bytes, its stream is used instead — the choice is by byte size,
   never by the clock, so two runs are byte-identical.

## Practice-set score

Scored with the kit scorer on the practice set (8 instances, 1280×720):

| instance | theme | bytes | points (×1000) |
|----------|-------|------:|---------------:|
| i001 | flat  | 12,496 | 718,370 |
| i002 | rich  | 51,852 | 705,539 |
| i003 | alpha | 101,010 | 709,191 |
| i004 | grey  | 105,627 | 696,185 |
| i005 | flat  | 16,552 | 742,251 |
| i006 | rich  | 171,771 | 715,323 |
| i007 | alpha | 60,935 | 701,404 |
| i008 | grey  | 24,897 | 714,158 |
| **total** | | **545,140** | **score 712,803** |

House baseline (fixed-paeth 1.0.0) on the same set: **420,399** — this entry
beats it by **292,404**. The scale compressor's own bytes score 666,667 by
construction. Two extra sets drawn with the kit generator (different seeds)
score **713,570** and **718,106**, against baselines of 452,141 and 343,223
— the win is not practice-set luck. Runtime is ~18 s (practice),
~25 s (slowest generated set) on this machine, inside the 60 s wall; two
runs write byte-identical outputs.

## Run it locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Then score with the kit scorer:

```sh
MAKEFUN_OUTPUT_DIR=out MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
  MAKEFUN_SCORES_DIR=scores node <kit>/program/scorer/score.ts
```

## Licence

MIT — see [LICENSE](LICENSE).
