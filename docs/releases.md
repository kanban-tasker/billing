# Release versions

The Git tag identifies a release of this repository. The entries in [release-versions.json](../release-versions.json) identify its components. A documentation fix can advance the repository tag while leaving every component version unchanged. These values record release history. They do not select a server, change an installed application, or submit a store update.

## Development

1. Branch from `develop` into `feature/<name>`. Use a pull request to bring the change back to `develop`.
2. Run GitVersion 6.8.0 against a full clone with tags. Use `dotnet-gitversion /showvariable SemVer` after installing the tool. The [GitFlow configuration](../GitVersion.yml) uses alpha builds on `develop` and beta builds for release candidates.
3. Prepare `release/X.Y.Z` from `develop` or `hotfix/X.Y.Z` from `main`. Update the entry for each component being released and review the matching build inputs. Leave the other entries unchanged.
4. Merge into `main` with a merge commit. The stable tag `vX.Y.Z` belongs to that merge. Include previous and current component versions in the notes. Bring the tagged commit back to `develop` with a merge commit to retain its ancestry.

## Component versions

Each component has its own stable `MAJOR.MINOR.PATCH` version. The release check rejects downgrades and reports unchanged components too.

| Component | Starting version | When preparing a release |
| --- | --- | --- |
| `billing` | `0.1.35` | Match the ledger to `version` in [apps/api/package.json](../apps/api/package.json). |
| `billing-admin` | `0.1.0` | Record the version supplied by the separate Admin build. This repository does not contain the hosted Admin app. |

For example, an API patch could move `billing` to `0.1.36` while `billing-admin` stays at `0.1.0`. Leave both entries unchanged for a documentation-only release. Keep the exact source revision in deployment records. The repository tag has its own sequence.

## Release automation

[Release](../.github/workflows/release.yml) runs after a maintainer merges a release or hotfix pull request from this repository into `main`. The branch must be named `release/X.Y.Z` or `hotfix/X.Y.Z`. Use a merge commit and keep the branch name in the merge message so GitVersion can identify the release. The workflow checks the exact branch head, merge and calculated version. It publishes a GitHub release with a component table and generated change notes. It has no deployment or store signing credentials.

[Sync Main To Develop](../.github/workflows/sync-main-to-develop.yml) then opens or reuses a pull request to bring the released revision back into `develop`. Review the PR and choose **Create a merge commit**. To retry synchronization after a successful release, run the sync workflow on `main` with the existing stable tag, including its `v` prefix.

Both workflows require Actions to be enabled on the named public upstream repository. Private copies and forks skip the release jobs. For a fork's own release process, review the repository name, numeric ID, tag policy and workflow permissions first. Pull requests from forks cannot trigger an upstream release.
