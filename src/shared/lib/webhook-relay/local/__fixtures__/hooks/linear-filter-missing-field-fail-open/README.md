# linear-filter-missing-field-fail-open

Same Linear delivery; the filter dereferences body.data.parent.id, which this
payload doesn't carry, WITHOUT a has() guard. CEL errors on missing map keys
→ FAIL OPEN: delivered as a normal pending row with filter.outcome "error"
and the eval error recorded so the agent can fix the expression. A broken
filter must degrade to noise, never to silently dropped events.
