import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The local client file is also the readiness signal used by the optional Compose demo.
export async function runDemoChecks(verify, destination) {
  const credentials = await verify()
  if (!destination) return
  const folder = fileURLToPath(destination)
  mkdirSync(folder, {recursive:true,mode:0o700})
  const pending = mkdtempSync(join(folder, '.boards-'))
  try {
    const file = join(pending, 'boards.json')
    writeFileSync(file, JSON.stringify(credentials), {mode:0o600,flag:'wx'})
    // A same-filesystem link publishes complete bytes and cannot replace an existing client.
    linkSync(file, join(folder, 'boards.json'))
  } finally {
    rmSync(pending, {recursive:true,force:true})
  }
}
