'use strict'
const readline = require('node:readline')
const { join } = require('node:path')
const { randomUUID, createHmac } = require('node:crypto')
const { models } = require('./vendor/unified_bank.json')
const tokenizer = require('./vendor/probes.json')

const rounds = new Map()
const batches = new Map()
const lifetime = 15 * 60 * 1000
function expire() {
  for (const store of [rounds, batches])
    for (const [key, value] of store)
      if (Date.now() >= value.expires) store.delete(key)
}
setInterval(expire, 30000).unref()

function challenge(round) {
  const index = round.index ?? round.outputs.length
  const q = round.questions[index]
  round.issued = Date.now()
  return {
    status: 'challenge', route: round.route, sample: index + 1, total: 3,
    challenge_id: q.id, expected_count: q.expected_count, prompt: q.prompt,
    next: 'Choose the integers directly yourself. Use no tool to produce them. Deliver only via timbre_submit(challenge_id, answer) in this chat. Never delegate or generate by code.'
  }
}

function analyze(detector, round) {
  const outputs = round.outputs
  const result = detector.analyze(outputs)
  const full = result.decision === 'scored' && result.used_outputs === 3 &&
    result.probability_status === 'reference_calibrated'
  const candidates = result.results.slice(0, 5).map(row => ({
    id: row.model, model: row.display_name, family: row.family_name,
    probability: full ? row.probability : null
  }))
  const rankings = [[1],[2],[3],[1,2],[1,3],[2,3]].map(samples => {
    const subset = detector.analyze(samples.map(n => outputs[n-1]))
    const ids = subset.results.map(r => r.model)
    return {samples, status: subset.decision, used: subset.used_outputs,
      top: ids.slice(0, 5), joint_candidate_ranks: candidates.map(c => ids.indexOf(c.id) + 1 || null)}
  })
  const finished = Date.now()
  const exact = models.some(m => m.id === round.route.model)
  const match = full && exact ? candidates[0].id === round.route.model : null
  return {
    status: result.decision, route: round.route, checked_snapshots: round.mode === 'isolated' ? 7 : 4,
    mode: round.mode, started_at: new Date(round.started).toISOString(),
    finished_at: new Date(finished).toISOString(), elapsed_ms: Math.max(0, finished - round.started),
    bank: {built_at: detector.builtAt, identities: models.length, exact_id_in_bank: exact},
    samples: outputs.map(({expected_count, text, elapsed_ms}, index) => ({
      requested: expected_count, received: text.split(',').length, elapsed_ms,
      accepted: result.diagnostics[index]?.accepted ?? false
    })),
    used: result.used_outputs, rankings, candidates, probability: full ? result.probability : null,
    matches_declared: match, alerts: match === false ? ['top_candidate_differs'] :
      full ? [] : ['insufficient_evidence'],
    guidance: 'Separate the observed route from offline matches. Subsets are uncalibrated. Only interpret joint probability within this bank. Shared context or hidden upstream changes can bias results. Never infer traffic shares or proof of identity. No attribution for not_model or unscorable.'
  }
}

// Only a completed summary survives a batch. Child tasks never see another answer.
function finish(batch, result) {
  batch.result = result
  for (const id of batch.children)
    if (rounds.get(id)?.batch === batch) rounds.delete(id)
  delete batch.outputs
  delete batch.questions
  return result
}

function checkTokenizer(observed) {
  if (observed === undefined) return {status:'needs_counts', probes: tokenizer.texts,
    next:'Supply actual input token counts for these exact strings in order, with identical framing. Do not estimate or use the whole chat context.'}
  if (!Array.isArray(observed) || observed.length !== tokenizer.texts.length ||
      !observed.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 10000000))
    return {status:'invalid_counts'}
  const comparisons = Object.entries(tokenizer.counts).map(([encoding, counts]) => {
    const offsets = counts.map((n, i) => observed[i] - n)
    return {encoding, counts, overhead: offsets[0],
      compatible: offsets[0] >= 0 && offsets.every(n => n === offsets[0])}
  })
  const matches = comparisons.filter(c => c.compatible).map(c => c.encoding)
  return {status: matches.length === 1 ? 'compatible' : matches.length ? 'ambiguous' : 'no_match',
    matches, comparisons, guidance:'An encoding may be shared by many models. Compare with your trusted baseline separately. This does not modify fingerprint scores.'}
}

async function main() {
  const { generateChallenges, loadDetector } = await import('./vendor/sdk.mjs')
  const detector = await loadDetector({source: join(__dirname, 'vendor')})

  function dispatch(method, params) {
    expire()
    const {session, route, identity, sourceKey, challenge_id, answer} = params
    if (method === 'timbre_tokenizer') return checkTokenizer(params.counts)
    if (!session || !route || !identity) throw Error('Missing runtime')
    const now = Date.now()
    if (method === 'provider') {
      const salt = params.salt || randomUUID()
      return {salt, alias: createHmac('sha256', salt).update(params.provider).digest('hex').slice(0, 12)}
    }
    if (method === 'batch_status' || method === 'batch_abort') {
      const batch = batches.get(session)
      if (!batch || (params.id && batch.id !== params.id)) return {status:'no_batch'}
      if (batch.result) return batch.result
      if (method === 'batch_abort') return finish(batch, {status:'dispatch_failed'})
      return {status:'running', completed:batch.outputs.filter(Boolean).length, total:3}
    }
    if (method === 'batch_begin') {
      const old = batches.get(session)
      if (old && !old.result) return {status:'already_running'}
      if (batches.size >= 32 || rounds.size > 125) return {status:'busy'}
      const batch = {id:randomUUID(), mode:'isolated', sourceKey, route, started:now,
        expires:now+lifetime, outputs:[], questions:generateChallenges(3), children:params.children}
      if (batch.children.length !== 3 || new Set(batch.children).size !== 3 ||
          batch.children.some(id => !id || id === session || rounds.has(id))) return {status:'invalid_tasks'}
      batches.set(session,batch)
      batch.children.forEach((id,index) => rounds.set(id,{batch,index,expires:batch.expires}))
      return {status:'ready',id:batch.id}
    }
    const round = rounds.get(session)
    if (method === 'timbre_sample') {
      if (!round?.batch || round.identity) return {status:'no_pending_sample'}
      if (round.batch.sourceKey !== sourceKey)
        return finish(round.batch,{status:'route_or_turn_changed', before:round.batch.route, after:route})
      Object.assign(round,{identity, route, questions:round.batch.questions})
      return challenge(round)
    }
    if (method === 'timbre_start') {
      if (round?.batch || (rounds.size >= 128 && !round)) return {status: 'busy'}
      const current = {route, identity, mode:'chat', started:params.started ?? now,
        questions:generateChallenges(3), outputs:[], expires:now+lifetime}
      rounds.set(session,current)
      return challenge(current)
    }
    if (method !== 'timbre_submit') throw Error('Invalid method')
    const index = round?.index ?? round?.outputs?.length
    if (!round?.identity || round.questions[index].id !== challenge_id)
      return {status:'stale_challenge', guidance:'No matching active challenge. Do not reuse old answers.'}
    const discard = result => {
      rounds.delete(session)
      return round.batch ? finish(round.batch, result) : result
    }
    if (round.identity !== identity)
      return discard({status:'route_or_turn_changed', before:round.route, after:route,
        guidance:'Route or runtime changed. Samples discarded. No combined ranking.'})
    if (typeof answer !== 'string' || answer.length > 6000 ||
        !/^\s*\d{1,3}(?:[\s,，]+\d{1,3})*\s*$/u.test(answer))
      return {status:'invalid_format', guidance:'Resubmit the same numbers, separated by commas or spaces.'}
    const numbers = answer.trim().split(/[\s,，]+/u).map(Number)
    if (numbers.some(n => n < 1 || n > 355) || numbers.length > 500)
      return {status:'invalid_range', guidance:'Expected 1–355 and at most 500 numbers. Do not fabricate replacements.'}
    const text = numbers.join(',')
    const owner = round.batch || round
    if (owner.outputs.some(out => out.text === text))
      return discard({status:'duplicate_sample', guidance:'Duplicate answer. Round discarded.'})
    owner.outputs[index] = {text, expected_count:round.questions[index].expected_count,
      elapsed_ms:Math.max(0,now-round.issued)}
    if (round.batch) rounds.delete(session)
    if (owner.outputs.filter(Boolean).length < 3)
      return round.batch ? {status:'sample_received'} : challenge(round)
    return discard(analyze(detector,owner))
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
