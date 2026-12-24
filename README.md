# Wharfkey

One local page for your containers: what is running, where to open it, and how to log in.
Works with Podman, Docker and Kubernetes on your PC, and with Docker on other servers in your network.

![The Apps page, with the details of one app open](docs/apps.png)

## Install

### Windows, one click

1. Download **[Install-Wharfkey.cmd](https://github.com/jahmed-cloud/wharfkey/releases/latest/download/Install-Wharfkey.cmd)**.
2. Double-click it.

It installs Node.js if you do not have it, installs Wharfkey, puts it on your desktop and in the Start menu, and opens it.
Windows may warn about a downloaded file: choose **More info**, then **Run anyway**. The file is short, so you can read it first.

### Any system, one command

You need [Node.js](https://nodejs.org) 20 or newer.

```sh
npm install -g wharfkey
wharfkey
```

To update, run the same command again. Your data is kept. The package is [wharfkey on npm](https://www.npmjs.com/package/wharfkey).

### PowerShell

From the [PowerShell Gallery](https://www.powershellgallery.com/packages/Wharfkey), in PowerShell 7. This also needs Node.js 20 or newer.

```powershell
Install-PSResource Wharfkey
Start-Wharfkey
```

There are also `Stop-Wharfkey`, `Get-Wharfkey` and, on Windows, `New-WharfkeyShortcut`. To update, use `Update-PSResource Wharfkey`, then make the shortcuts again.
It uses the same data as the npm version, so install one of the two.

### From the source

```sh
git clone https://github.com/jahmed-cloud/wharfkey.git
cd wharfkey
node bin/wharfkey.js
```

There is nothing to build and there are no other packages to install.

## First start

Wharfkey opens on <http://localhost:9000> and asks how the PC is used. You can change every answer later in Settings.

| | Your own test PC | Shared or production machine |
|---|---|---|
| Passwords found in containers | Shown, for quick logins | Never shown |
| Sign-in to Wharfkey | Off | On, with an ID and password you choose |

Your containers appear by themselves. If Podman is not running, the page has a button to start it.

## What it does

- **Apps**: every container, grouped by compose project. Start, stop, restart, read logs, run a command inside.
  "Start & open" waits until the app answers, then opens it.
- **Logins**: IDs, passwords and tokens found in container settings, next to the ones you save yourself.
- **Links**: your own addresses with ID, password, notes and an icon.
- **Ports**: which app uses which port, clashes, and whether a port is free.
- **Compose**: write or paste a compose file, start it, update it, remove it.
- **Images**: pull, search Docker Hub, rename, remove, clean up, and store as files to load later without internet.
- **Volumes and networks**: see what uses them, create and delete.
- **Settings**: other servers, what starts when you sign in to Windows, light or dark theme, backup.

## Connect to Docker on another server

In **Settings**, choose **Add a server**. There are three ways:

| Connection | What the server needs |
|---|---|
| **SSH** (recommended) | You can sign in with an SSH key, and that user may use Docker. Nothing else to set up. |
| Docker port with certificates | Docker listens on port 2376 with TLS. You need a folder with `ca.pem`, `cert.pem` and `key.pem`. |
| Open Docker port | Docker listens on port 2375 without protection. Anyone on the network can then take over that server, so only use this on a closed test network. |

For SSH, first check that this works in a terminal without asking for a password:

```sh
ssh you@192.168.1.20 docker ps
```

Compose on a server works over SSH. With the other two it needs the `docker` command on your PC.

## Commands

```text
wharfkey                 start it and open the page
wharfkey stop            stop it
wharfkey status          is it running?
wharfkey shortcuts       Windows: add it to the desktop and the Start menu
wharfkey startup on      Windows: start it when you sign in (off to undo)
wharfkey --port 9001     use another port
wharfkey --reset-login   turn sign-in off, if you forgot the password
```

## Safety

- **It is made for test logins.** Links and logins you save are kept as plain text in `vault.json`. Do not put production passwords in it.
- It only listens on `127.0.0.1`, so other machines cannot open it, and it refuses requests from other websites.
- The sign-in password is stored as a salted hash, never as text.
- Anyone who can use Wharfkey can control your containers. On a shared machine, turn sign-in on.
- Remote Kubernetes clusters are ignored until you turn one on. Stopping a workload scales it to 0 and remembers the number of copies.

Your data is in the `.wharfkey` folder of your user folder, or next to the app when you run it with `Start-Portal.ps1`:
`vault.json`, `settings.json`, `stacks` (compose files) and `images` (stored images).

## Remove it

```sh
wharfkey startup off
wharfkey stop
npm uninstall -g wharfkey
```

With the PowerShell module, use `Stop-Wharfkey` and `Uninstall-PSResource Wharfkey` instead.

Then delete the shortcuts, and the `.wharfkey` folder if you no longer need your links and logins.

## If something does not work

- **"The engine cannot reach the internet"** when pulling: Podman or Docker cannot look up addresses, even if your PC can. A VPN or firewall is usually in the way.
- **"Podman says it is running but does not answer"**: this can happen after sleep. Use the **Restart Podman** button.
- **Port 9000 is taken**: start it with `wharfkey --port 9001`.
- Anything else: the log is `wharfkey.log` in your data folder. [Open an issue](https://github.com/jahmed-cloud/wharfkey/issues) with the message, but leave out passwords.

## Work on it

```sh
node --test
```

Plain Node.js and browser JavaScript, without dependencies. The server is in `lib`, the page in `public`.

## Licence

[MIT](LICENSE). You may use, change and share it, as long as the copyright notice stays with it. It comes without any warranty.
