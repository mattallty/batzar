# Installs the `batzar` command line from the GitHub Releases of mattallty/batzar, on Windows.
#
# The repository is private until the public launch, so the download goes through the GitHub CLI,
# signed in with an account that can read the repository:
#
#   gh api repos/mattallty/batzar/contents/apps/cli/install.ps1 -H "Accept: application/vnd.github.raw" | Out-String | Invoke-Expression
#
# $env:BATZAR_VERSION picks a version (default: the latest release of the CLI).
# $env:BATZAR_INSTALL_DIR picks the directory (default: %LOCALAPPDATA%\batzar\bin).
& {
  $ErrorActionPreference = 'Stop'
  $repo = 'mattallty/batzar'
  $installDir = if ($env:BATZAR_INSTALL_DIR) { $env:BATZAR_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'batzar\bin' }

  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
    throw "batzar install: needs the GitHub CLI (https://cli.github.com), signed in with access to $repo."
  }

  $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
  if ($arch -ne [System.Runtime.InteropServices.Architecture]::X64) {
    throw "batzar install: no Windows build for $arch."
  }
  $target = 'x86_64-pc-windows-msvc'

  if ($env:BATZAR_VERSION) {
    $tag = 'batzar-v' + $env:BATZAR_VERSION.TrimStart('v')
  } else {
    # Releases of the other packages share the repository: take the newest tagged batzar-v<version>.
    $tag = gh release list --repo $repo --exclude-drafts --exclude-pre-releases --limit 100 `
      --json tagName --jq '[.[].tagName | select(startswith("batzar-v"))][0] // ""'
    if (-not $tag) { throw "batzar install: found no release of the CLI in $repo." }
  }

  $archive = "batzar-$target.zip"
  $scratch = Join-Path ([System.IO.Path]::GetTempPath()) ("batzar-" + [System.Guid]::NewGuid())
  New-Item -ItemType Directory -Path $scratch | Out-Null
  try {
    Write-Host "Downloading $archive from $tag"
    gh release download $tag --repo $repo --dir $scratch --pattern $archive --pattern "$archive.sha256"
    if ($LASTEXITCODE -ne 0) { throw "batzar install: could not download $archive from release $tag." }

    # The checksum file reads "<sha256> *<file name>".
    $expected = ((Get-Content (Join-Path $scratch "$archive.sha256") -Raw) -split '\s+')[0]
    $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $scratch $archive)).Hash
    if ($expected -ne $actual) {
      throw "batzar install: the checksum of $archive does not match: refusing to install it."
    }

    Expand-Archive -Path (Join-Path $scratch $archive) -DestinationPath (Join-Path $scratch 'out')
    New-Item -ItemType Directory -Force -Path $installDir | Out-Null
    Copy-Item (Join-Path $scratch 'out\batzar.exe') (Join-Path $installDir 'batzar.exe') -Force
  } finally {
    Remove-Item -Recurse -Force $scratch
  }

  $version = & (Join-Path $installDir 'batzar.exe') --version
  Write-Host "Installed $version in $installDir"
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $installDir)) {
    [Environment]::SetEnvironmentVariable('Path', "$installDir;$userPath", 'User')
    Write-Host "Added $installDir to your user PATH: open a new terminal to run batzar."
  }
}
