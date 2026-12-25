# slack-url-verification

Provenance: Slack Events API "url_verification" handshake (docs example
challenge string). POST JSON {type:"url_verification", challenge} → echo the
challenge, and a kind:"handshake" row is stored so registration is auditable.
