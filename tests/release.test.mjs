import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildReleaseNotes,
  compareSemver,
  evaluateRelease,
  parseSemver,
  validateManifest,
  verifyPackageAsset
} from '../scripts/release.mjs'

const currentManifest = JSON.parse(readFileSync('timbre/ghost.json', 'utf8'))

test('current timbre/ghost.json satisfies release manifest requirements', () => {
  const info = validateManifest(currentManifest)
  assert.equal(info.id, 'timbre')
  assert.ok(parseSemver(info.version))
  assert.ok(info.releaseNotes.length > 0)
})

test('semver parser and comparator enforce strict versions and prerelease precedence', () => {
  assert.equal(parseSemver('v1.2.0'), null)
  assert.equal(parseSemver('01.2.0'), null)
  assert.equal(parseSemver('1.2'), null)
  assert.equal(parseSemver('1.2.0+build.1'), null)
  assert.ok(parseSemver('1.2.0'))
  assert.ok(parseSemver('1.2.0-rc.1'))
  assert.equal(compareSemver('1.2.0', '1.1.0'), 1)
  assert.equal(compareSemver('1.2.0', '1.2.0'), 0)
  assert.equal(compareSemver('1.1.0', '1.2.0'), -1)
  assert.equal(compareSemver('1.2.0', '1.2.0-rc.1'), 1)
  assert.equal(compareSemver('1.2.0-rc.2', '1.2.0-rc.10'), -1)
  assert.equal(compareSemver('1.2.0-alpha.1', '1.2.0-beta'), -1)
})

test('validateManifest fails closed on invalid id, version or empty releaseNotes', () => {
  assert.throws(() => validateManifest({ ...currentManifest, id: 'Bad_ID' }))
  assert.throws(() => validateManifest({ ...currentManifest, version: 'v1.2.0' }))
  assert.throws(() => validateManifest({ ...currentManifest, releaseNotes: '   ' }))
  assert.throws(() => validateManifest({ ...currentManifest, minCindyVersion: '' }))
})

test('evaluateRelease publishes only on strictly newer version with no existing tag or release', () => {
  const base = { ...currentManifest, version: '1.2.0' }
  const prev = { ...currentManifest, version: '1.1.0' }

  const bump = evaluateRelease({
    currentManifest: base,
    beforeManifest: prev,
    existingTags: ['v1.1.0'],
    existingReleaseTags: ['v1.1.0']
  })
  assert.equal(bump.shouldRelease, true)
  assert.equal(bump.tag, 'v1.2.0')
  assert.equal(bump.title, `${base.name} v1.2.0`)
  assert.equal(bump.assetName, 'timbre-1.2.0.cindy')
  assert.equal(bump.prerelease, false)
  assert.equal(bump.markLatest, true)

  // Unchanged version (docs/refactor PR on main) skips safely
  const unchanged = evaluateRelease({
    currentManifest: base,
    beforeManifest: base,
    existingTags: ['v1.1.0'],
    existingReleaseTags: ['v1.1.0']
  })
  assert.equal(unchanged.shouldRelease, false)
  assert.equal(unchanged.reason, 'version_unchanged')

  // Downgrade / revert skips safely even if tag were absent
  const downgrade = evaluateRelease({
    currentManifest: prev,
    beforeManifest: base,
    existingTags: [],
    existingReleaseTags: []
  })
  assert.equal(downgrade.shouldRelease, false)
  assert.equal(downgrade.reason, 'version_not_increased')

  // Existing tag or existing release (including draft) skips safely
  assert.equal(evaluateRelease({
    currentManifest: base,
    beforeManifest: prev,
    existingTags: ['v1.1.0', 'v1.2.0'],
    existingReleaseTags: ['v1.1.0']
  }).reason, 'tag_exists')

  assert.equal(evaluateRelease({
    currentManifest: base,
    beforeManifest: prev,
    existingTags: ['v1.1.0'],
    existingReleaseTags: ['v1.1.0', 'v1.2.0']
  }).reason, 'release_exists')

  // Prerelease is marked prerelease and not Latest
  const pre = evaluateRelease({
    currentManifest: { ...currentManifest, version: '1.3.0-rc.1' },
    beforeManifest: base,
    existingTags: ['v1.1.0', 'v1.2.0'],
    existingReleaseTags: ['v1.1.0', 'v1.2.0']
  })
  assert.equal(pre.shouldRelease, true)
  assert.equal(pre.prerelease, true)
  assert.equal(pre.markLatest, false)

  // Patch below an already-published higher stable tag does not steal Latest
  const maintenance = evaluateRelease({
    currentManifest: { ...currentManifest, version: '1.1.1' },
    beforeManifest: prev,
    existingTags: ['v1.1.0', 'v1.2.0'],
    existingReleaseTags: ['v1.1.0', 'v1.2.0']
  })
  assert.equal(maintenance.shouldRelease, true)
  assert.equal(maintenance.markLatest, false)
})

test('verifyPackageAsset checks zip integrity, embedded ghost.json parity and sha256', () => {
  const dir = mkdtempSync(join(tmpdir(), 'timbre-release-test-'))
  try {
    const manifestPath = join(dir, 'ghost.json')
    writeFileSync(manifestPath, JSON.stringify({ id: 'timbre', version: '1.2.0' }))
    const goodZip = join(dir, 'timbre-1.2.0.cindy')
    execFileSync('zip', ['-Xq', goodZip, 'ghost.json'], { cwd: dir })

    const verified = verifyPackageAsset(goodZip, { ...currentManifest, version: '1.2.0' })
    assert.match(verified.sha256, /^[0-9a-f]{64}$/)
    assert.ok(verified.size > 0)

    // Mismatched version inside archive fails closed
    assert.throws(
      () => verifyPackageAsset(goodZip, { ...currentManifest, version: '1.2.1' }),
      /Package manifest mismatch/
    )

    // Missing archive fails closed
    assert.throws(() => verifyPackageAsset(join(dir, 'missing.cindy'), currentManifest))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildReleaseNotes formats manifest notes, asset, sha256 and optional generated changelog', () => {
  const sha = 'a'.repeat(64)
  const notes = buildReleaseNotes({
    manifest: currentManifest,
    repo: 'qsoyq/cindy-timbre-plugin',
    tag: `v${currentManifest.version}`,
    assetName: `timbre-${currentManifest.version}.cindy`,
    sha256: sha,
    generatedNotes: "## What's Changed\n* PR #2"
  })
  assert.match(notes, /### 更新内容/)
  assert.ok(notes.includes(currentManifest.releaseNotes))
  assert.ok(notes.includes(`timbre-${currentManifest.version}.cindy`))
  assert.ok(notes.includes(`SHA-256 \`${sha}\``))
  assert.ok(notes.includes(`https://github.com/qsoyq/cindy-timbre-plugin/blob/v${currentManifest.version}/README.md`))
  assert.ok(notes.includes("## What's Changed"))
})
