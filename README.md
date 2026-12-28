# Memorix Dual Index on LongMemEval-V2 Small

[Evaluation package](leaderboard/submissions/memorix_dual_index_small_01.tar.gz) · [Benchmark](https://xiaowu0162.github.io/longmemeval-v2/) · [Memorix](https://github.com/AVIDS2/memorix)

Memorix Dual Index combines a trajectory passage retriever with a second, state-level inverted index. The second index ranks raw UI observations and action histories using weighted words and adjacent word pairs. The reader sees deduplicated evidence and fallible operator impressions alongside primary passages.

## Local results from the upstream harness

| Domain | Correct | Accuracy | Mean memory query |
| --- | ---: | ---: | ---: |
| Web | 110 / 240 | 45.83% | 13.71 ms |
| Enterprise | 79 / 211 | 37.44% | 42.94 ms |
| Combined | 189 / 451 | 41.91% | 27.38 ms |

LAFS gain is **0** against the released frontier. Maintainers review submissions independently. The [earlier single-index run](https://github.com/AVIDS2/memorix/tree/research/longmemeval-v2-small-01) scored 149 / 451. The new run used approximately twice as many memory tokens. Reader sampling was independent, so the difference cannot be attributed to indexing alone.

The package includes the method description, implementation, per-question results and aggregate metrics produced by the [official scripts](https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520/leaderboard). The reader was Qwen3.5-9B via OpenRouter. Evaluation used the official rules and GPT-5.2 through DMXAPI. Follow the included system description to rebuild machine-specific input paths.

SHA-256 of the archive

`f10c0b4c7cd28193157ae2da2f2ad8379050a2d78792781e8d444b6b13155744`

