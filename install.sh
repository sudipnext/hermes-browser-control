#!/usr/bin/env bash
# hermes-browser-control installer for Linux and macOS.
#
#   curl -fsSL https://github.com/sudipnext/hermes-browser-control/releases/latest/download/install.sh | bash
#   curl -fsSL .../install.sh | bash -s -- --version v0.3.0 --yes
#
# Downloads the release tarball, checks it against SHA256SUMS, unpacks it into
# ${XDG_DATA_HOME:-~/.local/share}/hermes-browser-control/<version> (with a
# `current` symlink and the unpacked extension in .../extension), registers the
# native messaging host with every Chrome, Chromium, Brave and Edge it finds,
# registers the MCP server with Hermes, and prints the steps to load the
# extension. With Firefox, it also registers the host for Firefox and opens the
# release's signed add-on (.xpi), so installing it is one click on "Add".
# Running it again updates or repairs the install, and says how to reload.
#
# An install from before the rename (hermes-chrome-control) is migrated: once
# the new install is in place, its host manifests, command and install
# directory are removed (the directory becomes a link to the new one, so the
# Chrome extension loaded from it keeps working), and its Hermes entry
# `chrome-control` is replaced by `browser-control`.
#
# Options:
#   --version vX.Y.Z  install that release (default: the latest)
#   --tarball FILE    install a local release tarball (from `npm run release`)
#   --no-hermes       don't run `hermes mcp add`; print the config instead
#   --no-open         don't open chrome://extensions or the Firefox add-on at the end
#   -y, --yes         don't ask before installing
#   -h, --help        show this help
#
# Run from an unpacked release tarball, it installs those files.
#
# Environment:
#   NODE     node binary to use (default: node on PATH, else Hermes's bundled node)
#   GH_TOKEN fallback when the release can't be downloaded anonymously: uses
#            `gh release download` (needs the gh CLI)
#   HERMES_BROWSER_CONTROL_RELEASE_URL  base URL for the release assets
#            (default https://github.com/sudipnext/hermes-browser-control/releases;
#            HERMES_CHROME_CONTROL_RELEASE_URL is read too)
#
# Written for bash 3.2 (macOS /bin/bash): no mapfile, no associative arrays.
set -euo pipefail

REPO="sudipnext/hermes-browser-control"
HOST_NAME="com.sudipnext.hermes_browser_control"
EXTENSION_ID="dempbkmlkdjninmhjbdmbjpclfegjkaf"
GECKO_ID="hermes-chrome-control@sudipnext.github.io"
HERMES_SERVER_NAME="browser-control"
# Names from before the rename to Hermes Browser Control (0.2.x and older).
LEGACY_NAME="hermes-chrome-control"
LEGACY_HOST_NAME="com.sudipnext.hermes_chrome_control"
LEGACY_SERVER_NAME="chrome-control"
MIN_NODE_MAJOR=20

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# HCC_TEST_OS lets the tests exercise the macOS paths on Linux.
os_name() { printf '%s' "${HCC_TEST_OS:-$(uname -s)}"; }

# One line per supported browser: name<TAB>user data dir<TAB>':'-separated
# binaries (Linux) or app bundles (macOS) that mean it is installed.
# Keep in sync with browserDirs() in mcp-server/src/doctor.ts and uninstall.sh.
browser_list() {
  local base
  case "$(os_name)" in
    Darwin)
      base="$HOME/Library/Application Support"
      printf '%s\t%s\t%s\n' \
        "Google Chrome" "$base/Google/Chrome" "/Applications/Google Chrome.app:$HOME/Applications/Google Chrome.app" \
        "Chromium" "$base/Chromium" "/Applications/Chromium.app:$HOME/Applications/Chromium.app" \
        "Brave" "$base/BraveSoftware/Brave-Browser" "/Applications/Brave Browser.app:$HOME/Applications/Brave Browser.app" \
        "Microsoft Edge" "$base/Microsoft Edge" "/Applications/Microsoft Edge.app:$HOME/Applications/Microsoft Edge.app"
      ;;
    *)
      base="${XDG_CONFIG_HOME:-$HOME/.config}"
      printf '%s\t%s\t%s\n' \
        "Google Chrome" "$base/google-chrome" "google-chrome:google-chrome-stable" \
        "Chromium" "$base/chromium" "chromium:chromium-browser" \
        "Brave" "$base/BraveSoftware/Brave-Browser" "brave-browser:brave" \
        "Microsoft Edge" "$base/microsoft-edge" "microsoft-edge:microsoft-edge-stable"
      ;;
  esac
}

# Where Firefox looks for native messaging host manifests (per user).
# Keep in sync with firefoxHostsDir() in mcp-server/src/doctor.ts and uninstall.sh.
firefox_hosts_dir() {
  case "$(os_name)" in
    Darwin) printf '%s' "$HOME/Library/Application Support/Mozilla/NativeMessagingHosts" ;;
    *) printf '%s' "$HOME/.mozilla/native-messaging-hosts" ;;
  esac
}

firefox_installed() {
  case "$(os_name)" in
    Darwin) browser_binary "/Applications/Firefox.app:$HOME/Applications/Firefox.app" >/dev/null ;;
    *) browser_binary "firefox:firefox-esr" >/dev/null ;;
  esac
}

# Prints the first installed binary or app bundle among the ':'-separated hints.
browser_binary() {
  local hints="$1" hint old_ifs="$IFS"
  IFS=':'
  for hint in $hints; do
    IFS="$old_ifs"
    if [[ "$hint" == /* ]]; then
      [[ -d "$hint" ]] && { printf '%s' "$hint"; return 0; }
    elif command -v "$hint" >/dev/null 2>&1; then
      command -v "$hint"
      return 0
    fi
  done
  IFS="$old_ifs"
  return 1
}

# "name<TAB>dir<TAB>binary" for browsers that are installed or have a profile.
detect_browsers() {
  local name dir hints bin
  while IFS=$'\t' read -r name dir hints; do
    bin="$(browser_binary "$hints" || true)"
    if [[ -d "$dir" || -n "$bin" ]]; then
      printf '%s\t%s\t%s\n' "$name" "$dir" "$bin"
    fi
  done < <(browser_list)
}

node_major() { "$1" -e 'process.stdout.write(process.versions.node.split(".")[0])' 2>/dev/null || echo 0; }

# The node to pin in the launchers: $NODE, node on PATH, else the newest
# ~/.hermes/tools/node-*/bin/node. Version managers' shims need their shell
# setup, which Chrome doesn't run, so resolve those to the real binary.
find_node() {
  local candidates="" cand found=""
  if [[ -n "${NODE:-}" ]]; then
    [[ -x "$NODE" ]] || die "NODE=$NODE is not an executable"
    candidates="$NODE"
  else
    cand="$(command -v node 2>/dev/null || true)"
    [[ -n "$cand" ]] && candidates="$cand"
    cand="$(newest_hermes_node || true)"
    [[ -n "$cand" ]] && candidates="$candidates"$'\n'"$cand"
  fi
  while IFS= read -r cand; do
    [[ -n "$cand" && -x "$cand" ]] || continue
    if [[ "$(node_major "$cand")" -ge $MIN_NODE_MAJOR ]]; then
      found="$cand"
      break
    fi
    warn "$cand is older than Node $MIN_NODE_MAJOR; skipping it"
  done <<<"$candidates"
  if [[ -z "$found" ]]; then
    die "Node.js $MIN_NODE_MAJOR or newer is required and none was found.
Install it (https://nodejs.org, or your package manager), or point NODE=/path/to/node at one, then run this again."
  fi
  case "$found" in
    */shims/* | */.volta/* | */.asdf/*) found="$("$found" -p 'process.execPath')" ;;
  esac
  printf '%s' "$found"
}

newest_hermes_node() {
  local f
  for f in "$HOME"/.hermes/tools/node-*/bin/node; do
    [[ -x "$f" ]] || continue
    # "node-v22.1.0-linux-x64" or "node-22.1.0-..." -> "22.1.0 <path>"
    printf '%s %s\n' "$(printf '%s' "$f" | sed -E 's#.*/node-v?([0-9]+\.[0-9]+\.[0-9]+).*#\1#')" "$f"
  done | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 | cut -d' ' -f2-
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    die "curl or wget is required to download the release"
  fi
}

json_escape() {
  local s="${1//\\/\\\\}"
  printf '%s' "${s//\"/\\\"}"
}

yaml_quote() {
  local s="${1//\\/\\\\}"
  printf '"%s"' "${s//\"/\\\"}"
}

# The SHA256SUMS line of the release tarball: "<sha256> <file name>".
# Releases before the rename name it hermes-chrome-control-<version>.tar.gz.
tarball_line() {
  awk '{ name = $2; sub(/^\*/, "", name) }
       name ~ /^hermes-(browser|chrome)-control-[0-9][^\/]*\.tar\.gz$/ { print $1, name; exit }' "$1"
}

# The base URL of a release's assets: <releases>/download/<tag>, or
# <releases>/latest/download without a tag.
release_url() {
  local base="${HERMES_BROWSER_CONTROL_RELEASE_URL:-${HERMES_CHROME_CONTROL_RELEASE_URL:-https://github.com/$REPO/releases}}"
  if [[ -n "$1" ]]; then printf '%s/download/%s' "$base" "$1"; else printf '%s/latest/download' "$base"; fi
}

# Whether the SHA256SUMS file $1 lists the asset $2.
sums_list() {
  [[ -f "$1" ]] && awk -v n="$2" '{ f = $2; sub(/^\*/, "", f) } f == n { found = 1 } END { exit !found }' "$1"
}

# Downloads SHA256SUMS and the tarball into $1; prints the tarball path.
download_release() {
  local dir="$1" tag="$2" url line sum name
  url="$(release_url "$tag")"
  if fetch "$url/SHA256SUMS" "$dir/SHA256SUMS" 2>/dev/null; then
    line="$(tarball_line "$dir/SHA256SUMS")"
    [[ -n "$line" ]] || die "no hermes-browser-control tarball listed in $url/SHA256SUMS"
    name="${line#* }"
    say "Downloading $name ..." >&2
    fetch "$url/$name" "$dir/$name" || die "download failed: $url/$name"
  elif command -v gh >/dev/null 2>&1; then
    # Not anonymously downloadable (a private repo, say): try the gh CLI,
    # which uses GH_TOKEN or the gh login.
    say "Anonymous download failed; trying gh release download ..." >&2
    # shellcheck disable=SC2086
    gh release download ${tag:+"$tag"} -R "$REPO" -D "$dir" --clobber \
      -p SHA256SUMS -p 'hermes-browser-control-*.tar.gz' -p "$LEGACY_NAME-*.tar.gz" >&2 ||
      die "could not download the release (gh release download failed)"
    line="$(tarball_line "$dir/SHA256SUMS")"
    [[ -n "$line" ]] || die "no hermes-browser-control tarball listed in SHA256SUMS"
    name="${line#* }"
  else
    die "could not download $url/SHA256SUMS
If the repository is private, install the gh CLI and set GH_TOKEN (or run gh auth login)."
  fi
  sum="${line%% *}"
  [[ "$(sha256_of "$dir/$name")" == "$sum" ]] || die "checksum mismatch for $name: the download is corrupt or was tampered with"
  say "Checksum OK ($name)" >&2
  printf '%s' "$dir/$name"
}

confirm() {
  local answer
  [[ $assume_yes -eq 1 ]] && return 0
  # Piped into bash, stdin is the script: ask on the terminal instead.
  if (exec </dev/tty) 2>/dev/null; then
    printf '%s [Y/n] ' "$1" >/dev/tty
    read -r answer </dev/tty || answer=""
    case "$answer" in [nN]*) return 1 ;; esac
  fi
  return 0
}

print_hermes_config() {
  cat <<EOF
Add this to ~/.hermes/config.yaml (or \$HERMES_HOME/config.yaml), then start a new
Hermes session (or run /reload mcp):

mcp_servers:
  $HERMES_SERVER_NAME:
    command: $(yaml_quote "$node_bin")
    args: [$(yaml_quote "$mcp_entry")]

or run: hermes mcp add $HERMES_SERVER_NAME --command $(yaml_quote "$node_bin") --args $(yaml_quote "$mcp_entry")
EOF
}

register_hermes() {
  if [[ $no_hermes -eq 1 ]]; then
    say ""
    print_hermes_config
    legacy_hermes_note
    return 0
  fi
  if ! command -v hermes >/dev/null 2>&1; then
    say ""
    say "Hermes (the hermes command) is not on PATH, so the MCP server was not registered."
    print_hermes_config
    legacy_hermes_note
    return 0
  fi
  say "Registering the MCP server with Hermes (hermes mcp add $HERMES_SERVER_NAME) ..."
  # `hermes mcp add` asks to overwrite an existing entry and to enable the
  # tools; answer yes to both.
  if { yes y 2>/dev/null || true; } | hermes mcp add "$HERMES_SERVER_NAME" --command "$node_bin" --args "$mcp_entry" >/dev/null 2>&1; then
    say "Registered '$HERMES_SERVER_NAME' with Hermes."
  else
    warn "hermes mcp add failed; add the server by hand:"
    print_hermes_config
  fi
  # The entry an install from before the rename added: Hermes would start
  # the server twice.
  if [[ $legacy_found -eq 1 ]]; then
    if { yes y 2>/dev/null || true; } | hermes mcp remove "$LEGACY_SERVER_NAME" >/dev/null 2>&1; then
      say "Removed the old '$LEGACY_SERVER_NAME' entry from Hermes."
    else
      warn "hermes mcp remove $LEGACY_SERVER_NAME failed; remove that entry from ~/.hermes/config.yaml by hand if it is there"
    fi
  fi
}

# Hermes isn't changed (--no-hermes, or no hermes on PATH): say what to drop.
legacy_hermes_note() {
  [[ $legacy_found -eq 1 ]] || return 0
  say ""
  say "Also remove the old '$LEGACY_SERVER_NAME' entry under mcp_servers (or run: hermes mcp remove $LEGACY_SERVER_NAME);"
  say "it is the same server under its name from before the rename."
}

# After the new install is in place, takes over what an install from before
# the rename set up. Its host manifests stay registered under the old host
# name, but now start the new launcher: an add-on still on 0.2.x only knows
# the old name, and Firefox add-on updates (and reloading an unpacked Chrome
# extension) come later. The launchers scripts/install.sh put next to them, its
# log directory and its install directory go. The directory becomes a link to
# the new one: Chrome remembers the folder an unpacked extension was loaded
# from, so <old dir>/extension keeps loading.
migrate_legacy() {
  local legacy_root="$1" state_dir manifest dir launcher
  launcher="$root/bin/hermes-browser-control-host"
  while IFS= read -r manifest; do
    [[ -n "$manifest" && -f "$manifest" ]] || continue
    if keep_legacy_manifest "$manifest" "$launcher"; then
      printf '%s\n' "$manifest" >>"$root/manifests.txt"
      say "Kept the old host name working for 0.2.x add-ons: $manifest"
    fi
    dir="$(dirname "$manifest")"
    # The launcher a development install wrote next to it, once no manifest uses it.
    if [[ -f "$dir/$LEGACY_NAME-host" ]] && grep -q "$LEGACY_NAME" "$dir/$LEGACY_NAME-host" &&
      ! grep -qF "$dir/$LEGACY_NAME-host" "$dir"/*.json 2>/dev/null; then
      rm -f "$dir/$LEGACY_NAME-host"
    fi
  done < <(legacy_manifests "$legacy_root")
  if [[ -d "$legacy_root" && ! -L "$legacy_root" ]]; then
    rm -rf "$legacy_root"
    ln -s "$root" "$legacy_root"
    say "Removed the old install in $legacy_root (now a link to $root, so Chrome still finds the extension there)"
  fi
  state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/$LEGACY_NAME"
  if [[ -d "$state_dir" && ! -L "$state_dir" ]]; then
    rm -rf "$state_dir"
  fi
}

# Points a host manifest from before the rename at the new launcher. Its
# name and its allowed_origins (Chrome) or allowed_extensions (Firefox) stay,
# so the 0.2.x extension still finds a host. Fails, leaving the file alone,
# when it isn't a manifest for the old host name.
keep_legacy_manifest() {
  "$node_bin" -e '
    const fs = require("fs");
    const [file, name, path] = process.argv.slice(1);
    let m;
    try {
      m = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      process.stderr.write(`warning: ${file} is not valid JSON; leaving it alone\n`);
      process.exit(1);
    }
    if (!m || m.name !== name) process.exit(1);
    m.path = path;
    m.type = "stdio";
    fs.writeFileSync(`${file}.new`, `${JSON.stringify(m, null, 2)}\n`);
    fs.renameSync(`${file}.new`, file);
  ' "$1" "$LEGACY_HOST_NAME" "$2"
}

# Host manifests under the old host name: every default location plus the
# ones the old install recorded.
legacy_manifests() {
  {
    browser_list | cut -f2 | sed "s|\$|/NativeMessagingHosts/$LEGACY_HOST_NAME.json|"
    printf '%s\n' "$(firefox_hosts_dir)/$LEGACY_HOST_NAME.json"
    if [[ -f "$1/manifests.txt" ]]; then cat "$1/manifests.txt"; fi
  } | awk 'NF && !seen[$0]++'
}

# Opens the signed add-on in Firefox, which asks "Add Browser Control for Hermes Agent?".
open_firefox_addon() {
  local url="$1" bin
  [[ $no_open -eq 0 ]] || return 0
  case "$(os_name)" in
    Darwin)
      bin="$(browser_binary "/Applications/Firefox.app:$HOME/Applications/Firefox.app" || true)"
      [[ -n "$bin" ]] || return 0
      open -a "$bin" "$url" >/dev/null 2>&1 || true
      ;;
    *)
      [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]] || return 0
      bin="$(browser_binary "firefox:firefox-esr" || true)"
      [[ -n "$bin" ]] || return 0
      # A running Firefox (the snap too) opens it in a new tab.
      nohup "$bin" "$url" >/dev/null 2>&1 &
      ;;
  esac
}

open_extensions_page() {
  local bin="$1"
  [[ $no_open -eq 0 && -n "$bin" ]] || return 0
  case "$(os_name)" in
    Darwin) open -a "$bin" "chrome://extensions" >/dev/null 2>&1 || true ;;
    *)
      [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]] || return 0
      nohup "$bin" "chrome://extensions" >/dev/null 2>&1 &
      ;;
  esac
}

main() {
  local version_arg="" tarball="" tag="" script_dir="" payload="" version
  # Global: the EXIT trap runs after main returns.
  tmp=""
  no_hermes=0
  no_open=0
  assume_yes=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)
        [[ $# -ge 2 ]] || die "--version needs a value, e.g. --version v0.3.0"
        version_arg="$2"
        shift 2
        ;;
      --version=*) version_arg="${1#*=}"; shift ;;
      --tarball)
        [[ $# -ge 2 ]] || die "--tarball needs a file"
        tarball="$2"
        shift 2
        ;;
      --tarball=*) tarball="${1#*=}"; shift ;;
      --no-hermes) no_hermes=1; shift ;;
      --no-open) no_open=1; shift ;;
      -y | --yes) assume_yes=1; shift ;;
      -h | --help)
        sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]:-}" 2>/dev/null | sed -e '$d' -e 's/^# \{0,1\}//' ||
          say "See https://github.com/$REPO#install"
        exit 0
        ;;
      *) die "unknown option: $1 (see --help)" ;;
    esac
  done

  case "$(os_name)" in
    Linux | Darwin) ;;
    *) die "$(os_name) is not supported yet; hermes-browser-control installs on Linux and macOS." ;;
  esac
  [[ -n "${HOME:-}" ]] || die "HOME is not set"

  if [[ -n "$version_arg" ]]; then
    tag="v${version_arg#v}"
  fi

  # Run from an unpacked release tarball: install the files next to this script.
  if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    if [[ -z "$tarball" && -f "$script_dir/VERSION" && -f "$script_dir/mcp-server.js" && -d "$script_dir/extension" ]]; then
      payload="$script_dir"
    fi
  fi

  node_bin="$(find_node)"
  local data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
  root="$data_home/hermes-browser-control"
  mcp_entry="$root/current/mcp-server.js"
  # An install from before the rename, migrated once this one is in place.
  local legacy_root="$data_home/$LEGACY_NAME"
  legacy_found=0
  if [[ -d "$legacy_root" && ! -L "$legacy_root" ]]; then
    legacy_found=1
  fi

  local browsers
  browsers="$(detect_browsers)"

  say "hermes-browser-control installer"
  say "  install dir: $root"
  say "  node:        $node_bin"
  if [[ -n "$browsers" ]]; then
    say "  browsers:    $(printf '%s\n' "$browsers" | cut -f1 | paste -sd, - | sed 's/,/, /g')"
  fi
  confirm "Install?" || die "cancelled"

  mkdir -p "$root"
  tmp="$(mktemp -d "$root/.tmp.XXXXXX")"
  trap 'rm -rf "${tmp:-}"' EXIT

  # 1. Get the release files into $tmp/pkg.
  if [[ -n "$payload" ]]; then
    cp -R "$payload" "$tmp/pkg"
  else
    if [[ -z "$tarball" ]]; then
      tarball="$(download_release "$tmp" "$tag")"
    else
      [[ -f "$tarball" ]] || die "no such file: $tarball"
      # Verify a local tarball too when its SHA256SUMS sits next to it.
      local sums line
      sums="$(dirname "$tarball")/SHA256SUMS"
      if [[ -f "$sums" ]]; then
        line="$(awk -v n="$(basename "$tarball")" '{ f = $2; sub(/^\*/, "", f) } f == n { print $1 }' "$sums")"
        if [[ -n "$line" && "$(sha256_of "$tarball")" != "$line" ]]; then
          die "checksum mismatch for $tarball (per $sums)"
        fi
      fi
    fi
    mkdir -p "$tmp/unpack"
    tar -xzf "$tarball" -C "$tmp/unpack"
    local top
    # sed, not head: head exits after one line, and a writer still printing
    # gets SIGPIPE, which pipefail + set -e turn into exit 141.
    top="$(find "$tmp/unpack" -mindepth 1 -maxdepth 1 -type d | sed -n 1p)"
    [[ -n "$top" ]] || die "$tarball has no top-level directory"
    mv "$top" "$tmp/pkg"
  fi
  local f
  for f in VERSION native-host.js mcp-server.js extension/manifest.json; do
    [[ -e "$tmp/pkg/$f" ]] || die "the release is missing $f"
  done
  version="$(tr -d '[:space:]' <"$tmp/pkg/VERSION")"
  [[ -n "$version" && "$version" != */* ]] || die "bad VERSION in the release"
  if [[ -n "$tag" && "v$version" != "$tag" ]]; then
    die "asked for $tag but the release contains $version"
  fi
  # What was installed before: browsers keep running it until it's reloaded.
  local previous=""
  if [[ -f "$root/current/VERSION" ]]; then
    previous="$(tr -d '[:space:]' <"$root/current/VERSION")"
  elif [[ $legacy_found -eq 1 && -f "$legacy_root/current/VERSION" ]]; then
    previous="$(tr -d '[:space:]' <"$legacy_root/current/VERSION")"
  fi
  # The signed Firefox add-on, when the release has one (SHA256SUMS lists it).
  # GitHub serves .xpi assets as application/x-xpinstall, so opening the URL
  # in Firefox brings up its "Add" prompt.
  local xpi_name="hermes-browser-control-firefox-$version.xpi" xpi_url="" sums_file=""
  if [[ -f "$tmp/SHA256SUMS" ]]; then
    sums_file="$tmp/SHA256SUMS"
  elif [[ -n "$tarball" && -f "$(dirname "$tarball")/SHA256SUMS" ]]; then
    sums_file="$(dirname "$tarball")/SHA256SUMS"
  fi
  # Releases before the rename name it hermes-chrome-control-firefox-<version>.xpi.
  if [[ -n "$sums_file" ]] && ! sums_list "$sums_file" "$xpi_name" && sums_list "$sums_file" "$LEGACY_NAME-firefox-$version.xpi"; then
    xpi_name="$LEGACY_NAME-firefox-$version.xpi"
  fi
  if [[ -n "$sums_file" ]] && sums_list "$sums_file" "$xpi_name"; then
    xpi_url="$(release_url "v$version")/$xpi_name"
  fi

  # 2. Unpack into <root>/<version>, point `current` at it, drop older versions.
  rm -rf "${root:?}/$version"
  mv "$tmp/pkg" "$root/$version"
  ln -sfn "$version" "$root/current"
  local d
  for d in "$root"/*/; do
    d="${d%/}"
    [[ -L "$d" || "$(basename "$d")" == "$version" ]] && continue
    # Only directories that are release versions.
    [[ -f "$d/VERSION" ]] && rm -rf "$d"
  done

  # The extension lives at a fixed path: Chrome remembers the folder you
  # loaded (with symlinks resolved), so updates replace its contents in place.
  rm -rf "$root/extension.new"
  cp -R "$root/$version/extension" "$root/extension.new"
  rm -rf "$root/extension"
  mv "$root/extension.new" "$root/extension"
  # The Firefox build, next to it (releases from 0.2.0 on).
  rm -rf "$root/extension-firefox"
  if [[ -d "$root/$version/extension-firefox" ]]; then
    cp -R "$root/$version/extension-firefox" "$root/extension-firefox"
  fi

  # 3. Launchers. Chrome and Hermes start them without a login shell's PATH,
  # so they pin the node binary.
  mkdir -p "$root/bin"
  cat >"$root/bin/hermes-browser-control-host" <<EOF
#!/bin/sh
# Written by hermes-browser-control install.sh: the native messaging host Chrome starts.
exec "$node_bin" "$root/current/native-host.js" "\$@"
EOF
  cat >"$root/bin/hermes-browser-control" <<EOF
#!/bin/sh
# Written by hermes-browser-control install.sh: \`hermes-browser-control doctor\`.
exec "$node_bin" "$root/current/mcp-server.js" "\$@"
EOF
  chmod 755 "$root/bin/hermes-browser-control-host" "$root/bin/hermes-browser-control"

  local user_bin="$HOME/.local/bin"
  mkdir -p "$user_bin"
  # hermes-chrome-control: the command's name before the rename, kept as an alias.
  local cmd
  for cmd in hermes-browser-control "$LEGACY_NAME"; do
    if [[ -L "$user_bin/$cmd" || ! -e "$user_bin/$cmd" ]]; then
      ln -sfn "$root/bin/hermes-browser-control" "$user_bin/$cmd"
    else
      warn "$user_bin/$cmd exists and isn't ours; leaving it alone"
    fi
  done

  # 4. Native messaging host manifests.
  if [[ -z "$browsers" ]]; then
    warn "found no Chrome, Chromium, Brave or Edge; registering for Google Chrome anyway"
    # sed, not head (see above): browser_list writes one line per write(2).
    browsers="$(browser_list | sed -n 1p | cut -f1,2)"
  fi
  local name dir bin first_bin="" manifest kept_legacy=""
  # Manifests under the old host name an earlier run kept (see migrate_legacy):
  # still recorded, so uninstall.sh finds them.
  if [[ -f "$root/manifests.txt" ]]; then
    kept_legacy="$(grep -F "/$LEGACY_HOST_NAME.json" "$root/manifests.txt" || true)"
  fi
  : >"$root/manifests.txt"
  while IFS=$'\t' read -r name dir bin; do
    mkdir -p "$dir/NativeMessagingHosts"
    manifest="$dir/NativeMessagingHosts/$HOST_NAME.json"
    cat >"$manifest" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Hermes Browser Control native messaging host",
  "path": "$(json_escape "$root/bin/hermes-browser-control-host")",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXTENSION_ID/"]
}
EOF
    printf '%s\n' "$manifest" >>"$root/manifests.txt"
    say "Registered the native host for $name: $manifest"
    [[ -z "$first_bin" && -n "$bin" ]] && first_bin="$bin"
  done <<<"$browsers"

  # Firefox reads host manifests from one per-user directory (allowed_extensions
  # instead of allowed_origins). The snap Firefox reads the same directory
  # through the WebExtensions portal and runs the host outside the sandbox.
  local ff_dir ff_found=0
  ff_dir="$(firefox_hosts_dir)"
  if firefox_installed || [[ -d "$(dirname "$ff_dir")" ]]; then
    ff_found=1
    mkdir -p "$ff_dir"
    manifest="$ff_dir/$HOST_NAME.json"
    cat >"$manifest" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Hermes Browser Control native messaging host",
  "path": "$(json_escape "$root/bin/hermes-browser-control-host")",
  "type": "stdio",
  "allowed_extensions": ["$GECKO_ID"]
}
EOF
    printf '%s\n' "$manifest" >>"$root/manifests.txt"
    say "Registered the native host for Firefox: $manifest"
  fi
  while IFS= read -r manifest; do
    if [[ -n "$manifest" && -f "$manifest" ]]; then printf '%s\n' "$manifest" >>"$root/manifests.txt"; fi
  done <<<"$kept_legacy"

  # 5. Take over the install from before the rename, now that this one is in place.
  if [[ $legacy_found -eq 1 ]]; then
    migrate_legacy "$legacy_root"
  fi

  # 6. Hermes.
  register_hermes

  # 7. What the user does in the browsers.
  local open_xpi=0
  if [[ -n "$previous" ]]; then
    say ""
    if [[ "$previous" == "$version" ]]; then
      say "hermes-browser-control $version was already installed; its files and registrations are repaired."
    else
      say "Updated $previous -> $version."
    fi
    say "Open chrome://extensions and click Reload on the Hermes card (or restart Chrome)."
    say "(Not in Chrome yet? \"Load unpacked\" this folder: $root/extension)"
  else
    cat <<EOF

hermes-browser-control $version is installed. One more step, in Chrome:

  1. Open chrome://extensions
  2. Turn on "Developer mode" (switch at the top right).
  3. Click "Load unpacked" and choose this folder:

       $root/extension

     (In the folder picker, press Ctrl+L, or Cmd+Shift+G on macOS, and paste the path.)

The extension card must show ID $EXTENSION_ID.
Then ask Hermes: "open presenton.ai in Chrome and take a screenshot".
EOF
  fi
  if [[ $ff_found -eq 1 && -n "$xpi_url" ]]; then
    case "$previous" in
      "" | 0.0.* | 0.1.*)
        # Releases before 0.2.0 had no signed add-on: offer it now.
        open_xpi=1
        cat <<EOF

Firefox (139 or newer): click "Add" when Firefox asks to add Hermes Control
for Firefox. If it doesn't ask, open this link in Firefox:

  $xpi_url
EOF
        ;;
      *)
        cat <<EOF

Firefox updates the add-on by itself (about:addons -> gear menu -> Check for
Updates does it now). Not added yet? Open this link in Firefox:

  $xpi_url
EOF
        ;;
    esac
  elif [[ $ff_found -eq 1 && -d "$root/extension-firefox" ]]; then
    cat <<EOF

Firefox (139 or newer): this release has no signed add-on. To try this build,
open about:debugging#/runtime/this-firefox, click "Load Temporary Add-on" and
pick $root/extension-firefox/manifest.json (it stays until Firefox restarts).
EOF
  fi
  if [[ $ff_found -eq 1 && $legacy_found -eq 1 ]]; then
    cat <<EOF

The Firefox add-on from before the rename keeps connecting through the host's
old name until it updates to this release by itself (about:addons -> gear
menu -> Check for Updates does it now).
EOF
  fi
  say ""
  say "Check the setup: hermes-browser-control doctor"
  case ":$PATH:" in
    *":$user_bin:"*) ;;
    *) say "  ($user_bin is not on your PATH; run $user_bin/hermes-browser-control doctor)" ;;
  esac
  open_extensions_page "$first_bin"
  [[ $open_xpi -eq 0 ]] || open_firefox_addon "$xpi_url"
}

main "$@"
