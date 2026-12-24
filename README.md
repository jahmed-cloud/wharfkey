# Wharfkey

One local page for the containers on your PC: what is running, where to open it, and how to log in.
Made for test environments on Windows with Podman, Docker or a local Kubernetes cluster.

- **Apps**: every container, grouped by compose project. Start, stop, restart, open, read logs, see CPU use.
  "Start & open" waits until the app answers, then opens it.
- **Links**: your own addresses with ID, password, notes and an icon.
- **Logins**: IDs, passwords and tokens found in container settings, next to the ones you saved.
- **Ports**: which app uses which port, clashes, and whether a port is free.
- **Settings**: start chosen apps when you sign in, light or dark theme, backup.

## Run it

You need [Node.js](https://nodejs.org) 20 or newer. There is nothing to install or build.

```powershell
.\Start-Portal.ps1          # starts Wharfkey and opens http://localhost:9000
.\Start-Portal.ps1 -Stop
```

On other systems: `node server.js`.

To start it when you sign in, put a shortcut to `Start-Portal.ps1 -SignIn` in your Startup folder.

## Good to know

- **It is for test logins only.** What you save is kept as plain text in `vault.json` next to the app. Git ignores that file.
- It only listens on `127.0.0.1`, and refuses requests from other websites.
- Docker is found through its standard local connection or `DOCKER_HOST`; the `docker` command is not needed.
- Kubernetes needs `kubectl`. Only local clusters are read until you turn on a remote one in Settings.
  Stopping a workload scales it to 0 and remembers how many copies it had.

## Tests

```powershell
node --test
```
