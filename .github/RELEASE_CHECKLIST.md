# Release Checklist

After every version bump, complete ALL of the following before considering the release done:

## Code & packages
- [ ] Workbench compatibility class: C1–C7, with reason — recorded at the step directly after the Changelog step in the "CLI release" procedure in docs/canonical/06-OPERATIONS.md
- [ ] package.json, manifest.json, server.json all bumped to new version
- [ ] git tag vX.Y.Z pushed
- [ ] npm publish succeeded (browser auth), before creating the GitHub release
- [ ] mcp-publisher publish succeeded

## GitHub
- [ ] GitHub release created at github.com/depwire/depwire/releases with full changelog
- [ ] Release tagged with the version (vX.Y.Z)

## Downstream staleness alerts
- [ ] After publishing the GitHub release, check its **Notify downstream CLI consumers** run: `wait-for-npm` succeeded before both dispatch jobs succeeded, then a new `repository_dispatch` run appeared in each downstream repo. If the release-triggered run fails, use manual `workflow_dispatch` with the real published version as the fallback. Paste these three evidence lines into the GitHub release notes:
  1. The `wait-for-npm` step's final `npm view depwire-cli@<version> version` output.
  2. The two dispatch job URLs.
  3. The two downstream run URLs.
- [ ] Atef configured both repository Actions secrets (never commit token values):
  - `DOWNSTREAM_DISPATCH_TOKEN_ACTION`: fine-grained PAT; resource owner `depwire`; selected repository `depwire-action`; repository **Contents: write**.
  - `DOWNSTREAM_DISPATCH_TOKEN_VSCODE`: fine-grained PAT; resource owner `atef-ataya`; selected repository `depwire-vscode`; repository **Contents: write**.
- [ ] After publishing the GitHub release, confirm both jobs in **Notify downstream CLI consumers** succeed. Downstream alerts fire within minutes of publish via `repository_dispatch` (`cli-published`); the weekly cron remains as backstop. Delivery timing depends on Actions queue availability and enabled downstream workflows.
- [ ] Both downstream staleness workflows include `repository_dispatch: {types: [cli-published]}` under their existing `on:` mapping, on their default branches, preserving the weekly schedule.
- [ ] Release tag (optional leading `v`) is valid semver and exactly matches `package.json` at that tag. Missing tokens, mismatched versions, and failed dispatch requests fail the notification workflow; inspect each independent destination job.

## Website
- [ ] website/index.html language count updated if new language added
- [ ] `npm run website:build && wrangler pages deploy website/dist --project-name depwire`
- [ ] website/index.html new language added to badge row and supported-languages section
- [ ] website/index.html evidence-backed project statistics reviewed
- [ ] website/index.html meta keywords updated

## Cloud / Infrastructure
- [ ] depwire-cloud parser/package.json bumped to match new depwire-cli version
- [ ] Railway auto-deploy confirmed (check https://depwire-cloud-production.up.railway.app)

## README
- [ ] README.md language count updated
- [ ] README.md badge row reflects current state
- [ ] README.md tested-on-real-world-projects table updated
- [ ] grep -i "injection|shell_exec|traversal|bypass|overflow|exploit" README.md returns 0 matches
