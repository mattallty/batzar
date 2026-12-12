# Installs the `batzar` command line from the GitHub Releases of WeAreNendo/batzar, on Windows:
#
#   irm https://batzar.io/install.ps1 | iex
#
# It needs nothing signed in: one call to GitHub's API finds the newest release, then the archive
# and its checksum come over plain HTTPS.
#
# $env:BATZAR_VERSION picks a version (default: the latest release of the CLI), with no call to the API.
# $env:BATZAR_INSTALL_DIR picks the directory (default: %LOCALAPPDATA%\batzar\bin).
# $env:GITHUB_TOKEN, when set, authenticates the call to the API, which GitHub otherwise limits to
# 60 an hour for each address.
& {
  $ErrorActionPreference = 'Stop'
  # Invoke-WebRequest of Windows PowerShell 5.1 redraws its progress bar for every block, which slows
  # the download tenfold.
  $ProgressPreference = 'SilentlyContinue'
  # Windows PowerShell 5.1 may not offer TLS 1.2 by default, which GitHub requires.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $repo = 'WeAreNendo/batzar'
  $installDir = if ($env:BATZAR_INSTALL_DIR) { $env:BATZAR_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'batzar\bin' }

  # The machine's architecture, which a 32-bit PowerShell reports apart.
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($arch -ne 'AMD64') {
    throw "batzar install: no Windows build for $arch."
  }
  $target = 'x86_64-pc-windows-msvc'

  $archive = "batzar-$target.zip"

  if ($env:BATZAR_VERSION) {
    $tag = 'batzar-v' + $env:BATZAR_VERSION.TrimStart('v')
  } else {
    $headers = @{ Accept = 'application/vnd.github+json' }
    if ($env:GITHUB_TOKEN) { $headers.Authorization = "Bearer $env:GITHUB_TOKEN" }
    try {
      $releases = Invoke-RestMethod -UseBasicParsing -Headers $headers -Uri "https://api.github.com/repos/$repo/releases?per_page=100"
    } catch {
      $status = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
      if ($status -eq 403 -or $status -eq 429) {
        throw "batzar install: GitHub's API refused to list the releases (HTTP $status), most likely for its limit of 60 calls an hour for each address. Set `$env:BATZAR_VERSION to the version to install (see https://github.com/$repo/releases), or `$env:GITHUB_TOKEN to a GitHub token, and run it again."
      }
      throw "batzar install: could not list the releases of $repo from GitHub's API ($($_.Exception.Message))."
    }
    # Releases of the other packages share the repository, newest first. Take the newest
    # batzar-v<version> release that already carries the archive: the Release workflow attaches it
    # some minutes after the release opens. A version with a "-", such as 1.0.0-rc.1, is a
    # prerelease, as install.sh tells them.
    $release = $releases | ForEach-Object { $_ } |
      Where-Object { -not $_.draft -and -not $_.prerelease -and $_.tag_name -match '^batzar-v[0-9][0-9.]*$' -and ($_.assets.name -contains $archive) } |
      Select-Object -First 1
    if (-not $release) { throw "batzar install: found no release of the CLI with $archive in $repo." }
    $tag = $release.tag_name
  }

  $base = "https://github.com/$repo/releases/download/$tag"
  $scratch = Join-Path ([System.IO.Path]::GetTempPath()) ("batzar-" + [System.Guid]::NewGuid())
  New-Item -ItemType Directory -Path $scratch | Out-Null
  try {
    Write-Host "Downloading $archive from $tag"
    foreach ($file in @($archive, "$archive.sha256")) {
      try {
        Invoke-WebRequest -UseBasicParsing -Uri "$base/$file" -OutFile (Join-Path $scratch $file)
      } catch {
        throw "batzar install: could not download $file from release $tag ($($_.Exception.Message))."
      }
    }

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
  if ($LASTEXITCODE -ne 0) { throw "batzar install: installed $installDir\batzar.exe, which does not run on this system." }
  Write-Host "Installed $version in $installDir"
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $installDir)) {
    $newPath = if ($userPath) { "$installDir;$userPath" } else { $installDir }
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
    Write-Host "Added $installDir to your user PATH: open a new terminal to run batzar."
  }
}
