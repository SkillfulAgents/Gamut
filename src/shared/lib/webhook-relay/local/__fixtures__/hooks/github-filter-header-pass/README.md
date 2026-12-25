# github-filter-header-pass

Provenance: GitHub "issues" webhook payload shape (docs example fields). The
event kind is the X-GitHub-Event HEADER — filtering on the body alone cannot
express "issues only", which is why the filter context includes headers.
No verification profile: filter and HMAC knobs are independent.
