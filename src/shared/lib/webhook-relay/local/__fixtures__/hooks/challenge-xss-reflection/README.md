# challenge-xss-reflection

Adversarial: a challenge echo is attacker-controlled reflection. The value
(<script>...</script>) must be echoed VERBATIM (registrations depend on exact
echo) but always as text/plain with X-Content-Type-Options: nosniff so no
browser will ever execute it.
