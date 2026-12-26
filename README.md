# Memorix on LongMemEval-V2 Small

[Download the evaluation package](leaderboard/submissions/memorix_small_01.tar.gz) · [Benchmark](https://xiaowu0162.github.io/longmemeval-v2/) · [Memorix](https://github.com/AVIDS2/memorix)

This branch archives a research run of the CPU-based Memorix lexical retriever.
The leaderboard maintainers independently review submissions. The figures below are from our local run of the [upstream harness](https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520).

| Domain | Correct | Accuracy | Mean memory query |
| --- | ---: | ---: | ---: |
| Web | 84/240 | 35.00% | 3.47 ms |
| Enterprise | 65/211 | 30.81% | 6.20 ms |
| Combined | 149/451 | 33.04% | 4.75 ms |

LAFS Gain was 0. The method did not improve the reference accuracy frontier.
The retrieval timer excludes indexing, answer generation and judging.
See SYSTEM_DESCRIPTION.md inside the archive for the method, reader and judge settings, caching and paths to the public images on another machine.

## Integrity

SHA-256 of the compressed archive

```text
6e3617814db292dc89d081b8959a3b52ba4612c375f84d3b5c0ad78fd7dad4a2
```

## Attribution

The archive contains selected Small-tier inputs and evaluation results derived from [LongMemEval-V2](https://huggingface.co/datasets/xiaowu0162/longmemeval-v2) by Di Wu, Zixiang Ji, Asmi Kawatkar, Bryan Kwan, Jia-Chen Gu, Nanyun Peng and Kai-Wei Chang. We materialized the public question and haystack files with the authors' code and added retrieved contexts, predictions and scores. [Paper](https://arxiv.org/abs/2605.12493) · [Apache License 2.0](LICENSE).
