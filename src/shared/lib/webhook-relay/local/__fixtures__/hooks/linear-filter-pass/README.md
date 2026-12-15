# linear-filter-pass

Provenance: Linear Issue-update webhook modeled on a real capture (structure
preserved, ids anonymized). The filter is the canonical "assignee changed"
predicate — Linear can't subscribe that narrowly, so the endpoint filter is
what makes the trigger precise: header event kind + action + has() on
updatedFrom.assigneeId (Linear puts previous values of changed fields there).
Passes → delivered as a normal pending row with filter.outcome "passed".
