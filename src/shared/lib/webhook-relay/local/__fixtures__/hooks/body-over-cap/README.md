# body-over-cap

Content-Length declares 1,000,001 bytes (cap is 1,000,000). → 413, no
insert. The runner additionally sends a REAL >1MB body programmatically (too
large to commit as a fixture) to cover the post-read byte check.
