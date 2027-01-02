# Restore the production dependency audit

The CI audit on #505 reports the two production advisories already present
on official main. The existing dependency update #498 removes the
transitive WebSocket package through a broader SDK update and retains the
affected js-yaml version.

Update the direct js-yaml floor to 4.3.3 and refresh the locked ws 8.x
package to 8.23.4 in its current dependency range. Take the published
js-yaml 3.x patch if npm refreshes the existing development dependency.
Keep the current release version and audit configuration.

Verify the same audit command on official main, #498 and the candidate.
Check the shrinkwrap for unrelated changes. Run a clean install, build,
lint, full Jest and the fixed-provider project fixtures. Exercise a normal
YAML configuration and a local WebSocket exchange. Use the documented
versions in the public advisories for the patch floor.

- [js-yaml advisory](https://github.com/advisories/GHSA-2xrw-5p2q-h55j)
- [ws advisory for the 8.23.4 floor](https://github.com/advisories/GHSA-25qv-j4h4-x525)
