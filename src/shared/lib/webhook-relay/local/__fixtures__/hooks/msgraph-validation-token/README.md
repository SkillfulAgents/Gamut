# msgraph-validation-token

Provenance: Microsoft Graph change-notification docs — subscription
validation POSTs ?validationToken=<url-encoded text>; the endpoint must echo
the URL-DECODED token as text/plain within 10s. Token here contains %20 and
"+" (both decode to a space in a query string) to pin the decoding path.
