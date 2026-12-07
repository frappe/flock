# Gate merges on regressions and preserve both browsers

Run both browsers and keep all test budgets, retry each browser failure once in isolation, and consult [the known-intermittent config](../../tests/known-intermittent.json). If a listed failure passes its retry, record it and proceed; otherwise run ten interleaved pairs against main with the same fixture and recorded host load, block a clearly worse branch, and record comparable failures in the config with both counts. All non-browser gate failures block, and a listed case leaves the config after a causal fix and at least 20 consecutive passes.

## Consequences

Firefox caught a real regression at 3/10 against main's 10/10. Run renewal comparisons with [the paired runner](../../scripts/renewal-ab.py) and interleave duration-matched no-renewal controls for timing attribution: matched scheduled renewal previously yielded 16/20 versus 10/20, while the infrastructure-confounded comparison yielded 13/20 on both arms.

## Burn-Down Ratchet

[tests/known-intermittent.test.ts](../../tests/known-intermittent.test.ts) enforces an upper bound (`MAX_KNOWN_INTERMITTENT_ENTRIES`) on [known-intermittent.json](../../tests/known-intermittent.json). CI rejects any change that raises the cap. Entries leave the config only after a causal fix and at least 20 consecutive passes (matching line 3 above), and the cap is lowered in the same commit.
