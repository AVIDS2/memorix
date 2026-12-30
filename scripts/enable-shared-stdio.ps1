#requires -Version 7
# Provision once in a trusted, private parent. No service or auto-start task.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Directory,
  [switch]$Persist
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'On Unix use the private-file instructions in docs/STDIO_MEMORY.md.' }
if (-not [IO.Path]::IsPathFullyQualified($Directory)) { throw 'Use an absolute directory.' }
$dir = [IO.DirectoryInfo]::new($Directory)
if (-not $dir.Parent.Exists -or $dir.Parent.LinkTarget) { throw 'Use an existing local parent.' }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($me)
$acl.SetAccessRuleProtection($true,$false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
  $me,'FullControl','ContainerInherit, ObjectInherit','None','Allow'))
if (-not $dir.Exists) {
  [IO.FileSystemAclExtensions]::Create($dir,$acl)
  $dir.Refresh()
}
function Assert-MemorixPrivatePath([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force
  $actual = Get-Acl -LiteralPath $Path
  $rules = @($actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
  if ($item.LinkTarget -or $actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me -or
      $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me) {
    throw 'Use a new private directory. Existing permissions were left intact.'
  }
}
Assert-MemorixPrivatePath $dir.FullName
$key = Join-Path $dir.FullName 'local.key'
if (-not (Test-Path -LiteralPath $key)) {
  $stream = [IO.File]::Open($key, 'CreateNew', 'Write', 'None')
  try { $stream.Write([Security.Cryptography.RandomNumberGenerator]::GetBytes(32),0,32) }
  finally { $stream.Dispose() }
}
Assert-MemorixPrivatePath $key
if ((Get-Item -LiteralPath $key).Length -ne 32) { throw 'Unexpected key size.' }
$env:MEMORIX_SHARED_STDIO = $key
if ($Persist) { [Environment]::SetEnvironmentVariable('MEMORIX_SHARED_STDIO',$key,'User') }
Write-Output "MEMORIX_SHARED_STDIO=$key"
