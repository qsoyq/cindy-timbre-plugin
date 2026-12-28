import { execFileSync } from 'node:child_process'
import { readFileSync, mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

const m = JSON.parse(readFileSync('timbre/ghost.json'))
const files = ['ghost.json', m.entry, m.settingsHtml, 'settings.js', m.node.entry, m.icon, ...Object.values(m.locales),
  ...Object.values(m.readme), ...['sdk.mjs', 'shared_detector.bin', 'unified_bank.json',
    'probes.json', 'gpt-tokenizer-LICENSE.txt', 'lmfpd-data-LICENSE.txt', 'lmfpd-sdk-LICENSE.txt'].map(f => 'node/vendor/' + f)].filter(Boolean)
mkdirSync('dist', {recursive: true})
const out = resolve('dist', m.id + '-' + m.version + '.cindy')
rmSync(out, {force: true})
execFileSync('zip', ['-Xq', out, ...files], {cwd: 'timbre'})
execFileSync('unzip', ['-tq', out])
console.log(out)
