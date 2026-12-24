<p align="center">
  <img alt="The Wharfkey logo: a blue shipping container" src="https://raw.githubusercontent.com/jahmed-cloud/wharfkey/main/public/favicon.svg" width="120" height="120">
</p>

<h1 align="center">Wharfkey</h1>

<p align="center">
  One local page for your containers: what is running, where to open it, and how to log in.<br>
  Works with Podman, Docker and Kubernetes on your PC, and with Docker on other servers in your network.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/wharfkey"><img alt="Version on npm" src="https://img.shields.io/npm/v/wharfkey?label=npm&amp;color=2563eb"></a>
  <a href="https://www.powershellgallery.com/packages/Wharfkey"><img alt="Version on the PowerShell Gallery" src="https://img.shields.io/powershellgallery/v/Wharfkey?label=PowerShell%20Gallery&amp;color=2563eb"></a>
  <a href="https://github.com/jahmed-cloud/wharfkey/releases/latest"><img alt="Newest release on GitHub" src="https://img.shields.io/github/v/release/jahmed-cloud/wharfkey?label=GitHub%20release&amp;color=2563eb"></a>
  <a href="https://github.com/jahmed-cloud/wharfkey/blob/main/LICENSE"><img alt="MIT licence" src="https://img.shields.io/github/license/jahmed-cloud/wharfkey?label=license&amp;color=2563eb"></a>
  <br>
  <a href="https://www.npmjs.com/package/wharfkey"><img alt="Downloads from npm" src="https://img.shields.io/npm/dt/wharfkey?label=npm%20downloads&amp;color=2563eb"></a>
  <a href="https://www.powershellgallery.com/packages/Wharfkey"><img alt="Downloads from the PowerShell Gallery" src="https://img.shields.io/powershellgallery/dt/Wharfkey?label=Gallery%20downloads&amp;color=2563eb"></a>
  <a href="https://github.com/jahmed-cloud/wharfkey/releases"><img alt="Downloads from GitHub" src="https://img.shields.io/github/downloads/jahmed-cloud/wharfkey/total?label=GitHub%20downloads&amp;color=2563eb"></a>
</p>

![The Apps page, with the details of one app open](https://raw.githubusercontent.com/jahmed-cloud/wharfkey/main/docs/apps.png)

## Install

Wharfkey is one small program. It needs nothing else.

### Windows, one click

1. Download **[Install-Wharfkey.cmd](https://github.com/jahmed-cloud/wharfkey/releases/latest/download/Install-Wharfkey.cmd)**.
2. Double-click it.

It downloads Wharfkey, puts it on your desktop and in the Start menu, and opens it. To update, run it again.
Windows may warn about a downloaded file: choose **More info**, then **Run anyway**. The file is short, so you can read it first.

### Linux and Mac

```sh
curl -fLo wharfkey https://github.com/jahmed-cloud/wharfkey/releases/latest/download/wharfkey-linux-x64
chmod +x wharfkey
./wharfkey
```

Other systems have their own file: `wharfkey-linux-arm64`, `wharfkey-macos-arm64` (Apple chips) and `wharfkey-macos-x64` (Intel).
To use it from any folder, move it to a folder in your `PATH`, such as `/usr/local/bin`.

### npm

If you have [Node.js](https://nodejs.org) 18 or newer. The package is [wharfkey on npm](https://www.npmjs.com/package/wharfkey).

```sh
npm install -g wharfkey
wharfkey
```

To update: `wharfkey stop`, then the same two commands.

### PowerShell

From the [PowerShell Gallery](https://www.powershellgallery.com/packages/Wharfkey), in PowerShell 7:

```powershell
Install-PSResource Wharfkey
Start-Wharfkey
```

There are also `Stop-Wharfkey`, `Get-Wharfkey` and, on Windows, `New-WharfkeyShortcut`. To update, use `Stop-Wharfkey` and `Update-PSResource Wharfkey`, then make the shortcuts again.

Install it in one of these ways only. They all use the same data.

### From the source

You need [Rust](https://rustup.rs).

```sh
git clone https://github.com/jahmed-cloud/wharfkey.git
cd wharfkey
cargo run --release
```

### Coming from version 1

Version 2 is the same app, rewritten from Node.js to Rust. Your links, logins, settings and password stay as they are.
It uses much less memory and no longer needs Node.js. Run `wharfkey stop` once before you update.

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

Your data is in the `.wharfkey` folder of your user folder, or in the folder you choose with `--home`:
`vault.json`, `settings.json`, `stacks` (compose files) and `images` (stored images).

## Remove it

```sh
wharfkey startup off
wharfkey stop
```

Then remove the program, depending on how you installed it:

- One click: delete the folder `%LOCALAPPDATA%\Programs\Wharfkey`.
- Linux and Mac: delete the file.
- npm: `npm uninstall -g wharfkey`
- PowerShell: `Uninstall-PSResource Wharfkey`

Last, delete the shortcuts, and the `.wharfkey` folder if you no longer need your links and logins.

## If something does not work

- **"The engine cannot reach the internet"** when pulling: Podman or Docker cannot look up addresses, even if your PC can. A VPN or firewall is usually in the way.
- **"Podman says it is running but does not answer"**: this can happen after sleep. Use the **Restart Podman** button.
- **Port 9000 is taken**: start it with `wharfkey --port 9001`.
- Anything else: the log is `wharfkey.log` in your data folder. [Open an issue](https://github.com/jahmed-cloud/wharfkey/issues) with the message, but leave out passwords.

## Work on it

```sh
cargo test   # the program, in src
npm test     # the page, in public
```

GitHub tests every change, builds the programs for all systems, and tries out the packages. The page is plain JavaScript that is built into the program.

## Licence

[MIT](LICENSE). You may use, change and share it, as long as the copyright notice stays with it. It comes without any warranty.
