![Competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)
![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/Vins1206/png-squeeze-01-run-20261127/rank.svg)
![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/Vins1206/png-squeeze-01-run-20261127/reward.svg)

# png-squeeze — smallest lossless PNG for drawn screenshots

One Node 22 program (`main.ts`, stdlib only, no network, deterministic) that
rewrites each 1280×720 RGBA screenshot as the smallest lossless PNG it can:

- **Colour-type reduction** — palette (≤256 colours, transparent entries
  first), grey / grey+alpha, RGB / RGBA, or RGB / grey with a `tRNS` key when
  every transparent pixel shares one colour no opaque pixel uses.
- **Filter search** — every row tries the fixed PNG filters plus three
  adaptive heuristics (minimum absolute residual sum, fewest distinct byte
  pairs, and brute-force per-row trials scored by a level-4 deflate after
  the preceding 32 KiB), screened with zlib level 6.
- **Deflate** — the winning filtered stream is re-encoded twice and the
  smaller stream kept: zlib level 9 (default and filtered strategies) and
  a custom greedy LZ77 (hash chains, chain 4096, scan-end prune, lazy
  evaluation) encoded with optimal length-limited Huffman codes and
  1/4/8-block splitting.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

At grading time it runs as `node /bot/main.ts`, reading `/input/<id>/image.png`
and writing `/output/<id>/image.png` for all 8 instances in one run.

## Local results (practice set, kit scorer)

- House baseline fixed-paeth 1.0.0: **420,399**
- This entry (v3, custom greedy deflater): **710,553** — all 8 instances exact,
  ~35 s single-core for the whole set (limit 60 s), byte-identical across
  two runs (v2 was 703,048)
- Fresh-set validation (set drawn from drand quicknet round 34318650, same
  generator, never used for tuning): **706,743** — all 8 exact, ~23 s
  (v2 was 699,937)
