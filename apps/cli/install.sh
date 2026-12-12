#!/bin/sh
# Installs the `batzar` command line from the GitHub Releases of WeAreNendo/batzar, on macOS and Linux:
#
#   curl -fsSL https://batzar.io/install.sh | sh
#
# It needs curl or wget, and nothing signed in: one call to GitHub's API finds the newest release,
# then the archive and its checksum come over plain HTTPS.
#
# BATZAR_VERSION picks a version (default: the latest release of the CLI), with no call to the API.
# BATZAR_INSTALL_DIR picks the directory (default: ~/.local/bin).
# GITHUB_TOKEN, when set, authenticates the call to the API, which GitHub otherwise limits to 60 an
# hour for each address.
set -eu

# Everything runs from main, called on the last line, so that a download cut short runs nothing.
main() {
  repo="WeAreNendo/batzar"
  install_dir="${BATZAR_INSTALL_DIR:-$HOME/.local/bin}"

  fail() {
    echo "batzar install: $*" >&2
    exit 1
  }

  machine="$(uname -m)"
  # A shell under Rosetta reports x86_64 on Apple silicon, where the arm64 binary runs.
  if [ "$(uname -s)" = Darwin ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
    machine=arm64
  fi
  case "$(uname -s)-$machine" in
    Darwin-arm64) target="aarch64-apple-darwin" ;;
    Darwin-x86_64) target="x86_64-apple-darwin" ;;
    Linux-x86_64 | Linux-amd64) target="x86_64-unknown-linux-gnu" ;;
    Linux-aarch64 | Linux-arm64) target="aarch64-unknown-linux-gnu" ;;
    *) fail "no build for $(uname -s) on $(uname -m)." ;;
  esac

  if command -v curl >/dev/null 2>&1; then
    downloader=curl
  elif command -v wget >/dev/null 2>&1; then
    downloader=wget
    # BusyBox's wget reads no WGETRC, and would take the token only on its command line, which other
    # users of the machine can see: it calls the API without it.
    wget_reads_wgetrc=yes
    if wget --help 2>&1 | grep -q BusyBox; then
      wget_reads_wgetrc=no
      [ -z "${GITHUB_TOKEN:-}" ] ||
        echo "batzar install: this wget cannot send GITHUB_TOKEN safely, so the call to GitHub's API goes without it; install curl to use it." >&2
    fi
  else
    fail "needs curl or wget."
  fi

  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT INT TERM

  # Downloads $1 into $2 and prints the HTTP status, 000 when there was no answer. With $3 set to
  # "api", the request carries GITHUB_TOKEN when it is set. The token goes through standard input,
  # not the command line that other users of the machine can see, and never to a download.
  fetch() {
    if [ "$downloader" = curl ]; then
      if [ "${3:-}" = api ] && [ -n "${GITHUB_TOKEN:-}" ]; then
        printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_TOKEN" |
          curl --proto '=https' --tlsv1.2 -sSL -K - -o "$2" -w '%{http_code}' "$1" || true
      else
        curl --proto '=https' --tlsv1.2 -sSL -o "$2" -w '%{http_code}' "$1" || true
      fi
    else
      if [ "${3:-}" = api ] && [ -n "${GITHUB_TOKEN:-}" ] && [ "$wget_reads_wgetrc" = yes ]; then
        printf 'header = Authorization: Bearer %s\n' "$GITHUB_TOKEN" >"$scratch/wgetrc"
        WGETRC="$scratch/wgetrc" wget -q -S -O "$2" "$1" 2>"$scratch/headers" || true
        rm -f "$scratch/wgetrc"
      else
        wget -q -S -O "$2" "$1" 2>"$scratch/headers" || true
      fi
      # The last status line, after any redirect.
      status="$(sed -n 's/^ *HTTP\/[0-9.]* \([0-9][0-9][0-9]\).*/\1/p' "$scratch/headers" | tail -n 1)"
      echo "${status:-000}"
    fi
  }

  archive="batzar-$target.tar.xz"

  if [ -n "${BATZAR_VERSION:-}" ]; then
    tag="batzar-v${BATZAR_VERSION#v}"
  else
    status="$(fetch "https://api.github.com/repos/$repo/releases?per_page=100" "$scratch/releases.json" api)"
    case "$status" in
      200) ;;
      403 | 429)
        fail "GitHub's API refused to list the releases (HTTP $status), most likely for its limit of 60 calls an hour for each address. Set BATZAR_VERSION to the version to install (see https://github.com/$repo/releases), or GITHUB_TOKEN to a GitHub token, and run it again."
        ;;
      *) fail "could not list the releases of $repo from GitHub's API (HTTP $status)." ;;
    esac
    # Releases of the other packages share the repository, newest first. Take the newest
    # batzar-v<version> release that already carries the archive: the Release workflow attaches it
    # some minutes after the release opens. Only the download address of an asset counts, not a
    # release's notes. A prerelease is told by its version, which has a "-", such as 1.0.0-rc.1,
    # as Changesets writes it; a draft's assets live under no tag: neither matches.
    tag="$(grep -o "\"browser_download_url\": *\"https://github.com/$repo/releases/download/batzar-v[0-9][0-9.]*/$archive\"" "$scratch/releases.json" |
      head -n 1 | sed 's|.*/releases/download/\([^/]*\)/.*|\1|')"
    [ -n "$tag" ] || fail "found no release of the CLI with $archive in $repo."
  fi

  base="https://github.com/$repo/releases/download/$tag"
  echo "Downloading $archive from $tag"
  for file in "$archive" "$archive.sha256"; do
    status="$(fetch "$base/$file" "$scratch/$file")"
    [ "$status" = 200 ] || fail "could not download $file from release $tag (HTTP $status)."
  done

  # The checksum file reads "<sha256> *<file name>".
  expected="$(cut -d ' ' -f 1 "$scratch/$archive.sha256")"
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$scratch/$archive" | cut -d ' ' -f 1)"
  else
    actual="$(shasum -a 256 "$scratch/$archive" | cut -d ' ' -f 1)"
  fi
  [ "$expected" = "$actual" ] || fail "the checksum of $archive does not match: refusing to install it."

  tar -xJf "$scratch/$archive" -C "$scratch"
  mkdir -p "$install_dir"
  cp "$scratch/batzar-$target/batzar" "$install_dir/batzar.tmp"
  chmod 755 "$install_dir/batzar.tmp"
  mv -f "$install_dir/batzar.tmp" "$install_dir/batzar"

  version="$("$install_dir/batzar" --version)" ||
    fail "installed $install_dir/batzar, which does not run on this system."
  echo "Installed $version in $install_dir"
  case ":$PATH:" in
    *":$install_dir:"*) ;;
    *) echo "Add $install_dir to your PATH to run batzar from anywhere." ;;
  esac
}

main "$@"
