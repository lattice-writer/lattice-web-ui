# Contributing to Lattice-web-ui

Bug fixes, docs, and small improvements are welcome. For a larger change,
open an issue first so we can agree on where it belongs and how to test it.

## Report a bug

In [Issues](https://github.com/lattice-writer/lattice-web-ui/issues), include what
you expected, what happened, and the shortest steps to reproduce it. Note
your browser and OS and, if relevant, the plugin version, host kit version, Lattice version,
and sign-in method. Use a sample project and remove tokens, pairing links,
private hostnames, and project content from screenshots and logs.

## Work on a change

- `plugin/` contains the Mac launcher. In Lattice, choose **Settings →
  Plugins → Install from folder…** and select that directory to try it.
- `gateway/` is the access gateway (Rust) and `host/` is `lattice-host`, which
  installs Lattice on a Linux host. The browser editor is Lattice itself:
  report editor bugs to [lattice-writer/lattice](https://github.com/lattice-writer/lattice/issues).

Run the tests from a full clone with the Rust toolchain from
`rust-toolchain.toml`, Node 22, Python 3, Git, Bash, `zip`, `unzip` and `tar`.

```sh
cargo test --manifest-path gateway/Cargo.toml
cargo build --release --manifest-path gateway/Cargo.toml
python3 test/host_kit.py
LATTICE_GATEWAY_BINARY="$PWD/gateway/target/release/lattice-gateway" node --test test/*.test.mjs
```

If you change packaging or `host/lattice-releases.json`, build the plugin ZIP
and the host kit and verify their checksums. New plugin or host kit files must
be listed in `scripts/package.sh` and in the archive test.
See the [release guide](docs/releases.md) for the commands.

## Open a pull request

For browser changes, try the action in a standalone workspace with a sample
project. For a change that switches projects, reconnects a session, or
rearranges the editor, start with an unsaved line. Check the caret and verify
the file in the original project after saving. Include the tested browser
and viewport size in the PR. For a new Lattice pin, say which Lattice release
notes you checked. The browser host job below proves the pin behind the gateway,
so a new pin is not accepted on a manual check alone.

Target `main` and keep the PR to one change. Describe what it fixes, link the
issue if there is one, and list what you tested, including skipped checks.
For visible changes, include a screenshot or short recording. For changes to
sign-in, pairing, or saved state, explain how existing installs are affected.

The **Browser host end to end** job runs on a pull request that touches
`host/`, `gateway/`, `scripts/package.sh` or `test/e2e/`. It builds the host
kit from the commit under test, installs the previous Lattice pin on Ubuntu
with `lattice-host`, updates to the default one, fronts the gateway with HTTPS
and runs `test/e2e/browser-host.e2e.mjs` in Chromium at desktop and phone
sizes, with a local stand-in for the Agent's model. It then shares the display
as for Overleaf sign-in and rolls back. A new default pin moves both versions
in `.github/workflows/host-e2e.yml`. Its
result is part of `Lattice CI passed`. Its screenshots and service journals
are in the run's artifact, with tokens and pairing links removed.

GitHub requires `Lattice CI passed` before merge. Maintainers squash changes
into `main`, and GitHub deletes merged branches in this repository.
