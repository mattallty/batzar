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

  $archive = "batzar-$target.zip"

  if ($env:BATZAR_VERSION) {
    $tag = 'batzar-v' + $env:BATZAR_VERSION.TrimStart('v')
  } else {
    # Releases of the other packages share the repository. Take the newest batzar-v<version>
    # release that already carries the archive: dist attaches it some minutes after the release opens.
    # Filtered here rather than with --jq, whose quotes Windows PowerShell 5.1 would strip.
    $pages = gh api --paginate --slurp "repos/$repo/releases?per_page=100" | Out-String | ConvertFrom-Json
    $release = $pages | ForEach-Object { $_ } |
      Where-Object { -not $_.draft -and -not $_.prerelease -and $_.tag_name -like 'batzar-v*' -and ($_.assets.name -contains $archive) } |
      Select-Object -First 1
    if (-not $release) { throw "batzar install: found no release of the CLI with $archive in $repo (is gh signed in with access to it?)." }
    $tag = $release.tag_name
  }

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
    $newPath = if ($userPath) { "$installDir;$userPath" } else { $installDir }
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
    Write-Host "Added $installDir to your user PATH: open a new terminal to run batzar."
  }
}
