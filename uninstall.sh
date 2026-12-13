#!/usr/bin/env bash
# hermes-browser-control uninstaller for Linux and macOS.
#
#   curl -fsSL https://github.com/sudipnext/hermes-browser-control/releases/latest/download/uninstall.sh | bash
#   ~/.local/share/hermes-browser-control/current/uninstall.sh
#
# Removes what install.sh set up: the native host manifests (every supported
# browser), the install directory, the hermes-browser-control command, and the
# Hermes MCP entry (`hermes mcp remove browser-control`). What an install from
# before the rename (hermes-chrome-control) left goes too, including the host
# manifests under the old name that install.sh keeps for 0.2.x add-ons. The extension itself
# is removed in Chrome: chrome://extensions -> Hermes Browser Control -> Remove.
#
# Options:
#   --no-hermes  leave the Hermes MCP entry alone
#   -y, --yes    don't ask first
#   -h, --help   show this help
set -euo pipefail

HOST_NAME="com.sudipnext.hermes_browser_control"
HERMES_SERVER_NAME="browser-control"
# Names from before the rename to Hermes Browser Control (0.2.x and older).
LEGACY_NAME="hermes-chrome-control"
LEGACY_HOST_NAME="com.sudipnext.hermes_chrome_control"
LEGACY_SERVER_NAME="chrome-control"

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

os_name() { printf '%s' "${HCC_TEST_OS:-$(uname -s)}"; }

# User data directories of the supported browsers. Keep in sync with install.sh.
browser_dirs() {
  local base
  case "$(os_name)" in
    Darwin)
      base="$HOME/Library/Application Support"
      printf '%s\n' "$base/Google/Chrome" "$base/Chromium" "$base/BraveSoftware/Brave-Browser" "$base/Microsoft Edge"
      ;;
    *)
      base="${XDG_CONFIG_HOME:-$HOME/.config}"
      printf '%s\n' "$base/google-chrome" "$base/chromium" "$base/BraveSoftware/Brave-Browser" "$base/microsoft-edge"
      ;;
  esac
}

no_hermes=0
assume_yes=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-hermes) no_hermes=1; shift ;;
    -y | --yes) assume_yes=1; shift ;;
    -h | --help) sed -n '2,16p' "${BASH_SOURCE[0]:-}" 2>/dev/null | sed 's/^# \{0,1\}//' || true; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[[ -n "${HOME:-}" ]] || die "HOME is not set"
root="${XDG_DATA_HOME:-$HOME/.local/share}/hermes-browser-control"
legacy_root="${XDG_DATA_HOME:-$HOME/.local/share}/$LEGACY_NAME"

if [[ $assume_yes -eq 0 ]] && (exec </dev/tty) 2>/dev/null; then
  printf 'Uninstall hermes-browser-control from %s? [Y/n] ' "$root" >/dev/tty
  read -r answer </dev/tty || answer=""
  case "$answer" in [nN]*) die "cancelled" ;; esac
fi

# Manifests: the ones install.sh recorded plus every default location
# (Firefox's: keep in sync with firefox_hosts_dir in install.sh).
case "$(os_name)" in
  Darwin) firefox_dir="$HOME/Library/Application Support/Mozilla/NativeMessagingHosts" ;;
  *) firefox_dir="$HOME/.mozilla/native-messaging-hosts" ;;
esac
manifests=""
for name in "$HOST_NAME" "$LEGACY_HOST_NAME"; do
  manifests="$manifests$(browser_dirs | sed "s|\$|/NativeMessagingHosts/$name.json|")"$'\n'"$firefox_dir/$name.json"$'\n'
done
for dir in "$root" "$legacy_root"; do
  if [[ -f "$dir/manifests.txt" ]]; then
    manifests="$manifests$(cat "$dir/manifests.txt")"$'\n'
  fi
done
while IFS= read -r manifest; do
  [[ -n "$manifest" && -f "$manifest" ]] || continue
  rm -f "$manifest"
  say "Removed $manifest"
  dir="$(dirname "$manifest")"
  # The launcher a development install (scripts/install.sh) wrote next to it.
  for launcher in hermes-browser-control-host "$LEGACY_NAME-host"; do
    if [[ -f "$dir/$launcher" ]] && grep -q "hermes-.*-control" "$dir/$launcher"; then
      rm -f "$dir/$launcher"
    fi
  done
  rmdir "$dir" 2>/dev/null || true
done < <(printf '%s' "$manifests" | awk 'NF && !seen[$0]++')

if [[ $no_hermes -eq 0 ]]; then
  if command -v hermes >/dev/null 2>&1; then
    if { yes y 2>/dev/null || true; } | hermes mcp remove "$HERMES_SERVER_NAME" >/dev/null 2>&1; then
      say "Removed '$HERMES_SERVER_NAME' from Hermes"
    else
      warn "hermes mcp remove $HERMES_SERVER_NAME failed (maybe it wasn't registered)"
    fi
    # An install from before the rename that was never upgraded.
    if [[ -d "$legacy_root" && ! -L "$legacy_root" ]]; then
      if { yes y 2>/dev/null || true; } | hermes mcp remove "$LEGACY_SERVER_NAME" >/dev/null 2>&1; then
        say "Removed '$LEGACY_SERVER_NAME' from Hermes"
      fi
    fi
  else
    say "hermes is not on PATH: remove the '$HERMES_SERVER_NAME' entry under mcp_servers in ~/.hermes/config.yaml yourself."
  fi
fi

for link in "$HOME/.local/bin/hermes-browser-control" "$HOME/.local/bin/$LEGACY_NAME"; do
  if [[ -L "$link" ]]; then
    case "$(readlink "$link")" in
      "$root"/* | "$legacy_root"/*) rm -f "$link" && say "Removed $link" ;;
    esac
  fi
done

# The old install directory is a link to the new one after an upgrade.
if [[ -L "$legacy_root" ]]; then
  rm -f "$legacy_root"
elif [[ -d "$legacy_root" ]]; then
  rm -rf "$legacy_root"
  say "Removed $legacy_root"
fi
if [[ -d "$root" ]]; then
  rm -rf "$root"
  say "Removed $root"
fi

cat <<EOF

hermes-browser-control is uninstalled. Two things are left for you:
  - In Chrome: chrome://extensions -> Hermes Browser Control -> Remove.
    In Firefox: about:addons -> Browser Control for Hermes Agent -> Remove (if you added it).
  - Optional: the host log in ${XDG_STATE_HOME:-$HOME/.local/state}/hermes-browser-control/.
EOF
