# Isolate local Central on the Flock bench

Run the pinned, unmodified Central source on a separate loopback site of the Flock-owned Control bench with stock dependencies and no collection worker. Use a dedicated Project and explicit publication to qualify totals, deltas, duplicate submission and response loss after commit without affecting shared environments. The local API exercise leaves invoice finality and production metering unqualified.

Pinned local Central `5b656567` converts submitted quantities with Frappe `flt()` (binary64) before storing them in MariaDB `decimal(21,9)`, accepts negative sequence numbers (such as `-2`) only on first insert, and retains the first sequence forever in `Authoritative` mode. Flock rejects any quantity whose `float()` conversion reaches or exceeds `1e12` before submitting to Central.
