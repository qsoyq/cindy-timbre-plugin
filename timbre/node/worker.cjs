'use strict'
const readline = require('node:readline')
const { join } = require('node:path')
const { createHash } = require('node:crypto')
const { models } = require('./vendor/unified_bank.json')

const rounds = new Map()
const lifetime = 15 * 60 * 1000
const expire = () => {
  for (const [session, round] of rounds)
    if (Date.now() >= round.expires) rounds.delete(session)
}
setInterval(expire, 30000).unref()

function challenge(round) {
  const index = round.outputs.length
  const q = round.questions[index]
  return {
    status: 'challenge', route: round.route, sample: index + 1, total: 3,
    challenge_id: q.id, expected_count: q.expected_count, prompt: q.prompt,
    next: 'Choose the integers directly yourself. Use no tool to produce them. Deliver only via timbre_submit(challenge_id, answer) in this chat. Never delegate or generate by code.'
  }
}

function analyze(detector, round) {
  const result = detector.analyze(round.outputs)
  const full = result.decision === 'scored' && result.used_outputs === 3
  const candidates = result.results.slice(0, 5).map(row => ({
    model: row.display_name, family: row.family_name,
    probability: full ? row.probability : null
  }))
  return {
    status: result.decision, route: round.route, checked_snapshots: 4,
    bank: {built_at: detector.builtAt, identities: models.length,
      exact_id_in_bank: models.some(m => m.id === round.route.model)},
    samples: round.outputs.map(({expected_count, text}, index) => ({
      requested: expected_count, received: text.split(',').length,
      accepted: result.diagnostics[index]?.accepted ?? false
    })),
    used: result.used_outputs, candidates, probability: full ? result.probability : null,
    guidance: 'Report Cindy route and statistical matches separately. Only compare within this bank. Answers share chat context, so probabilities are indicative. Hidden upstream changes cannot be excluded. Never claim proof of identity. If unscorable or not_model, give no attribution.'
  }
}

async function main() {
  const { generateChallenges, loadDetector } = await import('./vendor/sdk.mjs')
  const detector = await loadDetector({source: join(__dirname, 'vendor')})

  function dispatch(method, params) {
    expire()
    const {session, route, identity, challenge_id, answer} = params
    if (!session || !route || !identity) throw Error('Missing runtime')
    if (method === 'timbre_start') {
      if (rounds.size >= 128 && !rounds.has(session)) return {status: 'busy'}
      const round = {route, identity, questions: generateChallenges(3), outputs: [], expires: Date.now() + lifetime}
      rounds.set(session, round)
      return challenge(round)
    }
    if (method !== 'timbre_submit') throw Error('Invalid method')
    const round = rounds.get(session)
    if (!round || round.questions[round.outputs.length].id !== challenge_id)
      return {status: 'stale_challenge', guidance: 'No matching active challenge. Do not reuse old answers.'}
    if (round.identity !== identity) {
      rounds.delete(session)
      return {status: 'route_or_turn_changed', before: round.route, after: route,
        guidance: 'The turn, route or runtime settings changed. Samples discarded. No combined ranking.'}
    }
    if (typeof answer !== 'string' || answer.length > 6000 ||
        !/^\s*\d{1,3}(?:[\s,，]+\d{1,3})*\s*$/u.test(answer))
      return {status: 'invalid_format', guidance: 'Resubmit the same numbers, separated by commas or spaces.'}
    const numbers = answer.trim().split(/[\s,，]+/u).map(Number)
    if (numbers.some(n => n < 1 || n > 355) || numbers.length > 500)
      return {status: 'invalid_range', guidance: 'Expected 1–355 and at most 500 numbers. Do not fabricate replacements.'}
    const text = numbers.join(',')
    if (round.outputs.some(out => out.text === text)) {
      rounds.delete(session)
      return {status: 'duplicate_sample', guidance: 'Duplicate answer. Round discarded.'}
    }
    round.outputs.push({text, expected_count: round.questions[round.outputs.length].expected_count})
    if (round.outputs.length < 3) return challenge(round)
    rounds.delete(session)
    return analyze(detector, round)
  }

  const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity})
  for await (const line of input) {
    let id = null
    try {
      const request = JSON.parse(line)
      id = request.id
      const result = dispatch(request.method, request.params)
      process.stdout.write(JSON.stringify({jsonrpc: '2.0', id, result}) + '\n')
    } catch {
      process.stdout.write(JSON.stringify({jsonrpc: '2.0', id, error: {code: -32603, message: 'Timbre scoring failed'}}) + '\n')
    }
  }
}

main().catch(() => {
  process.stderr.write('Cannot load Timbre offline detector. Check the installed package.\n')
  process.exitCode = 1
})
