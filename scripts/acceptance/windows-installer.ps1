# Copyright (c) 2026 Shiva Deore (Taracod).
# Licensed under AGPL-3.0. See LICENSE for details.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Run this lifecycle check only on a disposable GitHub-hosted Windows VM.'
}

$setup = @(Get-ChildItem -LiteralPath 'release/win32-x64' -Filter '*Setup*.exe' -File)
if ($setup.Count -ne 1) { throw 'Expected exactly one qualified Windows installer input.' }
$install = Join-Path $env:RUNNER_TEMP ('aiden-installer-' + [guid]::NewGuid().ToString('N'))
$scope = @('User', 'Machine')
$initialPaths = @($scope | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) })
$previousPath = $env:Path
try {
  $env:Path = Join-Path $env:SystemRoot 'System32'
  $installResult = Start-Process -FilePath $setup[0].FullName -ArgumentList "/S /D=$install" -Wait -PassThru -WindowStyle Hidden
  if ($installResult.ExitCode -ne 0) { throw 'Installer returned a failure.' }
  $runtime = Join-Path $install 'resources/runtime'
  & "$runtime/node.exe" scripts/acceptance/installed-workbench.cjs "$runtime/node_modules/aiden-runtime"
  if ($LASTEXITCODE -ne 0) { throw 'Installed Workbench runtime did not pass.' }
  $uninstaller = @(Get-ChildItem -LiteralPath $install -Filter 'Uninstall*.exe' -File)
  if ($uninstaller.Count -ne 1) { throw 'Could not identify the installed uninstaller.' }
  $uninstallResult = Start-Process -FilePath $uninstaller[0].FullName -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden
  if ($uninstallResult.ExitCode -ne 0 -or (Test-Path -LiteralPath "$install/Aiden.exe")) {
    throw 'Uninstall failed to remove the application.'
  }
  $finalPaths = @($scope | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) })
  if ((ConvertTo-Json -InputObject $initialPaths -Compress) -cne (ConvertTo-Json -InputObject $finalPaths -Compress)) {
    throw 'Installer lifecycle changed a global PATH value.'
  }
} finally { $env:Path = $previousPath }
