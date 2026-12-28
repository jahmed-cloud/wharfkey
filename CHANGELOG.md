# Changes

## 2.2.0 (2026-12-28)

### Security

- **Containers can no longer use Wharfkey.** On Windows, Docker Desktop lets every container reach the PC's own ports. With sign-in
  off, any container could list, stop and remove all others, and start new ones. Wharfkey now looks at which program a
  connection comes from, and refuses those that carry traffic of containers. On a Mac this check is not made: turn on sign-in there.
- **The sign-in cookie alone is no longer enough.** Browsers send a cookie to every port of localhost, so also to an app in a
  container. A session now has a second half that only the page itself has. You need to sign in once after the update.
- **The limit on wrong passwords could be avoided** by sending many at the same time. They are now checked one by one.
- On Linux and Mac, the files with your links, logins and settings can only be read by you. Before, other users of the machine could.
- With passwords set to "never", Kubernetes secrets are not even asked for.
- The page also listens on `::1`, so no other program can take that address and pose as Wharfkey.
- The one-click installer checks the download before it installs anything.

### Reliability

- Stopping a project, or restarting Podman, is finished even if you close the page halfway.
- If `vault.json`, `settings.json` or a key could not be read for a moment, Wharfkey started empty and wrote over it. Now it
  tries again, and otherwise says so and leaves the file alone.
- What could not be saved is no longer shown as if it was.
- A server is no longer stuck as "not reachable" after a refresh that was broken off, and an engine that falls silent in the
  middle of an answer no longer holds up the page.
- Many containers on another machine no longer means as many connections at once.
- When the engine stops answering, an action is no longer reported as done.

### Faster

- The first look at the page takes less than a second. It waited for PowerShell, and for the slowest container.
- The page no longer redraws because Docker listed the ports in another order.

### Fixed on the page

- The main address of an app no longer jumps from one port to another.
- The health of a container follows what happens, instead of staying what it was at first.
- A container that keeps restarting, or is paused, can be stopped. A paused one can be continued.
- Status texts no longer cover the address next to them.
- The log stays where you scrolled to, and what you select stays selected while new lines come in.
- What you typed in the sign-in form is no longer gone when you come back from another window.
- Escape asks before it throws away changes to a link or a compose file.
- A damaged address in the address bar no longer leaves the page empty.
- If Docker is there but does not let you in, Machines says so.
- "Stop all" only stops what the search shows.

### New

- **Needs attention**: apps that are unhealthy, keep restarting or have lost a part are marked and can be listed.
- **Disk space** under Images: what images, build cache, volumes and containers take up, how much of it is unused, and a button to clean up
  the build cache.
- **Logs** with the time of each line, up to 5000 lines, to copy or save as a file.

## 2.1.0 and before

See the [releases on GitHub](https://github.com/jahmed-cloud/wharfkey/releases).
