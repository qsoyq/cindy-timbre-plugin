import { readFileSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const source = join(root, 'node_modules/lmfpd-data')
const sdk = join(root, 'node_modules/lmfpd-sdk')
const target = join(root, 'timbre/node/vendor')
const bank = readFileSync(join(source, 'bundle.json'))
const info = JSON.parse(bank)
if (info.schema !== 'lmfpd-data-v1') throw Error('Unsupported reference bank')
const file = info.files['shared_detector.bin']
const compressed = Buffer.concat(file.parts.map(part => {
  if (basename(part) !== part) throw Error('Invalid bank part')
  return readFileSync(join(source, 'chunks', part))
}))
const detector = zstdDecompressSync(compressed)
if (compressed.length !== file.bytes || createHash('sha256').update(detector).digest('hex') !== file.sha256)
  throw Error('Detector integrity check failed')

mkdirSync(target, { recursive: true })
writeFileSync(join(target, 'shared_detector.bin'), detector)
writeFileSync(join(target, 'unified_bank.json'), bank)
copyFileSync(join(sdk, 'index.js'), join(target, 'sdk.mjs'))
for (const dir of [sdk, source])
  copyFileSync(join(dir, 'LICENSE'), join(target, basename(dir) + '-LICENSE.txt'))
console.log(info.built_at, info.models.length, 'reference identities')
