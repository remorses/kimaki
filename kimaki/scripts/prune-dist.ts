// Deletes dist files whose source is gone from src, so a packed tarball only holds
// output of the current src. tsc never removes outputs of deleted sources.
// Also deletes .tsbuildinfo, so the tsc after it emits every file again instead of
// trusting outputs that were edited or deleted by hand.
// Runs in prepack, not in build: the running bot and the OpenCode plugin load from dist.

import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const distDir = path.join(root, 'dist')
const srcDir = path.join(root, 'src')
const OUTPUT_SUFFIXES = ['.d.ts.map', '.js.map', '.d.ts', '.js']
const SOURCE_EXTENSIONS = ['.ts', '.tsx']

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
}

function sourceBase(distFile: string) {
  const suffix = OUTPUT_SUFFIXES.find((s) => distFile.endsWith(s))
  if (!suffix) return undefined
  return distFile.slice(0, -suffix.length)
}

function isOrphan(distFile: string) {
  const base = sourceBase(distFile)
  if (!base) return true
  return !SOURCE_EXTENSIONS.some((ext) => fs.existsSync(path.join(srcDir, base + ext)))
}

function removeEmptyDirs(dir: string) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirs(path.join(dir, entry.name))
  }
  if (dir !== distDir && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
}

const orphans = listFiles(distDir).filter(isOrphan)
console.error(`prune-dist: ${orphans.length} file(s) in dist have no source in src (or are .tsbuildinfo)`)
for (const file of orphans) {
  console.error(`prune-dist: removing dist/${file}`)
  fs.rmSync(path.join(distDir, file))
}
if (fs.existsSync(distDir)) removeEmptyDirs(distDir)
