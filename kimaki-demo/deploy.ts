// Deploys the demo with the local kimaki checkout, so fixes reach the demo before an npm release.
//
//   ../kimaki ──pnpm build──▶ dist ──pnpm pack──▶ kimaki-demo/kimaki.tgz ──fly deploy──▶ Dockerfile: npm install -g
//
// Run from anywhere: node kimaki-demo/deploy.ts [extra fly deploy flags]

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const demoDir = import.meta.dirname
const kimakiDir = path.join(demoDir, '..', 'kimaki')
const tarball = path.join(demoDir, 'kimaki.tgz')

function run({ command, args, cwd }: { command: string; args: string[]; cwd: string }): Promise<void> {
  console.error(`> ${command} ${args.join(' ')}  (in ${path.relative(process.cwd(), cwd) || '.'})`)
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`))))
  })
}

console.error('1/3 building kimaki')
await run({ command: 'pnpm', args: ['build'], cwd: kimakiDir })
console.error('2/3 packing kimaki into kimaki-demo/kimaki.tgz')
// pnpm 9 names the file kimaki-<version>.tgz; the Dockerfile copies a fixed name.
const { version } = JSON.parse(fs.readFileSync(path.join(kimakiDir, 'package.json'), 'utf8')) as { version: string }
await run({ command: 'pnpm', args: ['pack', '--pack-destination', demoDir], cwd: kimakiDir })
fs.renameSync(path.join(demoDir, `kimaki-${version}.tgz`), tarball)
console.error('3/3 deploying to fly')
await run({ command: 'fly', args: ['--app', 'kimaki-demo', 'deploy', ...process.argv.slice(2)], cwd: demoDir })
  .finally(() => fs.rmSync(tarball, { force: true }))
console.error('deployed')
