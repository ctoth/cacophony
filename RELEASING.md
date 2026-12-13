# Releasing cacophony

A release is one commit that bumps the version and stamps the changelog, merged to `master`
through a pull request, then one tag pushed. Pushing the tag publishes to npm.

## Before

Every pull request that changes `src/`, `bin/` or `package.json` adds a bullet under
`## [Unreleased]` in `CHANGELOG.md` (the Changelog workflow fails the PR otherwise, unless it has
the `skip-changelog` label). So by release time the notes are already written.

## Steps

1. Branch from an up-to-date `master`:

   ```sh
   git fetch origin
   git switch -c release/X.Y.Z origin/master
   ```

2. Bump the version. Use `patch` for fixes only, `minor` for anything else (while 0.x, breaking
   changes go in a minor and are listed under **⚠ Breaking**):

   ```sh
   npm version minor
   ```

   This refuses to run if `## [Unreleased]` is empty. It moves the Unreleased entries under
   `## [X.Y.Z] - <today>`, updates `package.json` and `package-lock.json`, commits `X.Y.Z` and
   creates a local tag `vX.Y.Z`. Do not push that tag yet.

3. Push the branch and open a pull request. `master` is protected: the `Build` check must pass and
   admins are not exempt, so the version commit cannot be pushed to `master` directly.

   ```sh
   git push -u origin release/X.Y.Z
   gh pr create --repo ctoth/cacophony --fill
   gh pr checks --watch
   gh pr merge --repo ctoth/cacophony --merge --delete-branch
   ```

4. Tag the merged `master` and push the tag:

   ```sh
   git switch master
   git pull --ff-only
   git tag -f vX.Y.Z
   git push origin vX.Y.Z
   ```

   The tag must point at a commit whose `package.json` version is `X.Y.Z`. The merge commit is
   one.

5. The tag push runs `.github/workflows/release.yml` ("Build, Release, and Publish"). It checks
   that the tag matches `package.json` and that `CHANGELOG.md` has an entry for it, builds, runs
   the tests, creates the GitHub release with that changelog entry as its notes, and runs
   `npm publish --provenance`. Watch it and check the result:

   ```sh
   gh run watch --repo ctoth/cacophony $(gh run list --repo ctoth/cacophony --workflow release.yml --limit 1 --json databaseId -q '.[0].databaseId')
   npm view cacophony version
   gh release view vX.Y.Z --repo ctoth/cacophony
   ```

## If the release workflow fails

Nothing is published to npm unless every step before "Publish to NPM" passed. Fix the cause in a
new pull request, then release the next patch version. Do not move a tag that has been pushed. A
version that was tagged but never reached npm is marked "tagged but never published to npm" in
`CHANGELOG.md` (see 0.42.0).
