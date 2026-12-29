# Run once in a private checkout with PowerShell 7.
$ErrorActionPreference = 'Stop'
$folder = Join-Path $PSScriptRoot '../.local/compose'
if (Test-Path $folder) { throw 'Refusing to replace existing credentials.' }
New-Item -ItemType Directory $folder | Out-Null
function New-DemoKey { [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)) }
$password = New-DemoKey
Set-Content "$folder/postgres" $password -NoNewline
@(
    "DATABASE_URL=postgres://postgres:$password@db:5432/billing"
    "ADMIN_DEV_TOKEN=$(New-DemoKey)"
    "BILLING_LOCAL_TOKEN_SECRET=$(New-DemoKey)"
) | Set-Content "$folder/runtime.env"
