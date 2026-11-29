// Audit every fork of a GitHub repo: which forks carry commits upstream lacks, how fresh they
// are, and which of those commits touch client identity, account evasion, auth or official paths.
//
//   bun scripts/github-fork-audit.ts NoeFabris/opencode-antigravity-auth
//   bun scripts/github-fork-audit.ts owner/a owner/b --depth 3 --all-branches \
//     --json tmp/forks.json --md docs/research/forks.md
//
// Read only. Needs GITHUB_TOKEN or a logged-in `gh`. Keyword matches are evidence to read, not
// a verdict: a commit that edits User-Agent strings is not "official" or "safe" because of it.

import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseArgs, promisify } from 'node:util'

const API = 'https://api.github.com'
const PER_PAGE = 100
const REQUEST_TIMEOUT_MS = 30_000
const GH_TIMEOUT_MS = 10_000
const DEFAULT_DEPTH = 2
const DEFAULT_MAX_COMMITS = 500
const DEFAULT_MAX_PATCH_COMMITS = 30
const DEFAULT_CONCURRENCY = 4
const HTTP_NOT_FOUND = 404
const HTTP_UNPROCESSABLE = 422
const MAX_PATCH_LINE_CHARS = 200
const TOP_COMMITS_IN_MD = 8

// One regex per signal. `patch` decides whether added diff lines are scanned too.
const SIGNALS = [
  {
    id: 'evasion',
    label: 'account evasion (fingerprints, rotation, spoofing)',
    patch: true,
    re: /fingerprint|device[-_ ]?id|quotaUser|rotat(e|ion|ing)|multi[- ]?account|account[- ]?pool|spoof|imperson|stealth|anti[- ]?ban|evad|bypass|randomi[sz]/i,
  },
  {
    id: 'identity',
    label: 'client identity (User-Agent, X-Goog-Api-Client, Client-Metadata)',
    patch: true,
    re: /user-agent|x-goog-api-client|client-metadata|ideType|pluginType|antigravity\/hub|aidev_client|google-api-nodejs-client/i,
  },
  {
    id: 'official',
    label: 'official path (ACP, agy, Gemini CLI, API key, Vertex)',
    patch: true,
    re: /\bacp\b|agent client protocol|\bagy\b|gemini[- ]cli|api[- ]?key|vertex|official/i,
  },
  {
    id: 'auth',
    label: 'auth (OAuth, tokens, client id)',
    patch: false,
    re: /oauth|refresh[- ]?token|token refresh|\blogin\b|client[_ ]?(id|secret)/i,
  },
  {
    id: 'tools',
    label: 'tools and schemas',
    patch: false,
    re: /\btools?\b|function[_ ]?(call|declaration)|schema|thought[_ ]?signature/i,
  },
  {
    id: 'ban',
    label: 'ban or restriction reports',
    patch: false,
    re: /\bbann?(ed|s)?\b|suspend|forbidden|\b403\b|\btos\b|terms of service|abuse|restrict/i,
  },
] as const

type SignalId = (typeof SIGNALS)[number]['id']

type GhRepo = {
  full_name: string
  html_url: string
  owner: { login: string }
  default_branch: string
  stargazers_count: number
  forks_count: number
  network_count?: number
  created_at: string
  pushed_at: string
  archived: boolean
  disabled?: boolean
  description: string | null
}

type GhCommit = {
  sha: string
  html_url: string
  parents: { sha: string }[]
  commit: { message: string; author: { date: string } | null; committer: { date: string } | null }
  files?: { filename: string; patch?: string }[]
}

type GhCompare = { status: string; ahead_by: number; behind_by: number; total_commits: number; commits: GhCommit[] }

type CommitReport = {
  sha: string
  url: string
  date: string
  subject: string
  signals: SignalId[]
  evidence: string[]
  files: string[]
}

type BranchReport = {
  branch: string
  status: string
  aheadBy: number
  behindBy: number
  uniqueCommits: number
  mergeCommits: number
  truncated: boolean
  error?: string
}

type ForkReport = {
  repo: string
  url: string
  defaultBranch: string
  parent: string
  depth: number
  stars: number
  pushedAt: string
  archived: boolean
  description: string | null
  branches: BranchReport[]
  lastUniqueCommitAt: string | null
  commits: CommitReport[]
  signalCounts: Partial<Record<SignalId, number>>
}

class GitHubError extends Error {
  constructor(public status: number, public path: string, body: string) {
    super(`GitHub ${status} for ${path}: ${body.slice(0, MAX_PATCH_LINE_CHARS)}`)
  }
}

class NetworkError extends Error {
  constructor(public path: string, cause: unknown) {
    super(`request failed for ${path}`, { cause })
  }
}

const log = (message: string) => process.stderr.write(`[fork-audit] ${message}\n`)

async function getToken({ signal }: { signal: AbortSignal }) {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  const result = await promisify(execFile)('gh', ['auth', 'token'], {
    signal: AbortSignal.any([signal, AbortSignal.timeout(GH_TIMEOUT_MS)]),
  }).catch((e) => new Error('set GITHUB_TOKEN or log in with `gh auth login`', { cause: e }))
  if (result instanceof Error) return result
  return result.stdout.trim()
}

function makeClient({ token }: { token: string }) {
  return async function gh<T>({ path, signal }: { path: string; signal: AbortSignal }) {
    const url = path.startsWith('http') ? path : `${API}${path}`
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    }).catch((e) => new NetworkError(path, e))
    if (res instanceof Error) return res
    if (!res.ok) {
      const reset = res.headers.get('x-ratelimit-reset')
      const note = res.headers.get('x-ratelimit-remaining') === '0' && reset
        ? ` (rate limit resets ${new Date(Number(reset) * 1000).toISOString()})`
        : ''
      return new GitHubError(res.status, path, (await res.text()) + note)
    }
    return { data: (await res.json()) as T, link: res.headers.get('link') ?? '' }
  }
}

type Gh = ReturnType<typeof makeClient>

function nextLink(link: string) {
  return link.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null
}

async function listAll<T>({ gh, path, signal }: { gh: Gh; path: string; signal: AbortSignal }) {
  const items: T[] = []
  let next: string | null = path
  while (next) {
    const page = await gh<T[]>({ path: next, signal })
    if (page instanceof Error) return page
    items.push(...page.data)
    next = nextLink(page.link)
  }
  return items
}

// Breadth-first walk of the fork tree. The forks endpoint only returns direct children.
async function listForks({ gh, root, depth, signal }: { gh: Gh; root: GhRepo; depth: number; signal: AbortSignal }) {
  const found: { repo: GhRepo; parent: string; depth: number }[] = []
  const errors: string[] = []
  let level = [root]
  for (let d = 1; d <= depth && level.length > 0; d++) {
    const nextLevel: GhRepo[] = []
    for (const parent of level) {
      if (signal.aborted) return { found, errors }
      const forks = await listAll<GhRepo>({ gh, path: `/repos/${parent.full_name}/forks?per_page=${PER_PAGE}&sort=newest`, signal })
      if (forks instanceof Error) {
        errors.push(forks.message)
        continue
      }
      log(`depth ${d}: ${parent.full_name} has ${forks.length} forks`)
      for (const repo of forks) {
        found.push({ repo, parent: parent.full_name, depth: d })
        if (repo.forks_count > 0) nextLevel.push(repo)
      }
    }
    level = nextLevel
  }
  return { found, errors }
}

function matchSignals(text: string) {
  return SIGNALS.filter((s) => s.re.test(text)).map((s) => s.id)
}

// Added lines of a patch that hit a patch-scanned signal, trimmed for the report.
function patchEvidence(patch: string) {
  const patchSignals = SIGNALS.filter((s) => s.patch)
  const hits: { line: string; signals: SignalId[] }[] = []
  for (const raw of patch.split('\n')) {
    if (!raw.startsWith('+') || raw.startsWith('+++')) continue
    const line = raw.slice(1).trim()
    const signals = patchSignals.filter((s) => s.re.test(line)).map((s) => s.id)
    if (signals.length > 0) hits.push({ line: line.slice(0, MAX_PATCH_LINE_CHARS), signals })
  }
  return hits
}

async function compareBranch({ gh, root, fork, branch, maxCommits, signal }: {
  gh: Gh
  root: GhRepo
  fork: GhRepo
  branch: string
  maxCommits: number
  signal: AbortSignal
}) {
  const head = `${fork.owner.login}:${fork.full_name.split('/')[1]}:${encodeURIComponent(branch)}`
  const base = `/repos/${root.full_name}/compare/${encodeURIComponent(root.default_branch)}...${head}?per_page=${PER_PAGE}`
  const commits: GhCommit[] = []
  let first: GhCompare | null = null
  for (let page = 1; commits.length < maxCommits; page++) {
    const res = await gh<GhCompare>({ path: `${base}&page=${page}`, signal })
    if (res instanceof Error) return res
    first ??= res.data
    commits.push(...res.data.commits)
    if (res.data.commits.length < PER_PAGE || commits.length >= res.data.total_commits) break
  }
  if (!first) return new Error(`empty compare for ${fork.full_name}:${branch}`)
  return { compare: first, commits: commits.slice(0, maxCommits) }
}

type Branch = { name: string; commit: { sha: string } }

// Commits upstream has on any branch, plus all upstream branch heads. Forks copy every upstream
// branch at fork time, so without this each fork would report upstream feature branches as its own.
async function upstreamCommits({ gh, root, maxCommits, signal }: { gh: Gh; root: GhRepo; maxCommits: number; signal: AbortSignal }) {
  const branches = await listAll<Branch>({ gh, path: `/repos/${root.full_name}/branches?per_page=${PER_PAGE}`, signal })
  if (branches instanceof Error) return branches
  const shas = new Set<string>()
  const heads = new Set(branches.map((b) => b.commit.sha))
  for (const branch of branches) {
    if (branch.name === root.default_branch || signal.aborted) continue
    const res = await compareBranch({ gh, root, fork: root, branch: branch.name, maxCommits, signal })
    if (res instanceof Error) {
      log(`upstream branch ${branch.name}: ${res.message}`)
      continue
    }
    res.commits.forEach((c) => shas.add(c.sha))
  }
  log(`${root.full_name}: ${branches.length} upstream branches, ${shas.size} commits outside ${root.default_branch}`)
  return { shas, heads }
}

async function auditFork({ gh, root, entry, allBranches, maxCommits, maxPatchCommits, seenShas, seenHeads, signal }: {
  gh: Gh
  root: GhRepo
  entry: { repo: GhRepo; parent: string; depth: number }
  allBranches: boolean
  maxCommits: number
  maxPatchCommits: number
  seenShas: Set<string>
  seenHeads: Set<string>
  signal: AbortSignal
}): Promise<ForkReport> {
  const fork = entry.repo
  const report: ForkReport = {
    repo: fork.full_name,
    url: fork.html_url,
    defaultBranch: fork.default_branch,
    parent: entry.parent,
    depth: entry.depth,
    stars: fork.stargazers_count,
    pushedAt: fork.pushed_at,
    archived: fork.archived,
    description: fork.description,
    branches: [],
    lastUniqueCommitAt: null,
    commits: [],
    signalCounts: {},
  }

  let branches = [fork.default_branch]
  if (allBranches) {
    const listed = await listAll<Branch>({ gh, path: `/repos/${fork.full_name}/branches?per_page=${PER_PAGE}`, signal })
    if (listed instanceof Error) report.branches.push({ branch: '*', status: 'error', aheadBy: 0, behindBy: 0, uniqueCommits: 0, mergeCommits: 0, truncated: false, error: listed.message })
    else {
      // Non-default branches whose head is already known (upstream or another fork) add nothing.
      const fresh = listed.filter((b) => b.name !== fork.default_branch && !seenHeads.has(b.commit.sha))
      fresh.forEach((b) => seenHeads.add(b.commit.sha))
      branches = [fork.default_branch, ...fresh.map((b) => b.name)]
    }
  }

  const unique: GhCommit[] = []
  for (const branch of branches) {
    if (signal.aborted) break
    const res = await compareBranch({ gh, root, fork, branch, maxCommits, signal })
    if (res instanceof Error) {
      // 404: deleted or empty fork. 422: no common history with upstream.
      const status = res instanceof GitHubError && (res.status === HTTP_NOT_FOUND || res.status === HTTP_UNPROCESSABLE) ? `unreachable-${res.status}` : 'error'
      report.branches.push({ branch, status, aheadBy: 0, behindBy: 0, uniqueCommits: 0, mergeCommits: 0, truncated: false, error: res.message })
      continue
    }
    const merges = res.commits.filter((c) => c.parents.length > 1)
    const own = res.commits.filter((c) => c.parents.length <= 1)
    report.branches.push({
      branch,
      status: res.compare.status,
      aheadBy: res.compare.ahead_by,
      behindBy: res.compare.behind_by,
      uniqueCommits: own.length,
      mergeCommits: merges.length,
      truncated: res.compare.ahead_by > res.commits.length,
    })
    // Same SHA on several branches or forks (fork of a fork) is reported once, on the first fork.
    for (const commit of own) {
      if (seenShas.has(commit.sha)) continue
      seenShas.add(commit.sha)
      unique.push(commit)
    }
  }

  const sorted = unique.sort((a, b) => commitDate(b).localeCompare(commitDate(a)))
  report.lastUniqueCommitAt = sorted[0] ? commitDate(sorted[0]) : null

  for (const [index, commit] of sorted.entries()) {
    const message = commit.commit.message
    const signals = new Set(matchSignals(message))
    const evidence: string[] = []
    let files: string[] = []
    if (index < maxPatchCommits) {
      const detail = await gh<GhCommit>({ path: `/repos/${fork.full_name}/commits/${commit.sha}`, signal })
      if (detail instanceof Error) evidence.push(`patch unavailable: ${detail.message}`)
      else {
        files = (detail.data.files ?? []).map((f) => f.filename)
        for (const file of detail.data.files ?? []) {
          for (const hit of patchEvidence(file.patch ?? '')) {
            hit.signals.forEach((s) => signals.add(s))
            evidence.push(`${file.filename}: ${hit.line}`)
          }
        }
      }
    }
    for (const s of signals) report.signalCounts[s] = (report.signalCounts[s] ?? 0) + 1
    report.commits.push({
      sha: commit.sha,
      url: `${fork.html_url}/commit/${commit.sha}`,
      date: commitDate(commit),
      subject: message.split('\n')[0] ?? '',
      signals: [...signals],
      evidence,
      files,
    })
  }
  return report
}

function commitDate(commit: GhCommit) {
  return commit.commit.committer?.date ?? commit.commit.author?.date ?? ''
}

async function mapLimit<T, R>({ items, limit, fn }: { items: T[]; limit: number; fn: (item: T) => Promise<R> }) {
  const results: R[] = new Array(items.length)
  let cursor = 0
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await fn(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

type RepoAudit = {
  root: { repo: string; url: string; stars: number; forksCount: number; networkCount: number | null; pushedAt: string; defaultBranch: string }
  generatedAt: string
  coverage: {
    depth: number
    allBranches: boolean
    forksListed: number
    forksWithUniqueCommits: number
    branchesCompared: number
    unreachableBranches: number
    truncatedBranches: number
    listErrors: string[]
    notes: string[]
  }
  forks: ForkReport[]
}

async function auditRepo({ gh, name, depth, allBranches, maxCommits, maxPatchCommits, concurrency, signal }: {
  gh: Gh
  name: string
  depth: number
  allBranches: boolean
  maxCommits: number
  maxPatchCommits: number
  concurrency: number
  signal: AbortSignal
}): Promise<RepoAudit | Error> {
  const rootRes = await gh<GhRepo>({ path: `/repos/${name}`, signal })
  if (rootRes instanceof Error) return rootRes
  const root = rootRes.data
  log(`${root.full_name}: ${root.forks_count} direct forks, network ${root.network_count ?? '?'}, default branch ${root.default_branch}`)

  const { found, errors } = await listForks({ gh, root, depth, signal })
  log(`${root.full_name}: listed ${found.length} forks up to depth ${depth}`)

  const upstream = await upstreamCommits({ gh, root, maxCommits, signal })
  if (upstream instanceof Error) return upstream

  // Shallow forks first, so a commit shared by a fork and its own fork is credited to the parent.
  const ordered = [...found].sort((a, b) => a.depth - b.depth)
  const seenShas = new Set(upstream.shas)
  const seenHeads = new Set(upstream.heads)
  let done = 0
  const forks = await mapLimit({
    items: ordered,
    limit: concurrency,
    fn: async (entry) => {
      const report = await auditFork({ gh, root, entry, allBranches, maxCommits, maxPatchCommits, seenShas, seenHeads, signal })
      done++
      log(`[${done}/${ordered.length}] ${report.repo}: ${report.commits.length} unique commits`)
      return report
    },
  })

  const branches = forks.flatMap((f) => f.branches)
  const withCommits = forks.filter((f) => f.commits.length > 0)
  withCommits.sort((a, b) => (b.lastUniqueCommitAt ?? '').localeCompare(a.lastUniqueCommitAt ?? ''))
  return {
    root: {
      repo: root.full_name,
      url: root.html_url,
      stars: root.stargazers_count,
      forksCount: root.forks_count,
      networkCount: root.network_count ?? null,
      pushedAt: root.pushed_at,
      defaultBranch: root.default_branch,
    },
    generatedAt: new Date().toISOString(),
    coverage: {
      depth,
      allBranches,
      forksListed: found.length,
      forksWithUniqueCommits: withCommits.length,
      branchesCompared: branches.filter((b) => !b.status.startsWith('unreachable') && b.status !== 'error').length,
      unreachableBranches: branches.filter((b) => b.status.startsWith('unreachable') || b.status === 'error').length,
      truncatedBranches: branches.filter((b) => b.truncated).length,
      listErrors: errors,
      notes: [
        'Only public forks visible to the token are listed; private, deleted and DMCA-disabled forks are missing.',
        `Forks deeper than ${depth} levels are not listed.`,
        allBranches ? 'All branches of each fork were compared.' : 'Only the default branch of each fork was compared; feature branches are not scanned.',
        `At most ${maxCommits} commits per branch and ${maxPatchCommits} patches per fork were read.`,
        `Merge commits and commits on any upstream branch are excluded. Commits and branch heads shared across forks are counted once, for the first fork scanned (shallow forks first, ${concurrency} in parallel).`,
        'Signals are regex matches on commit messages and added diff lines. They show where to look, not whether a change is allowed by Google.',
      ],
    },
    forks: withCommits,
  }
}

function renderMarkdown(audits: RepoAudit[]) {
  const out: string[] = []
  for (const audit of audits) {
    const c = audit.coverage
    out.push(`## ${audit.root.repo}`, '')
    out.push(`Upstream ${audit.root.url}: ${audit.root.stars} stars, ${audit.root.forksCount} direct forks, network ${audit.root.networkCount ?? 'unknown'}, last push ${audit.root.pushedAt.slice(0, 10)}. Generated ${audit.generatedAt}.`, '')
    out.push(`Coverage: ${c.forksListed} forks listed (depth ${c.depth}), ${c.branchesCompared} branches compared, ${c.unreachableBranches} unreachable, ${c.truncatedBranches} truncated. ${c.forksWithUniqueCommits} forks have commits upstream lacks.`, '')
    for (const note of c.notes) out.push(`- ${note}`)
    for (const error of c.listErrors) out.push(`- List error: ${error}`)
    out.push('')
    if (audit.forks.length === 0) {
      out.push('No fork has commits that upstream lacks.', '')
      continue
    }
    out.push('| fork | stars | last unique commit | unique | ahead / behind | signals |', '| --- | --- | --- | --- | --- | --- |')
    for (const fork of audit.forks) {
      const main = fork.branches.find((b) => b.branch === fork.defaultBranch)
      const signals = Object.entries(fork.signalCounts).map(([k, v]) => `${k} ${v}`).join(', ') || '-'
      out.push(`| [${fork.repo}](${fork.url}) | ${fork.stars} | ${fork.lastUniqueCommitAt?.slice(0, 10) ?? '-'} | ${fork.commits.length} | ${main ? `${main.aheadBy} / ${main.behindBy}` : '-'} | ${signals} |`)
    }
    out.push('')
    for (const fork of audit.forks) {
      const flagged = fork.commits.filter((commit) => commit.signals.some((s) => s === 'evasion' || s === 'identity' || s === 'official' || s === 'ban'))
      if (flagged.length === 0) continue
      out.push(`### ${fork.repo}`, '')
      for (const commit of flagged.slice(0, TOP_COMMITS_IN_MD)) {
        out.push(`- ${commit.date.slice(0, 10)} [${commit.sha.slice(0, 7)}](${commit.url}) ${commit.subject.replaceAll('|', '/')} (${commit.signals.join(', ')})`)
      }
      if (flagged.length > TOP_COMMITS_IN_MD) out.push(`- ... ${flagged.length - TOP_COMMITS_IN_MD} more in the JSON report`)
      out.push('')
    }
  }
  out.push('Signals:', '')
  for (const s of SIGNALS) out.push(`- \`${s.id}\`: ${s.label}`)
  return out.join('\n') + '\n'
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      depth: { type: 'string', default: String(DEFAULT_DEPTH) },
      'all-branches': { type: 'boolean', default: false },
      'max-commits': { type: 'string', default: String(DEFAULT_MAX_COMMITS) },
      'max-patch-commits': { type: 'string', default: String(DEFAULT_MAX_PATCH_COMMITS) },
      concurrency: { type: 'string', default: String(DEFAULT_CONCURRENCY) },
      json: { type: 'string' },
      md: { type: 'string' },
    },
  })
  const repos = positionals.length > 0 ? positionals : ['NoeFabris/opencode-antigravity-auth']
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort(new Error('interrupted')))
  const signal = controller.signal

  const token = await getToken({ signal })
  if (token instanceof Error) {
    log(token.message)
    process.exit(1)
  }
  const gh = makeClient({ token })

  const audits: RepoAudit[] = []
  for (const name of repos) {
    const audit = await auditRepo({
      gh,
      name,
      depth: Number(values.depth),
      allBranches: values['all-branches'],
      maxCommits: Number(values['max-commits']),
      maxPatchCommits: Number(values['max-patch-commits']),
      concurrency: Number(values.concurrency),
      signal,
    })
    if (audit instanceof Error) {
      log(`${name}: ${audit.message}`)
      process.exitCode = 1
      continue
    }
    audits.push(audit)
  }

  const markdown = renderMarkdown(audits)
  if (values.json) {
    await mkdir(dirname(values.json), { recursive: true })
    await writeFile(values.json, JSON.stringify(audits, null, 2))
    log(`wrote ${values.json}`)
  }
  if (values.md) {
    await mkdir(dirname(values.md), { recursive: true })
    await writeFile(values.md, markdown)
    log(`wrote ${values.md}`)
  }
  if (!values.md) process.stdout.write(markdown)
}

void main()
