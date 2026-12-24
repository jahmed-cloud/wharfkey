#!/bin/sh
# Installs Wharfkey on this machine, and lets the Wharfkey that made the code manage its containers.
#   curl -fsSL https://github.com/jahmed-cloud/wharfkey/releases/latest/download/install-agent.sh | sudo sh -s -- <code>
# Get the code in your own Wharfkey: Machines, Add a machine.
# Without sudo it is installed for you only, which is what rootless Podman needs.
set -eu

say() { printf '%s\n' "$*"; }
fail() { say "$*" >&2; exit 1; }

code=${1:-}
case $code in wkp1-*) ;; *) fail "The code is missing. Copy the whole command from Wharfkey: Machines, Add a machine." ;; esac
case "$(uname -s) $(uname -m)" in
  'Linux x86_64' | 'Linux amd64') file=wharfkey-linux-x64 ;;
  'Linux aarch64' | 'Linux arm64') file=wharfkey-linux-arm64 ;;
  'Darwin arm64') file=wharfkey-macos-arm64 ;;
  'Darwin x86_64') file=wharfkey-macos-x64 ;;
  *) fail "There is no ready-made Wharfkey for $(uname -s) $(uname -m)." ;;
esac
source=${WHARFKEY_SOURCE:-https://github.com/jahmed-cloud/wharfkey/releases/latest/download}
root=no
folder=$HOME/.local/bin
if [ "$(id -u)" = 0 ]; then root=yes; folder=/usr/local/bin; fi

fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
  else fail "This needs curl or wget."; fi
}
sum() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

mkdir -p "$folder"
new=$(mktemp "$folder/.wharfkey.XXXXXX")
sums=$(mktemp "$folder/.wharfkey.XXXXXX")
trap 'rm -f "$new" "$sums"' EXIT
say "Installing Wharfkey in $folder"
fetch "$source/$file" "$new" || fail "The download did not work."
fetch "$source/SHA256SUMS" "$sums" || fail "The download did not work."
wanted=$(grep " $file\$" "$sums" | cut -d ' ' -f 1)
[ -n "$wanted" ] && [ "$(sum "$new")" = "$wanted" ] || fail "The downloaded file is damaged. Nothing was installed."
chmod 755 "$new"
"$new" --version >/dev/null || fail "Wharfkey does not run on this system."
if [ -x "$folder/wharfkey" ]; then "$folder/wharfkey" agent stop >/dev/null 2>&1 || true; fi
mv -f "$new" "$folder/wharfkey"

# Only when a firewall is on, and only the one port of the agent.
if [ $root = yes ]; then
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
    ufw allow 9010/tcp >/dev/null && say "Opened TCP port 9010 in ufw."
  elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd -q --permanent --add-port=9010/tcp && firewall-cmd -q --reload && say "Opened TCP port 9010 in firewalld."
  fi
fi

"$folder/wharfkey" agent join "$code" --startup
command -v wharfkey >/dev/null 2>&1 || say "To use it in a terminal: $folder/wharfkey agent status"
