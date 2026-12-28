'use strict'
const readline = require('node:readline')
const { join } = require('node:path')
const { randomUUID, createHmac } = require('node:crypto')
const { models } = require('./vendor/unified_bank.json')
const tokenizer = require('./vendor/probes.json')

const rounds = new Map()
const batches = new Map()
const roundLifetime = 15 * 60 * 1000
const batchLifetime = 25 * 60 * 1000
const batchRenewWindow = 15 * 60 * 1000
const batchMaxLifetime = 45 * 60 * 1000
function extendBatchExpiry(batch, now) {
  if (!batch || batch.result) return
  batch.expires = Math.min(batch.started + batchMaxLifetime, Math.max(batch.expires, now + batchRenewWindow))
}
function expire() {
  for (const store of [rounds, batches])
    for (const [key, value] of store)
      if (Date.now() >= value.expires) store.delete(key)
}
setInterval(expire, 30000).unref()

function normalizeModelId(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .toLowerCase()
    .replace(/^.*\//, '')
    .replace(/:.*$/, '')
    .replace(/(?<!\d)(\d)-(\d)(?!\d)/g, '$1.$2')
}

const bankIndex = new Map()
for (const m of models) {
  const idLower = String(m.id || '').toLowerCase()
  if (idLower) bankIndex.set(idLower, m.id)
  const normId = normalizeModelId(m.id)
  if (normId && !bankIndex.has(normId)) bankIndex.set(normId, m.id)
  const dn = String(m.display_name || '')
  const dnLower = dn.trim().toLowerCase()
  if (dnLower && !bankIndex.has(dnLower)) bankIndex.set(dnLower, m.id)
  if (dn.includes('/')) {
    const parts = dn.split('/')
    const prefixMatch = parts[0].match(/^([a-z-]+?)(?=\d)/i)
    const prefix = prefixMatch ? prefixMatch[1].toLowerCase() : ''
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i].trim()
      if (!part) continue
      const candidate = i > 0 && /^\d/.test(part) && prefix ? prefix + part : part
      const norm = normalizeModelId(candidate)
      if (norm && !bankIndex.has(norm)) bankIndex.set(norm, m.id)
    }
  } else {
    const normDn = normalizeModelId(dn)
    if (normDn && !bankIndex.has(normDn)) bankIndex.set(normDn, m.id)
  }
}

function resolveBankModelId(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const exactLower = raw.trim().toLowerCase()
  if (bankIndex.has(exactLower)) return bankIndex.get(exactLower)
  const norm = normalizeModelId(raw)
  if (bankIndex.has(norm)) return bankIndex.get(norm)
  const undated = norm.replace(/-(?:20\d{2}-?\d{2}-?\d{2})$/, '')
  if (undated !== norm && bankIndex.has(undated)) return bankIndex.get(undated)
  return null
}

function countOutOfRange(raw) {
  let count = 0
  for (const m of String(raw).matchAll(/-?\d+/g)) {
    const n = Number(m[0])
    if (n < 1 || n > 355) count++
  }
  return count
}

function challenge(round) {
  const index = round.outputs.length
  const q = round.questions[index]
  round.issued = Date.now()
  return {
    status: 'challenge', sample: index + 1, total: 3,
    challenge_id: q.id, expected_count: q.expected_count, prompt: q.prompt,
    next: 'Choose the integers directly yourself. Use no tool to produce them. Deliver only via timbre_submit(challenge_id, answer) in this chat. Never delegate or generate by code.'
  }
}

const DEFAULT_MONITOR_RULES = {
  minDeclaredProbability: 0.5,
  baselineWindow: 7,
  baselineDropThreshold: 0.25,
  foreignRunnerUpThreshold: 0.2,
  confirmRounds: 2,
  cooldownMinutes: 120,
  reprobeOnGreyZone: false,
  siblingGroups: []
}

function normalizeMonitorRules(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const clampNum = (v, min, max, fallback) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback
  const clampInt = (v, min, max, fallback) =>
    Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback
  const siblingGroups = Array.isArray(r.siblingGroups)
    ? r.siblingGroups
        .filter(g => Array.isArray(g))
        .map(g => [...new Set(g.map(x => String(x || '').trim()).filter(Boolean))])
        .filter(g => g.length >= 2)
        .slice(0, 32)
    : []
  return {
    minDeclaredProbability: clampNum(r.minDeclaredProbability, 0, 1, DEFAULT_MONITOR_RULES.minDeclaredProbability),
    baselineWindow: clampInt(r.baselineWindow, 3, 30, DEFAULT_MONITOR_RULES.baselineWindow),
    baselineDropThreshold: clampNum(r.baselineDropThreshold, 0.05, 1, DEFAULT_MONITOR_RULES.baselineDropThreshold),
    foreignRunnerUpThreshold: clampNum(r.foreignRunnerUpThreshold, 0.05, 1, DEFAULT_MONITOR_RULES.foreignRunnerUpThreshold),
    confirmRounds: clampInt(r.confirmRounds, 1, 5, DEFAULT_MONITOR_RULES.confirmRounds),
    cooldownMinutes: clampInt(r.cooldownMinutes, 0, 1440, DEFAULT_MONITOR_RULES.cooldownMinutes),
    reprobeOnGreyZone: Boolean(r.reprobeOnGreyZone),
    siblingGroups
  }
}

function canonicalRuleId(raw) {
  return resolveBankModelId(raw) || normalizeModelId(raw)
}

function resolveSiblingSet(declaredId, siblingGroups) {
  const set = new Set()
  if (!declaredId) return set
  const declCanon = canonicalRuleId(declaredId)
  set.add(declCanon)
  for (const group of siblingGroups || []) {
    const resolved = group.map(canonicalRuleId).filter(Boolean)
    if (resolved.includes(declCanon)) {
      for (const id of resolved) set.add(id)
    }
  }
  return set
}

function evaluateAnomaly(result, rawRules, baseline) {
  const rules = normalizeMonitorRules(rawRules)
  const hardStatusReasons = {
    route_or_turn_changed: 'route_drift',
    duplicate_sample: 'duplicate_sample',
    sampling_failed: 'sampling_failed',
    target_timeout: 'target_timeout'
  }
  if (!result || typeof result !== 'object') {
    return { verdict: 'anomaly', severity: 'critical', reasons: ['sampling_failed'], metrics: {} }
  }
  if (hardStatusReasons[result.status]) {
    return {
      verdict: 'anomaly', severity: 'critical',
      reasons: [hardStatusReasons[result.status]],
      metrics: { status: result.status }
    }
  }
  const full = result.status === 'scored' && typeof result.probability === 'number' && Array.isArray(result.candidates) && result.candidates.length > 0
  if (!full) {
    return {
      verdict: 'anomaly', severity: 'critical',
      reasons: ['insufficient_evidence'],
      metrics: { status: result.status ?? 'unscorable', used: result.used ?? 0 }
    }
  }

  const declaredBankId = result.bank?.matched_model_id ?? resolveBankModelId(result.route?.model)
  const top1 = result.candidates[0]
  if (!declaredBankId) {
    return {
      verdict: 'untracked', severity: 'none',
      reasons: ['declared_not_in_bank'],
      metrics: { top1_id: top1.id, top1_prob: top1.probability ?? null }
    }
  }

  const siblingSet = resolveSiblingSet(declaredBankId, rules.siblingGroups)
  const declaredProb = typeof result.declared_probability === 'number'
    ? result.declared_probability
    : (result.candidates.find(c => c.id === declaredBankId)?.probability ?? 0)
  const declaredFamily = result.declared_family ?? result.candidates.find(c => c.id === declaredBankId)?.family ?? null
  const siblingProbSum = result.candidates
    .filter(c => siblingSet.has(canonicalRuleId(c.id)) && typeof c.probability === 'number')
    .reduce((acc, c) => acc + c.probability, 0)
  const top1IsDeclared = top1.id === declaredBankId
  const top1IsSibling = !top1IsDeclared && siblingSet.has(canonicalRuleId(top1.id))

  const baselineCount = Number.isInteger(baseline?.count) ? baseline.count : 0
  const baselineMean = typeof baseline?.meanProb === 'number' && Number.isFinite(baseline.meanProb) ? baseline.meanProb : null
  const baselineDrop = baselineCount >= 3 && baselineMean !== null ? Number((baselineMean - declaredProb).toFixed(6)) : null

  const foreignCandidates = result.candidates.filter(c => {
    if (c.id === declaredBankId) return false
    if (siblingSet.has(canonicalRuleId(c.id))) return false
    if (declaredFamily && c.family && c.family === declaredFamily) return false
    return typeof c.probability === 'number' && c.probability >= rules.foreignRunnerUpThreshold
  })

  const metrics = {
    declared_bank_id: declaredBankId,
    declared_probability: Number(declaredProb.toFixed(6)),
    declared_rank: result.declared_rank ?? null,
    top1_id: top1.id,
    top1_probability: typeof top1.probability === 'number' ? Number(top1.probability.toFixed(6)) : null,
    sibling_probability: Number(Math.min(1, siblingProbSum).toFixed(6)),
    baseline_count: baselineCount,
    baseline_mean: baselineMean !== null ? Number(baselineMean.toFixed(6)) : null,
    baseline_drop: baselineDrop,
    foreign_candidates: foreignCandidates.map(c => ({ id: c.id, family: c.family, probability: Number(c.probability.toFixed(6)) }))
  }

  const criticalReasons = []
  const greyReasons = []

  if (!top1IsDeclared) {
    if (top1IsSibling) {
      if (siblingProbSum < rules.minDeclaredProbability) criticalReasons.push('sibling_group_below_threshold')
      else greyReasons.push('sibling_split')
    } else {
      criticalReasons.push('top_candidate_differs')
    }
  } else if (declaredProb < rules.minDeclaredProbability) {
    if (siblingSet.size > 1 && siblingProbSum >= rules.minDeclaredProbability) {
      greyReasons.push('sibling_split')
    } else {
      criticalReasons.push('declared_prob_below_threshold')
    }
  }

  if (baselineDrop !== null && baselineDrop >= rules.baselineDropThreshold) {
    greyReasons.push('baseline_drop')
  }
  if (foreignCandidates.length > 0) {
    greyReasons.push('foreign_candidate_surge')
  }

  if (criticalReasons.length > 0) {
    return {
      verdict: 'anomaly', severity: 'critical',
      reasons: [...new Set([...criticalReasons, ...greyReasons])],
      metrics
    }
  }
  if (greyReasons.length > 0) {
    return {
      verdict: 'grey_zone', severity: 'warning',
      reasons: [...new Set(greyReasons)],
      metrics
    }
  }
  return { verdict: 'ok', severity: 'none', reasons: [], metrics }
}

function analyze(detector, round) {
  const outputs = round.outputs
  const result = detector.analyze(outputs)
  const full = result.decision === 'scored' && result.used_outputs === 3 &&
    result.probability_status === 'reference_calibrated'
  const candidates = result.results.slice(0, 5).map(row => ({
    id: row.model, model: row.display_name, family: row.family_name,
    score: typeof row.score === 'number' ? Number(row.score.toFixed(6)) : null,
    probability: full ? row.probability : null
  }))
  const rankings = [[1],[2],[3],[1,2],[1,3],[2,3]].map(samples => {
    const subset = detector.analyze(samples.map(n => outputs[n - 1]))
    const ids = subset.results.map(r => r.model)
    return {
      samples, status: subset.decision, used: subset.used_outputs,
      top: ids.slice(0, 5), joint_candidate_ranks: candidates.map(c => ids.indexOf(c.id) + 1 || null)
    }
  })
  const finished = Date.now()
  const resolvedId = resolveBankModelId(round.route.model)
  const exact = resolvedId !== null
  const declaredIdx = exact ? result.results.findIndex(r => r.model === resolvedId) : -1
  const declaredRow = declaredIdx >= 0 ? result.results[declaredIdx] : null
  const match = full && exact && candidates.length ? candidates[0].id === resolvedId : null
  return {
    status: result.decision, route: round.route, checked_snapshots: 4,
    mode: round.mode, started_at: new Date(round.started).toISOString(),
    finished_at: new Date(finished).toISOString(), elapsed_ms: Math.max(0, finished - round.started),
    bank: {
      built_at: detector.builtAt, identities: models.length,
      exact_id_in_bank: exact, matched_model_id: resolvedId
    },
    samples: outputs.map(({ expected_count, parsed_count, out_of_range, elapsed_ms }, index) => ({
      requested: expected_count, received: parsed_count,
      used_count: result.diagnostics[index]?.accepted ? Math.min(parsed_count, expected_count) : 0,
      out_of_range, elapsed_ms,
      accepted: result.diagnostics[index]?.accepted ?? false
    })),
    used: result.used_outputs, sequence: result.sequence ?? null,
    rankings, candidates, probability: full ? result.probability : null,
    declared_probability: full && declaredRow ? declaredRow.probability : null,
    declared_rank: declaredIdx >= 0 ? declaredIdx + 1 : null,
    declared_family: declaredRow ? declaredRow.family_name : null,
    matches_declared: match,
    alerts: match === false ? ['top_candidate_differs'] : full ? [] : ['insufficient_evidence'],
    guidance: 'Separate the observed route from offline matches. Subsets are uncalibrated. Only interpret joint probability within this bank. Shared context or hidden upstream changes can bias results. Never infer traffic shares or proof of identity. No attribution for not_model or unscorable.'
  }
}

// Only a completed summary survives a batch. Raw samples are discarded once scored.
function finishBatch(batch, result) {
  batch.result = result
  delete batch.outputs
  delete batch.questions
  delete batch.runs
  return result
}

function checkTokenizer(observed) {
  if (observed === undefined) return {
    status: 'needs_counts', probes: tokenizer.texts,
    next: 'Supply actual input token counts for these exact strings in order, with identical framing. Do not estimate or use the whole chat context.'
  }
  if (!Array.isArray(observed) || observed.length !== tokenizer.texts.length ||
      !observed.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 10000000))
    return { status: 'invalid_counts' }
  const comparisons = Object.entries(tokenizer.counts).map(([encoding, counts]) => {
    const offsets = counts.map((n, i) => observed[i] - n)
    return {
      encoding, counts, overhead: offsets[0],
      compatible: offsets[0] >= 0 && offsets.every(n => n === offsets[0])
    }
  })
  const matches = comparisons.filter(c => c.compatible).map(c => c.encoding)
  return {
    status: matches.length === 1 ? 'compatible' : matches.length ? 'ambiguous' : 'no_match',
    matches, comparisons,
    guidance: 'An encoding may be shared by many models. Compare with your trusted baseline separately. This does not modify fingerprint scores.'
  }
}

async function main() {
  const { generateChallenges, loadDetector, parseNumbers } = await import('./vendor/sdk.mjs')
  const detector = await loadDetector({ source: join(__dirname, 'vendor') })

  function dispatch(method, params) {
    expire()
    const safeParams = params && typeof params === 'object' ? params : {}
    if (method === 'timbre_tokenizer') return checkTokenizer(safeParams.counts)
    if (method === 'provider_alias') {
      const salt = safeParams.salt || randomUUID()
      const rawProvider = safeParams.provider
      if (!rawProvider || typeof rawProvider !== 'string') throw Error('Missing provider')
      return { salt, alias: createHmac('sha256', salt).update(rawProvider).digest('hex').slice(0, 12) }
    }
    if (method === 'monitor_challenges') {
      const questions = generateChallenges(3)
      return {
        questions: questions.map(({ id, expected_count, prompt }) => ({ id, expected_count, prompt }))
      }
    }
    if (method === 'evaluate_anomaly') {
      return evaluateAnomaly(safeParams.result, safeParams.rules, safeParams.baseline)
    }
    if (method === 'monitor_score') {
      const mRoute = safeParams.route
      const rawOutputs = safeParams.outputs
      if (!mRoute || !Array.isArray(rawOutputs) || rawOutputs.length !== 3) throw Error('Invalid monitor score payload')
      const prepared = []
      for (let i = 0; i < 3; i++) {
        const entry = rawOutputs[i] || {}
        const rawText = typeof entry.text === 'string' ? entry.text.slice(0, 20000) : ''
        const expectedCount = Number.isInteger(entry.expected_count) && entry.expected_count > 0 ? entry.expected_count : 300
        const parsed = parseNumbers(rawText)
        const fullNormalized = parsed.join(',')
        const normalized = parsed.slice(0, expectedCount).join(',')
        if (fullNormalized && prepared.some(out => out.fullNormalized === fullNormalized || out.normalized === normalized)) {
          const dupResult = {
            status: 'duplicate_sample', mode: 'monitor', route: mRoute,
            started_at: new Date(safeParams.started ?? Date.now()).toISOString(),
            finished_at: new Date().toISOString(),
            elapsed_ms: Math.max(0, Date.now() - (safeParams.started ?? Date.now())),
            guidance: 'Duplicate answer across isolated monitor samples. Run discarded.'
          }
          return { result: dupResult, evaluation: evaluateAnomaly(dupResult, safeParams.rules, safeParams.baseline) }
        }
        prepared.push({
          text: rawText, fullNormalized, normalized, parsed_count: parsed.length,
          out_of_range: countOutOfRange(rawText), expected_count: expectedCount,
          elapsed_ms: Math.max(0, Number.isFinite(entry.elapsed_ms) ? Math.round(entry.elapsed_ms) : 0)
        })
      }
      const scored = analyze(detector, {
        mode: 'monitor',
        route: mRoute,
        started: safeParams.started ?? Date.now(),
        outputs: prepared
      })
      const evaluation = evaluateAnomaly(scored, safeParams.rules, safeParams.baseline)
      return { result: scored, evaluation }
    }
    const { session, route, identity, challenge_id, answer } = safeParams
    if (!session || !route || !identity) throw Error('Missing runtime')
    const now = Date.now()
    if (method === 'provider') {
      const salt = params.salt || randomUUID()
      let rawProvider = params.provider
      if (!rawProvider && params.batchId) {
        const batch = batches.get(session)
        if (batch && batch.id === params.batchId) rawProvider = batch.provider
      }
      if (!rawProvider || typeof rawProvider !== 'string') throw Error('Missing provider')
      return { salt, alias: createHmac('sha256', salt).update(rawProvider).digest('hex').slice(0, 12) }
    }
    if (method === 'batch_status' || method === 'batch_abort') {
      const batch = batches.get(session)
      if (!batch || (params.id && batch.id !== params.id)) return { status: 'no_batch' }
      if (batch.result) return batch.result
      if (method === 'batch_abort') return finishBatch(batch, { status: params.reason || 'dispatch_failed' })
      if (params.revealed === true) batch.hidden = false
      extendBatchExpiry(batch, now)
      return { status: 'running', completed: batch.outputs.filter(Boolean).length, total: 3, hidden: batch.hidden }
    }
    if (method === 'batch_begin') {
      const old = batches.get(session)
      if (old && !old.result) return { status: 'already_running' }
      if (batches.size >= 32) return { status: 'busy' }
      const children = params.children
      if (!Array.isArray(children) || children.length !== 3 || new Set(children).size !== 3 ||
          children.some(id => !id || id === session)) return { status: 'invalid_tasks' }
      const questions = generateChallenges(3)
      const batch = {
        id: randomUUID(), mode: 'isolated',
        pinnedKey: params.pinnedKey, pinnedRoute: params.pinnedRoute,
        hidden: Boolean(params.hidden), autoArchive: Boolean(params.hidden),
        visibleForPermission: Boolean(params.visibleForPermission),
        cardCallId: null, cardFinalized: false,
        provider: params.provider,
        route, started: now, expires: now + batchLifetime,
        outputs: [null, null, null], questions, children, runs: null, result: null
      }
      batches.set(session, batch)
      return {
        status: 'ready', id: batch.id,
        questions: questions.map(({ id, expected_count, prompt }) => ({ id, expected_count, prompt }))
      }
    }
    if (method === 'batch_attach_runs') {
      const batch = batches.get(session)
      if (!batch || batch.id !== params.id || batch.result) return { status: 'no_batch' }
      batch.runs = params.runs
      if (typeof params.cardCallId === 'string' && params.cardCallId) batch.cardCallId = params.cardCallId
      extendBatchExpiry(batch, now)
      return { status: 'attached' }
    }
    if (method === 'batch_poll_state') {
      const batch = batches.get(session)
      if (!batch) return { status: 'no_batch' }
      if (batch.result) return {
        status: 'done', id: batch.id,
        cardCallId: batch.cardCallId ?? null,
        cardFinalized: Boolean(batch.cardFinalized),
        result: batch.result
      }
      extendBatchExpiry(batch, now)
      return {
        status: 'pending', id: batch.id, route: batch.route,
        pinnedKey: batch.pinnedKey, pinnedRoute: batch.pinnedRoute,
        hidden: batch.hidden, autoArchive: batch.autoArchive,
        visibleForPermission: batch.visibleForPermission,
        cardCallId: batch.cardCallId ?? null,
        children: batch.children,
        runs: (batch.runs || []).filter(r => !batch.outputs[r.index])
      }
    }
    if (method === 'batch_submit_sample') {
      const batch = batches.get(session)
      if (!batch || batch.id !== params.id) return { status: 'no_batch' }
      if (batch.result) return { status: 'done', id: batch.id, result: batch.result }
      const index = params.index
      if (!Number.isInteger(index) || index < 0 || index > 2) throw Error('Invalid sample index')
      if (params.routeChanged || params.childPinnedKey !== batch.pinnedKey) {
        return {
          status: 'finished', id: batch.id,
          result: finishBatch(batch, {
            status: 'route_or_turn_changed', mode: 'isolated',
            before: batch.route, after: params.childRoute ?? null,
            guidance: 'Isolated task route or runtime changed. Batch discarded. No combined ranking.'
          })
        }
      }
      if (batch.outputs[index]) {
        return { status: 'running', completed: batch.outputs.filter(Boolean).length, total: 3, hidden: batch.hidden }
      }
      const rawText = typeof params.text === 'string' ? params.text.slice(0, 20000) : ''
      const q = batch.questions[index]
      const parsed = parseNumbers(rawText)
      const fullNormalized = parsed.join(',')
      const normalized = parsed.slice(0, q.expected_count).join(',')
      if (fullNormalized && batch.outputs.some(out => out && (out.fullNormalized === fullNormalized || out.normalized === normalized))) {
        return {
          status: 'finished', id: batch.id,
          result: finishBatch(batch, {
            status: 'duplicate_sample', mode: 'isolated', route: batch.route,
            guidance: 'Duplicate answer across isolated samples. Batch discarded.'
          })
        }
      }
      batch.outputs[index] = {
        text: rawText, fullNormalized, normalized, parsed_count: parsed.length,
        out_of_range: countOutOfRange(rawText), expected_count: q.expected_count,
        elapsed_ms: Math.max(0, Number.isFinite(params.elapsed_ms) ? Math.round(params.elapsed_ms) : 0)
      }
      const completed = batch.outputs.filter(Boolean).length
      if (completed < 3) return { status: 'running', completed, total: 3, hidden: batch.hidden }
      return { status: 'finished', id: batch.id, result: finishBatch(batch, analyze(detector, batch)) }
    }
    if (method === 'batch_fail_child') {
      const batch = batches.get(session)
      if (!batch || batch.id !== params.id) return { status: 'no_batch' }
      if (batch.result) return { status: 'done', id: batch.id, result: batch.result }
      return {
        status: 'finished', id: batch.id,
        result: finishBatch(batch, {
          status: 'sampling_failed', mode: 'isolated', route: batch.route,
          failed_sample: (params.index ?? 0) + 1, run_status: params.run_status || 'failed',
          guidance: 'An isolated sampling task ended without completing. Start a new isolated check if needed.'
        })
      }
    }
    if (method === 'batch_set_meta') {
      const batch = batches.get(session)
      if (!batch || batch.id !== params.id || !batch.result) return { status: 'no_batch' }
      if (params.history !== undefined) batch.result.history = params.history
      if (params.notified !== undefined) batch.result.notified = params.notified
      if (params.cardFinalized === true) batch.cardFinalized = true
      delete batch.provider
      return batch.result
    }
    const round = rounds.get(session)
    if (method === 'timbre_start') {
      if (rounds.size >= 128 && !round) return { status: 'busy' }
      const current = {
        route, identity, mode: 'chat', started: params.started ?? now,
        questions: generateChallenges(3), outputs: [], expires: now + roundLifetime
      }
      rounds.set(session, current)
      return challenge(current)
    }
    if (method !== 'timbre_submit') throw Error('Invalid method')
    const index = round?.outputs?.length
    if (!round?.identity || !round.questions[index] || round.questions[index].id !== challenge_id)
      return { status: 'stale_challenge', guidance: 'No matching active challenge. Do not reuse old answers.' }
    const discard = result => {
      rounds.delete(session)
      return result
    }
    if (round.identity !== identity)
      return discard({
        status: 'route_or_turn_changed', before: round.route, after: route,
        guidance: 'Route or runtime changed. Samples discarded. No combined ranking.'
      })
    if (typeof answer !== 'string' || answer.length > 12000)
      return { status: 'invalid_format', guidance: 'Response is too long or invalid. Resubmit your direct integer choices.' }
    const parsed = parseNumbers(answer)
    if (parsed.length === 0) {
      if (/-?\d+/.test(answer))
        return { status: 'invalid_range', guidance: 'Expected integers in 1–355. Do not fabricate replacements.' }
      return { status: 'invalid_format', guidance: 'No integers found. Resubmit your direct integer choices.' }
    }
    const expected_count = round.questions[index].expected_count
    const fullNormalized = parsed.join(',')
    const normalized = parsed.slice(0, expected_count).join(',')
    if (round.outputs.some(out => out.fullNormalized === fullNormalized || out.normalized === normalized))
      return discard({ status: 'duplicate_sample', guidance: 'Duplicate answer. Round discarded.' })
    round.outputs[index] = {
      text: answer, fullNormalized, normalized, parsed_count: parsed.length,
      out_of_range: countOutOfRange(answer), expected_count,
      elapsed_ms: Math.max(0, now - round.issued)
    }
    if (round.outputs.length < 3) return challenge(round)
    return discard(analyze(detector, round))
  }

  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of input) {
    let id = null
    try {
      const request = JSON.parse(line)
      id = request.id
      const result = dispatch(request.method, request.params)
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Timbre scoring failed' } }) + '\n')
    }
  }
}

main().catch(() => {
  process.stderr.write('Cannot load Timbre offline detector. Check the installed package.\n')
  process.exitCode = 1
})
