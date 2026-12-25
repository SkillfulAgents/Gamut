# filter-non-json-body-fail-open

A body-referencing filter against a NON-JSON (form-encoded) body: the filter
context gets body=null, the dereference errors → FAIL OPEN, delivered with
filter.outcome "error". Header-only filters still work on non-JSON bodies;
body-referencing ones degrade to deliver-everything.
