# filter-non-boolean-fail-open

The stored expression evaluates to a STRING (body.action) — statically dyn,
so the write boundary can't reject it. Pinned: non-boolean results FAIL OPEN
with filter.outcome "error" naming the offending type, never a truthiness
coercion (CEL has no truthiness; neither do we).
