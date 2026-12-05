#!/bin/sh
# Installs the `batzar` command line from the GitHub Releases of mattallty/batzar, on macOS and Linux.
#
# The repository is private until the public launch, so the download goes through the GitHub CLI,
# signed in with an account that can read the repository:
#
#   gh api repos/mattallty/batzar/contents/apps/cli/install.sh -H "Accept: application/vnd.github.raw" | sh
#
# BATZAR_VERSION picks a version (default: the latest release of the CLI).
# BATZAR_INSTALL_DIR picks the directory (default: ~/.local/bin).
set -eu

repo="mattallty/batzar"
install_dir="${BATZAR_INSTALL_DIR:-$HOME/.local/bin}"

fail() {
  echo "batzar install: $*" >&2
  exit 1
}

command -v gh >/dev/null 2>&1 || fail "needs the GitHub CLI (https://cli.github.com), signed in with access to $repo."

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) target="aarch64-apple-darwin" ;;
  Darwin-x86_64) target="x86_64-apple-darwin" ;;
  Linux-x86_64 | Linux-amd64) target="x86_64-unknown-linux-gnu" ;;
  Linux-aarch64 | Linux-arm64) target="aarch64-unknown-linux-gnu" ;;
  *) fail "no build for $(uname -s) on $(uname -m)." ;;
esac

if [ -n "${BATZAR_VERSION:-}" ]; then
  tag="batzar-v${BATZAR_VERSION#v}"
else
  # Releases of the other packages share the repository: take the newest tagged batzar-v<version>.
  tag="$(gh release list --repo "$repo" --exclude-drafts --exclude-pre-releases --limit 100 \
    --json tagName --jq '[.[].tagName | select(startswith("batzar-v"))][0] // ""')"
  [ -n "$tag" ] || fail "found no release of the CLI in $repo."
fi

archive="batzar-$target.tar.xz"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT INT TERM

echo "Downloading $archive from $tag"
gh release download "$tag" --repo "$repo" --dir "$scratch" --pattern "$archive" --pattern "$archive.sha256" ||
  fail "could not download $archive from release $tag."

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

echo "Installed $("$install_dir/batzar" --version) in $install_dir"
case ":$PATH:" in
  *":$install_dir:"*) ;;
  *) echo "Add $install_dir to your PATH to run batzar from anywhere." ;;
esac
