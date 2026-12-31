# From an empty catalog to a product API call

A migration creates tables. An operator creates products. A backend authenticates as a service client bound to one of those products. Keep these steps separate so an upgrade cannot replace entitlements or rotate a client secret.

If you only want to see the lifecycle, use the [disposable demo](../README.md#quick-start). This guide creates a **persistent local example** with a fictional product, three plans and a read-only client. It uses no payment adapters. A plan can appear in a catalog before it can be purchased.

## Start with a new database

Use PowerShell 7 at the repository root after the [build](../README.md#quick-start). Start a clean shell with no deployment settings. Check that port 45187 is unused on loopback, or choose another unused port in the first block. Keep this shell open for the entire exercise. Run only one writer. These steps deliberately stop if an existing database is selected.

```powershell
$ErrorActionPreference = 'Stop'
$env:BILLING_CONFIG_DIR = (Get-Location).Path
$env:NODE_ENV = 'development'
$env:PORT = '45187'
$env:BILLING_BIND_HOST = '127.0.0.1'
$env:BILLING_PUBLIC_URL = "http://127.0.0.1:$env:PORT"
$env:ADMIN_AUTH_MODE = 'local-dev'
$env:ADMIN_DEV_TOKEN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:BILLING_LOCAL_TOKEN_SECRET = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:DATABASE_CLIENT = 'sqlite'
$env:SQLITE_FILENAME = Join-Path $env:BILLING_CONFIG_DIR 'data/catalog-lab.sqlite'
if (Test-Path -LiteralPath $env:SQLITE_FILENAME) { throw 'Choose a fresh example database.' }
$env:BILLING_CONFIG = '{"runtime":{"migrations":"explicit"}}'
node apps/api/dist/scripts/migrateDatabase.js
if ($LASTEXITCODE -ne 0) { throw 'Migration failed.' }
$api = Start-Job -ScriptBlock { node apps/api/dist/index.js } -WorkingDirectory (Get-Location).Path
```

The background job inherits the settings from this shell. The next block waits up to 30 seconds for readiness before the first administrator request. If the job exits or port binding fails, stop here. Check `Receive-Job $api -Keep` in private and resolve the conflict before continuing. Never send a token to an unknown listener.

```powershell
$base = $env:BILLING_PUBLIC_URL
$ready = $false
$deadline = [DateTime]::UtcNow.AddSeconds(30)
do {
    if ($api.State -in 'Completed', 'Failed', 'Stopped') { throw 'Check the local API job.' }
    try {
        $probe = Invoke-RestMethod "$base/ready" -NoProxy -MaximumRedirection 0 -TimeoutSec 2
        $ready = $probe.status -eq 'ok'
    } catch {
        # The process may still be opening its database and HTTP listener.
        $ready = $false
    }
    if (-not $ready) { Start-Sleep -Milliseconds 500 }
} until ($ready -or [DateTime]::UtcNow -ge $deadline)
if (-not $ready -or $api.State -ne 'Running') { throw 'Check the local API job and port.' }
$admin = @{ 'X-Billing-Admin' = $env:ADMIN_DEV_TOKEN }
$http = @{ Headers = $admin; NoProxy = $true; MaximumRedirection = 0 }
$existing = Invoke-RestMethod "$base/admin/products" @http
if ($null -eq $existing.items -or $existing.items.Count -ne 0) { throw 'Expected an empty catalog.' }
$sample = Get-Content examples/boards/catalog.json -Raw | ConvertFrom-Json
$sample.plans | Select-Object planCode, billingInterval
```

Expect `free`, `studio_monthly` and `studio_pack`. Inspect [the complete feature maps](../examples/boards/catalog.json) before continuing. The free and paid Boards examples share a product code. Use different databases for them.

## Create the product and plans

This block submits the product first, then creates each plan and sets its entire entitlement map. The example runs several separate HTTP transactions. If a request fails, stop and inspect the partial result. Start a new exercise on a new database. **Never replay the entitlement PUT against an existing catalog as a migration.**

```powershell
$products = "$base/admin/products"
if ((Invoke-RestMethod $products @http).items.Count -ne 0) { throw 'Catalog already populated.' }
$product = $sample | Select-Object productCode, name
$write = @{ ContentType = 'application/json' }
$null = Invoke-RestMethod $products @http @write -Method Post -Body ($product | ConvertTo-Json)
$plans = "$products/$($sample.productCode)/plans"
foreach ($entry in $sample.plans) {
    $plan = $entry | Select-Object -Property * -ExcludeProperty entitlements
    $null = Invoke-RestMethod $plans @http @write -Method Post -Body ($plan | ConvertTo-Json)
    $features = @{ entitlements = $entry.entitlements } | ConvertTo-Json -Depth 10
    $url = "$plans/$($entry.planCode)/entitlements"
    $null = Invoke-RestMethod $url @http @write -Method Put -Body $features
}
(Invoke-RestMethod $plans @http).items | Select-Object planCode, displayName
```

For an existing installation, read `GET /admin/products`, `GET /admin/products/{productCode}/plans` and `GET /admin/products/{productCode}/plans/{planCode}/entitlements` first. Compare by plan and feature key, including absent versus explicit null values. Review the diff, back up the catalog and plan a separate change. Updating a plan can affect current subscribers.

## Authenticate as the product backend

Create a read-only service client. Keep the returned secret in memory for this exercise. In an application, store it privately on the server. Never print the token or secret.

```powershell
$client = @{
    clientId = 'boards_reader'
    productCode = $sample.productCode
    allowedScopes = @('billing.plans.read')
}
$issued = Invoke-RestMethod "$base/admin/service-clients" @http @write -Method Post -Body ($client | ConvertTo-Json)
$form = @{
    grant_type = 'client_credentials'
    client_id = $client.clientId
    client_secret = $issued.clientSecret
    scope = 'billing.plans.read'
}
$token = Invoke-RestMethod "$base/oauth/token" -Method Post -Body $form -NoProxy -MaximumRedirection 0 -ContentType 'application/x-www-form-urlencoded'
$reader = @{
    Authorization = "Bearer $($token.access_token)"
    'X-Billing-Expected-Product' = $sample.productCode
}
$result = Invoke-RestMethod "$base/internal/plans" -Headers $reader -NoProxy -MaximumRedirection 0
if ($result.productCode -ne $sample.productCode -or $result.plans.Count -ne 3) { throw 'Unexpected catalog.' }
$result.plans | Select-Object planCode, checkoutAvailable

$probe = @{
    NoProxy = $true
    MaximumRedirection = 0
    SkipHttpErrorCheck = $true
}
$anon = Invoke-WebRequest "$base/internal/plans" @probe
$limited = Invoke-WebRequest "$base/internal/entitlements/demo" -Headers $reader @probe
if ($anon.StatusCode -ne 401 -or $limited.StatusCode -ne 403) { throw 'Unexpected access.' }
```

All three plans should report `checkoutAvailable = False`. This is expected with no enabled hosted provider or price mapping. Anonymous calls to `/internal/plans` should return 401. A token limited to `billing.plans.read` should return 403 for `/internal/entitlements/demo`. To try a signed checkout and renewal without a provider account, run the [paid catalog test](../examples/boards/README.md) in a separate clean shell.

## End the exercise

Stop only the job you started, then close the exercise shell. The SQLite file remains on disk. For a persistent service, use a supervisor, graceful shutdown and the [operator guide](operations.md). The shell’s generated values disappear when it closes.

```powershell
Stop-Job $api
Remove-Job $api
```
