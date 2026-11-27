# PNG Squeeze

An original, deterministic Node 22 entry for `png-squeeze-01-run-20261127`.
The single-file implementation uses only `node:fs`, `node:path`, and `node:zlib`.

## Run

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

Each input directory contains `<id>/image.png`; each output is written at the
same relative path. The default paths are `/input` and `/output`.

## Encoder

- Decode all five PNG filters and preserve every RGBA channel, including RGB
  values behind zero alpha.
- Reduce to an exact 8-bit palette, grey, grey-alpha, RGB, or RGBA representation.
  Test first-occurrence and luminance palette orders, plus frequency order for
  non-grey palettes.
- Compare signed-residual, byte-entropy, distinct-pair, and unfiltered scanlines
  using zlib level 6. Recompress the smallest screened candidate at level 9
  as the standard-compression fallback.
- Apply the original DEFLATE encoder to the best screened candidate: 32 KiB LZ77
  window, three-byte and eight-byte hash chains, and matches up to 258 bytes.
- Parse each block twice with a backwards shortest-path algorithm. Sparse range
  minima accelerate length choices; package-merge bounds Huffman codes to 15 bits
  (7 for the code-length alphabet). Retain the cheaper complete block from the
  two passes, including its dynamic-header cost.
- Use blocks of at most 100,000 bytes. Chain limits and all search work are fixed
  constants or derived from input size, never from clocks or randomness.
- Verify the custom zlib stream by inflating it, choose the smaller stream, and
  emit only the required PNG chunks with CRC-32 and Adler-32 checksums.

The expensive custom parser runs on one screened candidate per image to bound
the eight-image workload. On an unexpected error the original stored PNG is
copied, so an instance still receives an answer.

The repository retains its original make.fun freshness root and MIT license.
