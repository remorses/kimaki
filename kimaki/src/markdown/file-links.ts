// Resolve model links before splitting for Discord. Git discovery starts beside
// each file, so nested repositories and linked worktrees use their own HEAD.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import * as errore from 'errore'

import { fileLinks, renderMarkdown, renderPieces, splitCallouts } from './render-markdown.ts'

const exec = promisify(execFile)
const LINK_TIMEOUT_MS = 1_000

function encodePath(value: string) {
  return value.split('/').map((part) => encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29')).join('/')
}

function githubRepo(remote: string) {
  const match = remote.match(/^(?:git@github\.com:|(?:https?|ssh|git):\/\/(?:[^/@\s]+@)?github\.com(?::\d+)?\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i)
  return match?.[1]
}

function fileResolver(signal: AbortSignal) {
  // Scope caches to one answer: a checkout can switch branches between messages.
  const directories = new Map<string, string>()
  const branches = new Map<string, string>()
  const git = (cwd: string, ...args: string[]) =>
    exec('git', args, { cwd, signal, timeout: LINK_TIMEOUT_MS }).then((result) => result.stdout.trimEnd(), () => '')

  return async (href: string) => {
    const url = URL.parse(href)
    if (!url || url.hostname || !/^file:\//i.test(href) || signal.aborted) return null
    const file = errore.try(() => fileURLToPath(url))
    if (file instanceof Error || !(await fs.stat(file).catch(() => null))?.isFile()) return null
    const dir = path.dirname(file)
    if (!directories.has(dir)) directories.set(dir, await git(dir, 'rev-parse', '--show-toplevel', '--show-prefix'))
    const [root, prefix = ''] = (directories.get(dir) ?? '').split('\n')
    if (!root) return null
    if (!branches.has(root)) {
      const [remote, branch] = await Promise.all([
        git(root, 'remote', 'get-url', 'origin'),
        git(root, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
      ])
      const repo = githubRepo(remote)
      branches.set(root, repo && branch ? `https://github.com/${repo}/blob/${encodePath(branch)}` : '')
    }
    const base = branches.get(root)
    return base ? `${base}/${encodePath(prefix + path.basename(file))}${url.hash}` : null
  }
}

export async function renderModelMarkdown(text: string, options: { limit?: number } = {}) {
  if (!/\bfile:/i.test(text)) return renderMarkdown(text, options)
  const resolve = fileResolver(AbortSignal.timeout(LINK_TIMEOUT_MS))
  const pieces = splitCallouts(text)
  for (const piece of pieces) {
    if (!/\bfile:/i.test(piece.text)) continue
    const source = piece.text
    const parts: string[] = []
    let offset = 0
    for (const link of fileLinks(source)) {
      const href = await resolve(link.url)
      const label = link.label && !/^file:/i.test(link.label) ? link.label : path.basename(link.url)
      parts.push(source.slice(offset, link.start), href ? `[${label}](${href})` : label)
      offset = link.end
    }
    piece.text = parts.join('') + source.slice(offset)
  }
  return renderPieces(pieces, options)
}
