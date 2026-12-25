# utf8-bom-body

Byte-exactness trap: UTF-8 BOM prefix. Signed over the exact bytes → must
verify; any re-encoding between receipt and HMAC breaks this fixture. The
stored body must keep the BOM so a consumer can re-verify the HMAC over it.
