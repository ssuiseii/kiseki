// Auto-discover every package tsconfig via glob (Cordis precedent) and
// typecheck each one. Adding a package never requires editing this script.
import { spawnSync } from "node:child_process"
import { globSync } from "node:fs"

const files = globSync([
  "apps/*/tsconfig.json",
  "packages/*/tsconfig.json",
  "packages/providers/*/tsconfig.json",
]).sort()

if (files.length === 0) {
  console.error("typecheck: no package tsconfig found")
  process.exit(1)
}

let failed = false
for (const file of files) {
  const result = spawnSync(
    process.execPath,
    ["node_modules/typescript/bin/tsc", "--noEmit", "-p", file],
    { stdio: "inherit" },
  )
  if (result.status !== 0) failed = true
}
if (failed) process.exit(1)
console.log(`typecheck: ${files.length} packages OK`)
