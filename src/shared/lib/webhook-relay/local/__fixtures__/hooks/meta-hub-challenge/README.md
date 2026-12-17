# meta-hub-challenge

Provenance: Meta (Graph API) webhook docs — verification request is
GET ?hub.mode=subscribe&hub.challenge=<int>&hub.verify_token=<token>; docs
example challenge 1158201444. We echo hub.challenge UNCONDITIONALLY: the
capability URL is our gate; hub.verify_token is the registrant's own check.
