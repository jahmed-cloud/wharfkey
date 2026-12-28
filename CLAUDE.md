# Wharfkey, for whoever works on the code

One local page for Podman, Docker and Kubernetes apps. One Rust program with the page (plain JavaScript,
no build step) built into it. It ships as one file, an npm package and a PowerShell module.

## Commands

```sh
cargo build                                              # also needed after a change in public/: the page is part of the program
cargo test --locked                                      # the program
npm test                                                 # public/js/model.js
cargo clippy --locked --all-targets -- -D warnings       # CI fails on any warning
```

Try a build without touching the Wharfkey you use yourself (port 9000, `~/.wharfkey`):

```sh
target/debug/wharfkey --port 9790 --home <empty folder> --no-open
target/debug/wharfkey stop --port 9790
```

Live tests, against a real engine:

```sh
node test/stop.mjs target/debug/wharfkey docker
node test/agent.mjs target/debug/wharfkey --listen 127.0.0.1
git archive v1.0.2 | tar x -C <folder>                   # then compare every answer with version 1:
node test/parity/run.mjs "node <folder>/server.js" "target/debug/wharfkey serve"
```

- They only make things called `wharfkey-test-…`, and remove **all** of those at the end. So never run two at once.
- They need an nginx image. `WHARFKEY_TEST_IMAGE` names one that is already there.
- `test/installer.ps1` and `test/join.mjs` change the machine they run on. They only run in CI.
- On a machine with real containers, never prune, and never use "Stop all" to try something.

## Where things are

| File | What |
|---|---|
| `src/server.rs`, `src/api.rs` | HTTP server; every route is in `Api::handle` |
| `src/peer.rs` | refuses connections that come out of a container (Windows) |
| `src/auth.rs` | sign-in; a session is a cookie and a key |
| `src/store.rs` | `vault.json` and `settings.json` |
| `src/client.rs`, `src/docker.rs`, `src/manage.rs` | Docker Engine API: connections, containers, images and the rest |
| `src/podman.rs`, `src/kube.rs` | through the `podman` and `kubectl` commands |
| `src/agent.rs`, `src/invite.rs`, `src/connections.rs` | other machines |
| `public/js/app.js`, `manage.js`, `model.js`, `ui.js`, `gate.js` | pages; images, compose and the like; pure logic; building blocks; setup and sign-in |

## Rules that are easy to break

- **Security.** Whoever reaches the API controls all containers. Keep all of these: the `Host`, `Origin` and `X-Portal` checks,
  `peer.rs`, both halves of the session, and one password check at a time.
- **The cookie is not enough.** Browsers send it to every port of localhost, so also to apps in containers. A route that starts a
  session returns its key; `ui.js` stores it and sends it as `X-Wharfkey-Key`.
- **Passwords "never"** means they do not leave the server. A new route that returns settings of a container must respect it.
- **Changes are finished even if the page is closed**: requests other than GET run in a task of their own. GET must not change anything.
- **Files of ours** go through `read_own`, `write_private` and `private_folder` in `util.rs`. A file that is there but cannot be read
  is an error, never a fresh start: that would write over someone's data or keys.
- **The list never waits for one slow container.** `Docker::details` has one deadline for all of them.
- **Order.** Docker returns ports in another order every time. What goes to the page must be sorted, or it redraws and jumps.
- **Text from containers** (names, labels, logs) is not to be trusted. The page only makes elements with `h()`, never from HTML, and
  links go through `safeUrl`.
- `state` of a container can also be `paused`, `restarting` or `stopping`. Use `isOn` and `is_on`, not `=== 'running'`.
- `clean`, `remove` and `prune` actions always ask first, and say what is lost.

## Style

- Few dependencies. Small Windows calls are declared by hand.
- Short, plain English in the page, the messages and the comments. A comment says why, not what.
- An error message says what to do about it.
- Test names are sentences that say what holds.

## Release

1. The version is in `Cargo.toml`, `Cargo.lock` and `package.json`. `bin/check.js` compares the first and the last.
2. In `CHANGELOG.md`, give "Not released yet" the version and date.
3. A published GitHub release puts the npm package online (`publish.yml`). The PowerShell module is published by hand, see `powershell/build.ps1`.
