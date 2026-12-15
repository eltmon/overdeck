# Releasing okf

A release is an annotated git tag `vX.Y.Z` on `main`. Overdeck vendors a release by its tag, so never move or delete a published tag.

## Before the merge

1. Set `__version__` in `scripts/okf/__init__.py` to `X.Y.Z`.
2. Add the `vX.Y.Z` entry to `CHANGELOG.md`, with the merge date.
3. CI is green on the pull request. It runs `scripts/acceptance.sh` through `tests/test_acceptance.py`.

## After the merge

Tag from a fresh clone. A working clone can hold tags from another repository: the maintainer's clone has Overdeck's `v0.2.0` to `v0.93.0`, so `git tag v0.2.0` fails there and `git push --tags` or `git push origin v0.2.0` would publish a commit that is not okf.

```bash
git clone https://github.com/eltmon/okf.git okf-release
cd okf-release
git tag --list                                   # only okf releases
python3 scripts/okf.py --version                 # okf X.Y.Z
gh run list --branch main --commit "$(git rev-parse HEAD)"   # ci: success
git tag -a vX.Y.Z -m "okf vX.Y.Z: <one line>"
git push origin refs/tags/vX.Y.Z
git ls-remote --tags origin vX.Y.Z "vX.Y.Z^{}"   # the ^{} line is the main commit
```

Then set the next development version (`X.Y+1.0.dev0`) in `scripts/okf/__init__.py` with the first change that follows. Tell the projects that vendor okf: for Overdeck, comment on its vendoring issue, or run `scripts/vendor-okf-skill.sh vX.Y.Z` there.
