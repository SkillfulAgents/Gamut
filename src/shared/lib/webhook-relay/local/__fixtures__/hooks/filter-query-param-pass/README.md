# filter-query-param-pass

Query-string parameters are part of the filter context: the minted URL's
?env=prod survives into query.env. Lets one endpoint fan senders across
environments and filter to the one it cares about.
