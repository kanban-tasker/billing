// Disposable example. There is no external payment route or persistent admin.
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { once } from 'node:events'
import { runDemoChecks } from './ready.mjs'

const args = process.argv.slice(2)
if (args.some(arg => !['--apply','--boards'].includes(arg))) throw Error('Unexpected example argument')
function reviewedCatalog() {
  const data = readFileSync(new URL('./catalog.json',import.meta.url),'utf8')
  const hash = createHash('sha256').update(data.replaceAll('\r\n','\n')).digest('hex')
  if (hash !== 'ca3065763824c67a14edd542b16a74e5d481d6eb8c4a40c8449187b91bd1735c')
    throw Error('Unknown example catalog. Review the plan before changing the approved fixture.')
  return JSON.parse(data)
}
const catalog = reviewedCatalog()
console.log('New in-memory database only. Would create example_notes, example_boards, three plans and two local clients. No provider mappings.')
if (!args.includes('--apply')) process.exit(0)
if (process.env.NODE_ENV === 'production' || ['../../.env','../../apps/api/.env'].some(file => existsSync(new URL(file,import.meta.url))))
  throw Error('The example requires a clean checkout with no .env files or production mode.')

for (const key of Object.keys(process.env)) {
  if (!['PATH','SYSTEMROOT','WINDIR','TEMP','TMP','HOME','USERPROFILE','LOCALAPPDATA','APPDATA'].includes(key.toUpperCase()))
    delete process.env[key]
}
const interactive = args.includes('--boards')
const admin = randomBytes(32).toString('hex')
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_CLIENT: 'sqlite', SQLITE_FILENAME: ':memory:',
  ADMIN_AUTH_MODE: 'local-dev', ADMIN_DEV_TOKEN: admin,
  BILLING_LOCAL_TOKEN_SECRET: randomBytes(32).toString('hex'),
  STRIPE_ENABLED:'false', PAYPAL_ENABLED:'false', APPLE_IAP_ENABLED:'false',
  GOOGLE_PLAY_ENABLED:'false', PRODUCT_EVENTS_ENABLED:'false', OTEL_ENABLED:'false'
})
const { db } = await import('../../apps/api/src/db/knex.ts')
const { createApp } = await import('../../apps/api/src/app.ts')
assert.equal(db.client.config.client,'better-sqlite3')
assert.equal(db.client.config.connection.filename,':memory:')
const server = createApp().listen(interactive ? 51477 : 0,'127.0.0.1')
await once(server, 'listening')
const address = server.address()
assert(address && typeof address === 'object')
const origin = 'http://127.0.0.1:' + address.port
const snapshot = async () => Promise.all(['billing_products','billing_entitlements','billing_plans','billing_service_clients','billing_accounts','billing_plan_provider_prices']
    .map(table=>db(table).select('*').orderBy('id')))
let stamp: Awaited<ReturnType<typeof snapshot>> | undefined
async function seed() {
  assert.deepEqual(reviewedCatalog(),catalog)
  const current = await snapshot()
  if (stamp) {
    assert.deepEqual(current,stamp,'The disposable fixture changed. Stop and rerun in a fresh process.')
    return
  }
  assert(current.every(rows=>rows.length===0),'Expected empty example database')
  async function configure(path:string, body:object, method='POST') {
    const res = await fetch(origin+'/admin/products'+path,{method,redirect:'error',
      headers:{'content-type':'application/json','x-billing-admin':admin}, body:JSON.stringify(body)})
    assert.equal(res.status,method==='POST'?201:200,'Local product admin rejected '+path+' ('+res.status+')')
  }
  for (const [productCode, features] of Object.entries(catalog)) {
    await configure('',{productCode,name:productCode})
    for (const [planCode,entitlements] of Object.entries(features as object)) {
      const path='/'+productCode+'/plans'
      await configure(path,{planCode,displayName:planCode,billingInterval:planCode==='free'?'free':'month'})
      await configure(path+'/'+planCode+'/entitlements',{entitlements},'PUT')
    }
    await db('billing_accounts').insert({product_code:productCode,external_account_id:'demo',external_account_type:'user'})
  }
}
async function token(productCode: string) {
  const clientId=productCode+'_example'
  const scopes=['billing.entitlements.read','billing.usage.read','billing.plans.read','billing.status.read']
  const result = await fetch(origin+'/admin/service-clients',{method:'POST',headers:{'content-type':'application/json','x-billing-admin':admin},
    body:JSON.stringify({clientId,productCode,allowedScopes:scopes})})
  assert.equal(result.status,201)
  const secret=(await result.json()).clientSecret
  assert(typeof secret==='string' && secret.length > 0)
  const form=new URLSearchParams({grant_type:'client_credentials',client_id:clientId,
    client_secret:secret,scope:scopes.join(' ')})
  const response=await fetch(origin+'/oauth/token',{method:'POST',body:form})
  assert.equal(response.status,200)
  return {bearer:(await response.json()).access_token,credentials:{clientId,secret,scope:scopes.join(' ')}}
}
async function read(bearer:string,path='entitlements/demo') {
  const r=await fetch(origin+'/internal/'+path,{headers:{Authorization:'Bearer '+bearer}})
  assert.equal(r.status,200)
  return r.json()
}
async function verifyDemo() {
  await db.migrate.latest()
  await seed()
  const {bearer:notes}=await token('example_notes')
  const {bearer:boards,credentials}=await token('example_boards')
  const before=await snapshot()
  stamp=before
  await seed()
  assert.deepEqual(await snapshot(),before)
  await db.transaction(async trx => {
    await trx('billing_plans').where({product_code:'example_notes',plan_code:'plus'}).update({display_name:'unexpected'})
  })
  await assert.rejects(seed,/fixture changed/)
  await db('billing_plans').where({product_code:'example_notes',plan_code:'plus'}).update({display_name:'plus'})
  await seed()
  assert.equal((await read(boards)).features.max_workspaces,3)
  assert.equal((await read(notes)).features.example_exports,2)
  const account=await db('billing_accounts').where({product_code:'example_notes'}).first()
  // Simulate a delivered purchase twice, using the ledger's provider identity fence.
  const key={provider:'stripe',provider_subscription_id:'fictional_notes_1'}
  for (let i=0;i<2;i++) await db('billing_subscriptions').insert({...key,product_code:'example_notes',
    billing_account_id:account.id,plan_code:'plus',status:'active',current_period_start:new Date(),
    current_period_end:new Date(Date.now()+86400000)}).onConflict(['provider','provider_subscription_id']).ignore()
  assert.equal((await db('billing_subscriptions')).length,1)
  assert.equal((await read(notes)).features.example_exports,11)
  assert.equal((await read(boards)).features.max_workspaces,3)
  await read(notes,'usage/summary/demo')
  await db('billing_subscriptions').where(key).update({cancel_at_period_end:true})
  assert.equal((await read(notes)).features.example_exports,11)
  await db('billing_subscriptions').where(key).update({status:'canceled',current_period_end:new Date(Date.now()-1000)})
  assert.equal((await read(notes)).features.example_exports,2)
  assert.equal((await db('billing_plan_provider_prices')).length,0)
  return credentials
}
try {
  await runDemoChecks(verifyDemo,interactive ? new URL('../../.local/',import.meta.url) : undefined)
  console.log('PASS - two seeds, two isolated products, repeated simulation, usage, cancellation and expiry')
  if (interactive) {
    console.log('Local example ready on 127.0.0.1 port 51477')
    await Promise.race([once(process,'SIGINT'),once(process,'SIGTERM')])
  }
} finally {
  server.close()
  await db.destroy()
}
