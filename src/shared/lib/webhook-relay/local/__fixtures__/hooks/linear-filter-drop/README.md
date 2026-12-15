# linear-filter-drop

Same real-shaped Linear delivery as linear-filter-pass, but the filter wants
issue CREATES and this is an update. → stored as a status 'filtered' row
(logged, never claimable), sender still gets 200 (withholding is our policy,
not the sender's error), receive counter bumps as a normal receipt.
