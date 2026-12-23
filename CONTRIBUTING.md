# Contributing

Bug reports are welcome, above all from macOS and Linux, where HyperSynapse has not been tested yet. Say which version and
system you used, what you did, and what happened. Please do not attach a real vault: it holds what someone told an app.
For a security problem, see [SECURITY.md](SECURITY.md).

Open an issue before you write a larger change, so that we can agree on it first.

## Setting up

You need Node 25.5 or later, and Python 3.10 or later for the Python client.

```sh
npm install
npm test             # the TypeScript packages
npm run test:py      # the Python client
npm run typecheck
```

The browser tests use an installed Edge or Chrome, and are skipped without one. Tests of the packaged program are
skipped until you have run `npm run build:service`.

## Making a change

- Add a test that fails without your change.
- The protocol is defined in `packages/protocol/src`. After changing it, run `npm run schema` and `npm run docs`, and
  commit what they write.
- Both clients behave the same. `packages/protocol/fixtures` holds the examples and the list of methods that both are
  tested against, so a change to one client usually needs the same change in the other.
- After changing a dependency, run `npm run notices`. The service's dependencies end up in every app that ships HyperSynapse,
  so a new one needs a good reason. The Python client has none.
- Describe the change under "Unreleased" in [CHANGELOG.md](CHANGELOG.md).

By sending a change you agree that it is released under the [Apache License 2.0](LICENSE).

## Making a release

Set the new version in every `package.json`, `package-lock.json`, `packages/service/src/rpc/core.ts`,
`packages/client-py/pyproject.toml` and `packages/client-py/hypersynapse_client/__init__.py`, and date the changelog's section.
Then push the tag `v<version>`: the release workflow builds the files, tries them out, and leaves a draft release for a
maintainer to check and publish. `npm run release` does the same on your own computer, into `release/`.
