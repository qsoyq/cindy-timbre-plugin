import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ZERO_SHA = '0000000000000000000000000000000000000000'
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/
const ID_RE = /^[a-z0-9-]+$/

export function parseSemver(version) {
  if (typeof version !== 'string') return null
  const match = SEMVER_RE.exec(version)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : []
  }
}

export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) throw Error(`Invalid semver comparison: ${a} vs ${b}`)
  for (const field of ['major', 'minor', 'patch']) {
    if (pa[field] !== pb[field]) return pa[field] > pb[field] ? 1 : -1
  }
  const ra = pa.prerelease
  const rb = pb.prerelease
  if (ra.length === 0 && rb.length === 0) return 0
  if (ra.length === 0) return 1
  if (rb.length === 0) return -1
  const len = Math.max(ra.length, rb.length)
  for (let i = 0; i < len; i++) {
    if (i >= ra.length) return -1
    if (i >= rb.length) return 1
    const ia = ra[i]
    const ib = rb[i]
    if (ia === ib) continue
    const na = /^\d+$/.test(ia)
    const nb = /^\d+$/.test(ib)
    if (na && nb) return Number(ia) > Number(ib) ? 1 : -1
    if (na) return -1
    if (nb) return 1
    return ia > ib ? 1 : -1
  }
  return 0
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw Error('Manifest must be a JSON object')
  if (typeof manifest.id !== 'string' || !ID_RE.test(manifest.id))
    throw Error(`Invalid manifest id: ${manifest.id}`)
  if (typeof manifest.name !== 'string' || !manifest.name.trim())
    throw Error('Manifest name is required')
  const parsed = parseSemver(manifest.version)
  if (!parsed) throw Error(`Invalid semver version in ghost.json: ${manifest.version}`)
  if (typeof manifest.minCindyVersion !== 'string' || !manifest.minCindyVersion.trim())
    throw Error('Manifest minCindyVersion is required')
  if (typeof manifest.releaseNotes !== 'string' || !manifest.releaseNotes.trim())
    throw Error('Manifest releaseNotes must be a non-empty string')
  return {
    id: manifest.id,
    name: manifest.name.trim(),
    version: manifest.version,
    minCindyVersion: manifest.minCindyVersion.trim(),
    releaseNotes: manifest.releaseNotes.trim(),
    prerelease: parsed.prerelease.length > 0
  }
}

export function evaluateRelease({
  currentManifest,
  beforeManifest = null,
  existingTags = [],
  existingReleaseTags = []
}) {
  const info = validateManifest(currentManifest)
  const tag = `v${info.version}`
  const title = `${info.name} ${tag}`
  const assetName = `${info.id}-${info.version}.cindy`
  const base = {
    version: info.version,
    tag,
    title,
    assetName,
    prerelease: info.prerelease,
    markLatest: false
  }

  if (beforeManifest) {
    const prevVersion = beforeManifest.version
    if (typeof prevVersion === 'string' && parseSemver(prevVersion)) {
      const cmp = compareSemver(info.version, prevVersion)
      if (cmp === 0) return { ...base, shouldRelease: false, reason: 'version_unchanged' }
      if (cmp < 0) return { ...base, shouldRelease: false, reason: 'version_not_increased' }
    }
  }

  const tagSet = new Set(existingTags)
  if (tagSet.has(tag)) return { ...base, shouldRelease: false, reason: 'tag_exists' }

  const releaseSet = new Set(existingReleaseTags)
  if (releaseSet.has(tag)) return { ...base, shouldRelease: false, reason: 'release_exists' }

  let hasHigherStable = false
  if (!info.prerelease) {
    for (const candidate of new Set([...existingTags, ...existingReleaseTags])) {
      if (typeof candidate !== 'string' || !candidate.startsWith('v')) continue
      const parsed = parseSemver(candidate.slice(1))
      if (!parsed || parsed.prerelease.length > 0) continue
      if (compareSemver(candidate.slice(1), info.version) > 0) {
        hasHigherStable = true
        break
      }
    }
  }

  return {
    ...base,
    shouldRelease: true,
    reason: 'new_version',
    markLatest: !info.prerelease && !hasHigherStable
  }
}

export function verifyPackageAsset(assetPath, expectedManifest) {
  const info = validateManifest(expectedManifest)
  const stat = statSync(assetPath)
  if (!stat.isFile() || stat.size <= 0) throw Error(`Package asset is missing or empty: ${assetPath}`)
  execFileSync('unzip', ['-tq', assetPath], { stdio: 'pipe' })
  const embeddedRaw = execFileSync('unzip', ['-p', assetPath, 'ghost.json'], { encoding: 'utf8' })
  const embedded = JSON.parse(embeddedRaw)
  if (embedded.id !== info.id || embedded.version !== info.version) {
    throw Error(`Package manifest mismatch: expected ${info.id}@${info.version}, got ${embedded.id}@${embedded.version}`)
  }
  const sha256 = createHash('sha256').update(readFileSync(assetPath)).digest('hex')
  return { sha256, size: stat.size }
}

export function buildReleaseNotes({ manifest, repo, tag, assetName, sha256, generatedNotes = '' }) {
  const info = validateManifest(manifest)
  const sections = [
    '### 更新内容',
    '',
    info.releaseNotes,
    '',
    '### 安装与升级',
    '',
    `下载 **${assetName}**，导入 Cindy 桌面版 ${info.minCindyVersion} 或以上版本并核对权限。安装本身不会自动发起采样或设置定时任务。`,
    '',
    `[使用说明](https://github.com/${repo}/blob/${tag}/README.md)`,
    '',
    `SHA-256 \`${sha256}\``
  ]
  const extra = String(generatedNotes || '').trim()
  if (extra) {
    sections.push('', '---', '', extra)
  }
  return sections.join('\n') + '\n'
}

function writeOutputs(values) {
  const outputPath = process.env.GITHUB_OUTPUT
  const lines = Object.entries(values).map(([key, val]) => {
    const str = String(val)
    if (str.includes('\n') || str.includes('\r')) throw Error(`Multiline output not allowed for ${key}`)
    return `${key}=${str}`
  })
  if (outputPath) {
    appendFileSync(outputPath, lines.join('\n') + '\n', 'utf8')
  } else {
    process.stdout.write(lines.join('\n') + '\n')
  }
}

function readBeforeManifest(beforeSha) {
  if (!beforeSha || beforeSha === ZERO_SHA) return null
  execFileSync('git', ['cat-file', '-e', `${beforeSha}^{commit}`], { stdio: 'pipe' })
  try {
    execFileSync('git', ['cat-file', '-e', `${beforeSha}:timbre/ghost.json`], { stdio: 'pipe' })
  } catch {
    return null
  }
  const raw = execFileSync('git', ['show', `${beforeSha}:timbre/ghost.json`], { encoding: 'utf8' })
  return JSON.parse(raw)
}

function listRemoteNames(endpoint, jqExpr) {
  const out = execFileSync('gh', ['api', '--paginate', endpoint, '--jq', jqExpr], { encoding: 'utf8' })
  return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

function runPlan() {
  const repo = process.env.GITHUB_REPOSITORY
  if (!repo) throw Error('GITHUB_REPOSITORY is required')
  const currentManifest = JSON.parse(readFileSync('timbre/ghost.json', 'utf8'))
  const beforeManifest = readBeforeManifest(process.env.BEFORE_SHA)
  const existingTags = listRemoteNames(`repos/${repo}/tags?per_page=100`, '.[].name')
  const existingReleaseTags = listRemoteNames(`repos/${repo}/releases?per_page=100`, '.[].tag_name')
  const plan = evaluateRelease({ currentManifest, beforeManifest, existingTags, existingReleaseTags })

  console.log(`Release plan: shouldRelease=${plan.shouldRelease} reason=${plan.reason} tag=${plan.tag} markLatest=${plan.markLatest}`)
  writeOutputs({
    should_release: plan.shouldRelease,
    reason: plan.reason,
    version: plan.version,
    tag: plan.tag,
    title: plan.title,
    asset_name: plan.assetName,
    prerelease: plan.prerelease,
    mark_latest: plan.markLatest
  })
}

function runPrepare() {
  const repo = process.env.GITHUB_REPOSITORY
  const sha = process.env.GITHUB_SHA
  const assetDir = process.env.ASSET_DIR || 'release-dist'
  const notesFile = process.env.NOTES_FILE || 'release-notes.md'
  if (!repo || !sha) throw Error('GITHUB_REPOSITORY and GITHUB_SHA are required')
  const manifest = JSON.parse(readFileSync('timbre/ghost.json', 'utf8'))
  const info = validateManifest(manifest)
  const tag = `v${info.version}`
  const assetName = `${info.id}-${info.version}.cindy`
  const assetPath = join(assetDir, assetName)
  const { sha256, size } = verifyPackageAsset(assetPath, manifest)

  let generatedNotes = ''
  try {
    generatedNotes = execFileSync(
      'gh',
      ['api', `repos/${repo}/releases/generate-notes`, '-f', `tag_name=${tag}`, '-f', `target_commitish=${sha}`, '--jq', '.body'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    )
  } catch {
    console.warn('Could not fetch GitHub auto-generated release notes; using manifest releaseNotes only.')
  }

  const notes = buildReleaseNotes({ manifest, repo, tag, assetName, sha256, generatedNotes })
  writeFileSync(notesFile, notes, 'utf8')
  console.log(`Verified ${assetPath} (${size} bytes, sha256=${sha256})`)
  writeOutputs({
    asset_path: assetPath,
    notes_file: notesFile,
    sha256
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2]
  if (cmd === 'plan') runPlan()
  else if (cmd === 'prepare') runPrepare()
  else throw Error(`Usage: node scripts/release.mjs <plan|prepare> (got: ${cmd ?? 'none'})`)
}
