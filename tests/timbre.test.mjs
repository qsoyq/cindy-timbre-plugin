import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import vm from 'node:vm'
import { once } from 'node:events'

const read = file => readFileSync('timbre/' + file, 'utf8')
const manifest = JSON.parse(read('ghost.json'))
const worker = spawn(process.execPath, ['timbre/' + manifest.node.entry], {
  stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, NODE_OPTIONS: '--no-warnings' }
})
const lines = createInterface({ input: worker.stdout })
after(() => { worker.stdin.end(); worker.kill() })
let serial = 0
const BACKGROUND_RPC_METHODS = new Set(['monitor_challenges', 'monitor_score', 'evaluate_anomaly', 'provider_alias'])
async function rpc({ method, params, callId, cancelWithCall }) {
  if (!BACKGROUND_RPC_METHODS.has(method)) assert.ok(callId && cancelWithCall)
  const id = ++serial
  const next = once(lines, 'line')
  worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  const msg = JSON.parse((await next)[0])
  assert.equal(msg.id, id)
  assert.ok(!msg.error)
  return { ok: true, result: msg.result }
}

function memory() {
  let value = '{}'
  return {
    read: () => JSON.parse(value),
    fetch: async (path, options) => {
      assert.equal(path, '/kv')
      if (options) {
        assert.equal(options.method, 'PUT')
        assert.ok(Buffer.byteLength(options.body) <= 65536)
        value = options.body
      }
      return { ok: true, json: async () => JSON.parse(value) }
    }
  }
}

function assertSanitizerSafeCard(card) {
  assert.equal(card.type, 'card-update')
  assert.equal(card.v, 2)
  assert.ok(typeof card.html === 'string' && card.html.length > 0)
  assert.ok(Buffer.byteLength(card.html, 'utf8') < 32 * 1024)
  assert.ok(card.height >= 1 && card.height <= 900)
  assert.doesNotMatch(card.html, /<script|<svg|<iframe|!important|url\s*\(|\sclass=|secret-|unused|future/i)
}

function makeRuntime(id, overrides = {}) {
  return {
    ok: true, session_id: id, active: true, turn_generation: 1, generation: 3,
    effective: {
      model: 'model-a', provider_id: 'secret-provider',
      provider_device_id: 'share:secret-device', harness: 'codex', effort: 'high', fast: false,
      ...(overrides.effective || {})
    },
    route_source: {
      kind: 'share', provider_device_id: 'share:secret-device',
      model_group: { name: 'Smart', id: 'secret-group' },
      managed_by: 'model-group', account_id: 'secret-slot',
      ...(overrides.route_source || {})
    },
    baseline: { model: 'unused' },
    pending: { profile: { model: 'future' } },
    ...overrides.top
  }
}

function chat(id, env = {}) {
  let listener, response, denied = false
  const runtime = makeRuntime(id)
  const childRuntimes = env.childRuntimes || new Map()
  const cards = env.cards || []
  const routineRequests = env.routineRequests || []
  const mem = env.fetch ? null : memory()
  const cindy = {
    host: {
      call: async (server, tool, args) => {
        if (server === 'cindy_scheduler') return env.scheduler(tool, args)
        if (server === 'cindy_helper' && tool === 'get_provider_group') {
          if (typeof env.getProviderGroup === 'function') return env.getProviderGroup(args)
          return { isError: true, content: [{ type: 'text', text: '{}' }] }
        }
        assert.deepEqual([server, tool], ['cindy_helper', 'get_session_runtime'])
        if (args.session_id === id) {
          return { isError: denied, content: [{ type: 'text', text: JSON.stringify(runtime) }] }
        }
        const childRt = childRuntimes.get(args.session_id)
        if (!childRt) return { isError: true, content: [{ type: 'text', text: '{}' }] }
        return { isError: !!childRt.isError, content: [{ type: 'text', text: JSON.stringify(childRt.runtime ?? childRt) }] }
      }
    },
    tasks: env.tasks,
    node: { request: rpc },
    onHostMessage: fn => { listener = fn },
    request: async () => ({ context: { locale: env.locale || 'zh-CN' } }),
    send: msg => {
      if (msg.type === 'notify') { env.notifications?.push(msg); return { ok: true } }
      if (msg.type === 'card-update') { cards.push(msg); return { ok: true } }
      if (msg.type === 'routine-request') { routineRequests.push(msg); return { ok: true, accepted: 1, duplicate: false } }
      response = msg
    }
  }
  const sandbox = {
    cindy,
    TextEncoder,
    fetch: env.fetch ?? mem.fetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    __TIMBRE_SKIP_BOOT__: env.boot === true ? false : true,
    __TIMBRE_EXPORT_INTERNALS__: env.exportInternals === true,
    __TIMBRE_TEST_POLL_MS__: env.pollMs ?? 0
  }
  vm.runInNewContext(read(manifest.entry), sandbox)
  let callSeq = 0
  async function call(tool, args = {}) {
    response = null
    const callId = 'call-' + id + '-' + (++callSeq)
    await listener({ type: 'tool-call', tool, callId, args: { session_context: { session_id: id }, ...args } })
    assert.doesNotMatch(JSON.stringify(response), /secret-|unused|future/)
    return JSON.parse(JSON.stringify(response.ok ? response.result : response))
  }
  return {
    runtime, cards, childRuntimes, routineRequests, internals: sandbox.__TIMBRE_INTERNALS__,
    mem, call, deny: () => { denied = true },
    start: () => call('timbre_start'),
    submit: (q, answer) => call('timbre_submit', { challenge_id: q.challenge_id, answer })
  }
}

// Deterministic fixtures exercise the scoring pipeline only. They identify no live model.
const fixture = (q, n) => Array.from({ length: q.expected_count ?? q }, (_, i) =>
  1 + (i * 47 + i * i * 11 + n * 67) % 120 + (i % 2 ? 200 : 0)).join(',')

test('manifest and both languages agree on tools, permissions and card capability', () => {
  assert.deepEqual(manifest.agent.hostTools, ['control', 'scheduler', 'usage'])
  assert.equal(manifest.version, '1.3.1')
  assert.equal(manifest.launch, 'resident')
  assert.equal(manifest.githubRelease, 'qsoyq/cindy-timbre-plugin')
  assert.equal(manifest.settingsHtml, 'settings.html')
  assert.match(read(manifest.settingsHtml), /GitHub Release/)
  assert.match(read(manifest.settingsHtml), /<script src="\/settings\.js"><\/script>/)
  assert.doesNotMatch(read(manifest.settingsHtml), /<script[^>]*>[\s\S]+<\/script>/)
  assert.ok(read('settings.js').length > 200)
  assert.equal(manifest.minCindyVersion, '0.1.150')
  assert.equal(manifest.agent.tasks, true)
  assert.equal(manifest.agent.hiddenTasks, true)
  assert.deepEqual(manifest.card, {})
  assert.equal(manifest.notify, true)
  assert.equal(manifest.sessionContext, true)
  assert.equal(manifest.network, undefined)
  assert.deepEqual(
    manifest.routineEvents.events.map(e => e.type),
    ['timbre.anomaly', 'timbre.recovered', 'timbre.stalled', 'timbre.run_completed']
  )
  assert.ok(!manifest.tools.some(t => t.name === 'timbre_sample'))
  assert.ok(manifest.tools.some(t => t.name === 'timbre_monitor'))
  assert.equal(manifest.tools.find(t => t.name === 'timbre_submit').parameters.properties.answer.maxLength, 12000)
  assert.ok(readFileSync('timbre/' + manifest.icon).length < 180 * 1024)
  for (const locale of ['zh-CN', 'en']) {
    const listing = JSON.parse(read(manifest.locales[locale]))
    assert.deepEqual(Object.keys(listing.tools), manifest.tools.map(t => t.name))
    assert.match(read(manifest.readme[locale]), /\$timbre/)
  }
})

test('route discovery and tool guidance require explicit user intent in every locale', () => {
  const zh = JSON.parse(read(manifest.locales['zh-CN']))
  const en = JSON.parse(read(manifest.locales.en))
  assert.equal(manifest.whenToUse, zh.whenToUse)
  assert.equal(manifest.tools.find(t => t.name === 'timbre_route').description, zh.tools.timbre_route.description)
  assert.match(zh.whenToUse, /用户明确.*本次对话/)
  assert.match(en.whenToUse, /user explicitly.*this chat/i)
  assert.match(zh.tools.timbre_route.description, /仅在用户明确.*不要.*自检/)
  assert.match(en.tools.timbre_route.description, /only when the user explicitly.*do not.*self-check/i)
})

test('idle monitoring does not produce the metadata card, an explicit route query does', async () => {
  const c = chat('idle', { boot: true, exportInternals: true })
  const before = serial
  assert.equal((await c.internals.monitorTick()).triggered, false)
  assert.equal(c.cards.length, 0)
  c.runtime.pending = null
  const result = await c.call('timbre_route')
  assert.equal(result.evidence, 'Cindy runtime metadata only')
  assert.equal(c.cards.length, 1)
  assert.match(c.cards[0].html, /当前路由.*仅元数据/)
  assert.equal(serial, before)
})

test('route only uses effective metadata, emits a safe card, and skips worker', async () => {
  const c = chat('info'), before = serial
  const { route } = await c.call('timbre_route', { session_id: 'other' })
  assert.equal(route.group, 'Smart')
  assert.equal(route.model, 'model-a')
  assert.equal(route.pending_change, true)
  assert.equal(serial, before)
  assert.equal(c.cards.length, 1)
  assertSanitizerSafeCard(c.cards[0])
  assert.match(c.cards[0].html, /model-a/)
})

test('missing context, denied access and absent effective route fail closed', async () => {
  const c = chat('denied')
  assert.equal((await c.call('timbre_start', { session_context: null })).errorCode, 'NO_SESSION_CONTEXT')
  c.runtime.effective = null
  assert.equal((await c.start()).errorCode, 'NO_EFFECTIVE_ROUTE')
  c.deny()
  assert.equal((await c.start()).errorCode, 'RUNTIME_ACCESS_FAILED')
})

test('three current-chat submissions omit route from challenges, score with diagnostics and emit final card', async () => {
  const c = chat('normal')
  let q = await c.start()
  for (let i = 0; i < 3; i++) {
    assert.equal(q.sample, i + 1)
    assert.equal(q.route, undefined)
    assert.ok(q.prompt.includes(String(q.expected_count)))
    assert.equal(c.cards.length, 0)
    q = await c.submit(q, fixture(q, i))
  }
  assert.equal(q.status, 'scored')
  assert.equal(q.used, 3)
  assert.equal(q.candidates.length, 5)
  assert.ok(q.candidates[0].model && q.candidates[0].family)
  assert.equal(typeof q.candidates[0].score, 'number')
  assert.equal(q.bank.identities, 89)
  assert.equal(q.bank.matched_model_id, null)
  assert.ok(typeof q.probability === 'number')
  assert.equal(q.checked_snapshots, 4)
  assert.ok(q.sequence && typeof q.sequence.autocorrelation === 'number')
  assert.ok(q.samples.every(s => s.used_count === s.requested && s.out_of_range === 0 && s.accepted))
  assert.equal(c.cards.length, 1)
  assertSanitizerSafeCard(c.cards[0])
})

test('permissive parser handles natural delimiters, preamble, out-of-range slips and overshoots', async () => {
  const c = chat('permissive')
  const q1 = await c.start()
  const nums1 = fixture(q1, 0).split(',')
  // Preamble + Chinese enumeration comma + stray out-of-range numbers + trailing period
  const ans1 = '以下是我的选择：\n' + nums1.slice(0, 100).join('、') + '、0、356；' + nums1.slice(100).join(' ') + '。'
  const q2 = await c.submit(q1, ans1)
  assert.equal(q2.sample, 2)

  // Overshoot (>500 numbers) should be accepted and truncated to expected_count
  const extra = Array.from({ length: 520 }, (_, i) => 1 + (i * 53 + i * i * 7 + 91) % 355).join(', ')
  const q3 = await c.submit(q2, extra)
  assert.equal(q3.sample, 3)

  const done = await c.submit(q3, fixture(q3, 2))
  assert.equal(done.status, 'scored')
  assert.equal(done.used, 3)
  assert.equal(done.samples[0].out_of_range, 2)
  assert.equal(done.samples[0].used_count, q1.expected_count)
  assert.equal(done.samples[1].received, 520)
  assert.equal(done.samples[1].used_count, q2.expected_count)
})

test('model ID normalization resolves provider prefixes, hyphen versions, dates, tags and merged aliases', async () => {
  const cases = [
    ['byok-openai-codex/gpt-6.2-sol', 'gpt-6.2-sol'],
    ['openai/gpt-6.1-sol', 'gpt-6-astra'],
    ['anthropic/claude-opus-4-6-20260205', 'claude-opus-4.6'],
    ['gpt-4o:latest', 'gpt-4o'],
    ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1214'],
    ['SWE-2.1', 'swe-2.1'],
    ['unknown/custom-model', null]
  ]
  for (const [declared, expectedId] of cases) {
    const notifications = []
    const c = chat('norm-' + declared, { notifications })
    c.runtime.effective.model = declared
    let q = await c.start()
    for (let i = 0; i < 3; i++) q = await c.submit(q, fixture(q, i))
    assert.equal(q.bank.matched_model_id, expectedId, declared)
    assert.equal(q.bank.exact_id_in_bank, expectedId !== null, declared)
    if (expectedId === null) {
      assert.equal(q.matches_declared, null)
    } else {
      assert.equal(q.matches_declared, q.candidates[0].id === expectedId)
      if (!q.matches_declared) {
        assert.deepEqual(q.alerts, ['top_candidate_differs'])
        assert.equal(q.notified, true)
      }
    }
  }
})

for (const [label, change] of Object.entries({
  model: r => r.effective.model = 'model-b',
  provider: r => r.effective.provider_id = 'other',
  device: r => r.effective.provider_device_id = 'share:other',
  account: r => r.route_source.account_id = 'other',
  group: r => r.route_source.model_group.id = 'other',
  turn: r => r.turn_generation++,
  settings: r => r.generation++,
  fallback: r => r.last_route_change = { at: 'changed' }
})) test('discard after change in ' + label, async () => {
  const c = chat(label), first = await c.start(), q = await c.submit(first, fixture(first, 0))
  change(c.runtime)
  const res = await c.submit(q, fixture(q, 1))
  assert.equal(res.status, 'route_or_turn_changed')
  assert.equal(res.candidates, undefined)
  assert.equal(c.cards.length, 1)
  assertSanitizerSafeCard(c.cards[0])
  assert.equal((await c.submit(q, '1')).status, 'stale_challenge')
})

test('isolate chats, reject replay, non-numeric/out-of-range-only input and duplicate answers', async () => {
  const a = chat('a'), b = chat('b')
  const q = await a.start()
  await b.start()
  assert.equal((await b.submit(q, '1')).status, 'stale_challenge')
  assert.equal((await a.submit(q, '0, 356, 999')).status, 'invalid_range')
  assert.equal((await a.submit(q, 'oops no numbers')).status, 'invalid_format')
  const next = await a.submit(q, '22、1、3')
  assert.equal((await a.submit(q, '1')).status, 'stale_challenge')
  assert.equal((await a.submit(next, 'Answer: 22 1 3.')).status, 'duplicate_sample')
})

test('insufficient data and non-model patterns never earn calibrated confidence', async () => {
  for (const valid of [0, 2]) {
    const c = chat('short' + valid)
    let q = await c.start()
    for (let i = 0; i < 3; i++) q = await c.submit(q, i < valid ? fixture(q, i) : String(i + 1))
    assert.equal(q.status, valid ? 'partial' : 'unscorable')
    assert.equal(q.probability, null)
    assert.ok(q.candidates.every(x => x.probability === null))
  }
  const nm = chat('not-model')
  let q = await nm.start()
  for (let i = 0; i < 3; i++) {
    const seq = Array.from({ length: q.expected_count }, (_, k) => ((k + i * 7) % 355) + 1).join(',')
    q = await nm.submit(q, seq)
  }
  assert.equal(q.status, 'not_model')
  assert.equal(q.probability, null)
  assert.ok(q.sequence && typeof q.sequence.small_step_share === 'number')
  assert.equal(nm.cards.length, 1)
  assertSanitizerSafeCard(nm.cards[0])
})

async function complete(c) {
  let q = await c.start()
  for (let i = 0; i < 3; i++) q = await c.submit(q, fixture(q, i))
  return q
}

test('individual and paired rankings, clocks, and calibrated joint ranking', async () => {
  const r = await complete(chat('clock'))
  assert.deepEqual(r.rankings.map(x => x.samples), [[1], [2], [3], [1, 2], [1, 3], [2, 3]])
  for (const x of r.rankings) {
    assert.equal(x.status, 'partial')
    assert.equal(x.used, x.samples.length)
    assert.equal(x.top.length, 5)
    assert.equal(x.joint_candidate_ranks.length, 5)
    assert.ok(x.joint_candidate_ranks.every(n => n >= 1 && n <= 89))
    assert.equal(x.probability, undefined)
  }
  assert.equal(Date.parse(r.finished_at) - Date.parse(r.started_at), r.elapsed_ms)
  assert.ok(r.samples.every(s => s.elapsed_ms >= 0 && s.elapsed_ms <= r.elapsed_ms))
  assert.equal(r.matches_declared, null)
  assert.equal(r.history.saved, true)
})

test('local history survives reload, separates providers and omits raw samples and private IDs', async () => {
  const store = memory(), c = chat('history', store)
  const first = await complete(c)
  c.runtime.effective.provider_id = 'secret-other'
  await complete(c)
  const reloaded = chat('other-session', store)
  await complete(reloaded)
  const h = await reloaded.call('timbre_history')
  assert.equal(h.retained, 3)
  assert.equal(h.groups.length, 2)
  assert.equal(h.groups[0].runs, 2)
  assert.equal(h.groups[0].match_rate, null)
  assert.equal(h.groups[0].provider, first.history.provider)
  assert.equal(Object.values(h.groups[0].top5).reduce((a, b) => a + b), 10)
  assert.equal((await c.call('timbre_history', { limit: 1 })).trend.length, 1)
  assert.doesNotMatch(JSON.stringify(store.read()), /secret-|challenge_id|prompt|answer|other-session|history|1,259,|session_id/)
  assert.equal((await c.call('timbre_history', { action: 'clear' })).status, 'cleared')
  assert.deepEqual(store.read(), { records: [] })
})

test('storage errors do not lose scores, mismatch and discarded routes trigger warnings', async () => {
  const notifications = []
  const c = chat('alerts', { fetch: async () => ({ ok: false }), notifications })
  c.runtime.effective.model = 'gpt-4o'
  const r = await complete(c)
  assert.equal(r.status, 'scored')
  assert.equal(r.history.saved, false)
  assert.equal(r.matches_declared, r.candidates[0].id === 'gpt-4o')
  if (!r.matches_declared) assert.equal(r.notified, true)
  const q = await c.start()
  c.runtime.generation++
  const stop = await c.submit(q, '1')
  assert.equal(stop.notified, true)
  assert.equal(notifications.at(-1).tone, 'warning')
  assert.match(notifications.at(-1).text, /丢弃/)
  assert.equal((await c.call('timbre_history')).errorCode, 'HISTORY_UNAVAILABLE')
})

function mockTasks(prefix, capsOverride = {}) {
  const created = [], sent = [], cancelled = [], archived = [], setHiddenCalls = []
  const runs = new Map()
  const messagePages = new Map()
  return {
    created, sent, cancelled, archived, setHiddenCalls, runs, messagePages,
    capabilities: async () => ({ sourceCallContext: true, remoteRoutes: true, hiddenTasks: true, ...capsOverride }),
    create: async args => {
      created.push(args)
      const taskId = prefix + created.length
      return { taskId, revision: 7, resolvedConfig: { ...args.route } }
    },
    send: async args => {
      sent.push(args)
      const runId = 'run-' + args.taskId
      const task = created.find((_, idx) => prefix + (idx + 1) === args.taskId)
      runs.set(runId, {
        runId, taskId: args.taskId, status: 'running',
        acceptedAt: 1000, acceptedConfig: { ...task.route }
      })
      return { runId }
    },
    getRun: async ({ runId }) => runs.get(runId),
    readMessages: async ({ taskId, after }) => {
      const pages = messagePages.get(taskId) || [{ items: [], nextCursor: null }]
      const idx = after ? Number(after) : 0
      return pages[idx] || { items: [], nextCursor: null }
    },
    cancel: async args => { cancelled.push(args); return { ok: true } },
    archive: async args => { archived.push(args); return { ok: true } },
    setHidden: async args => { setHiddenCalls.push(args); return { ok: true } }
  }
}

test('isolated plaintext batch pins concrete route without modelGroup, collects via getRun/readMessages, records once and archives hidden tasks', async () => {
  const t = mockTasks('child-')
  const store = memory()
  const childRuntimes = new Map()
  const cards = []
  const c = chat('parent', { ...store, tasks: t, childRuntimes, cards })
  const batch = action => c.call('timbre_batch', { action })

  const started = await batch('start')
  assert.equal(started.status, 'started')
  assert.equal(started.hidden, true)
  assert.equal((await batch('start')).status, 'running')
  assert.equal(t.created.length, 3)
  assert.equal(t.sent.length, 3)
  assert.equal(cards.length, 1)
  assertSanitizerSafeCard(cards[0])
  assert.equal(cards[0].state, 'working')
  assert.equal(cards[0].sourceCallId, undefined)
  const startCardCallId = cards[0].callId

  for (const [i, created] of t.created.entries()) {
    assert.equal(created.isolatedWorkspace, true)
    assert.equal(created.hidden, true)
    assert.equal(created.route.agentDeviceId, 'share:secret-device')
    // Must NOT forward modelGroup so Cindy does not load-balance across sources
    assert.equal(created.route.modelGroup, undefined)
    // Pure Dubias prompt: no $timbre, no tool instructions
    assert.doesNotMatch(t.sent[i].text, /\$timbre|timbre_sample|timbre_submit/)
    assert.match(t.sent[i].text, /\b(29[2-9]|3[0-2]\d|33[0-2])\b/)
    // Child persisted runtime after completion: active=false, no model_group, exact pinned concrete route
    const taskId = 'child-' + (i + 1)
    childRuntimes.set(taskId, makeRuntime(taskId, {
      top: { active: false, last_route_change: null },
      route_source: { model_group: null, managed_by: null }
    }))
  }

  // Child 1 completes with structured content blocks (thinking block must be ignored), child 2 reconciling, child 3 running
  const c1Count = Number(t.sent[0].text.match(/\b(29[2-9]|3[0-2]\d|33[0-2])\b/)[0])
  t.runs.set('run-child-1', {
    ...t.runs.get('run-child-1'),
    status: 'completed', outputMessageId: 'msg-1', acceptedAt: 1000, completedAt: 4200
  })
  t.messagePages.set('child-1', [{
    items: [
      { id: 'u1', role: 'user', content: t.sent[0].text },
      { id: 'msg-1', role: 'assistant', content: [
        { type: 'thinking', thinking: '1, 2, 3, 4, 5' },
        { type: 'text', text: fixture(c1Count, 0) }
      ] }
    ],
    nextCursor: null
  }])
  t.runs.set('run-child-2', { ...t.runs.get('run-child-2'), status: 'reconciling' })

  const mid = await batch('status')
  assert.equal(mid.status, 'running')
  assert.equal(mid.completed, 1)
  assert.equal(mid.total, 3)
  assert.equal(cards.length, 2)
  assertSanitizerSafeCard(cards[1])
  assert.equal(cards[1].callId, startCardCallId)
  assert.equal(cards[1].state, 'working')
  assert.ok(cards[1].sourceCallId && cards[1].sourceCallId !== startCardCallId)
  assert.match(cards[1].html, /1\/3/)

  // Child 2 completes with paginated messages, child 3 completes with plain string
  const c2Count = Number(t.sent[1].text.match(/\b(29[2-9]|3[0-2]\d|33[0-2])\b/)[0])
  const c3Count = Number(t.sent[2].text.match(/\b(29[2-9]|3[0-2]\d|33[0-2])\b/)[0])
  t.runs.set('run-child-2', {
    ...t.runs.get('run-child-2'),
    status: 'completed', outputMessageId: 'msg-2', acceptedAt: 1000, completedAt: 5500
  })
  t.messagePages.set('child-2', [
    { items: [{ id: 'u2', role: 'user', content: t.sent[1].text }], nextCursor: '1' },
    { items: [{ id: 'msg-2', role: 'assistant', content: fixture(c2Count, 1) }], nextCursor: null }
  ])
  t.runs.set('run-child-3', {
    ...t.runs.get('run-child-3'),
    status: 'completed', outputMessageId: 'msg-3', acceptedAt: 1000, completedAt: 4900
  })
  t.messagePages.set('child-3', [{
    items: [{ id: 'msg-3', role: 'assistant', content: fixture(c3Count, 2) }],
    nextCursor: null
  }])

  const final = await batch('status')
  assert.equal(final.mode, 'isolated')
  assert.equal(final.checked_snapshots, 4)
  assert.equal(final.status, 'scored')
  assert.equal(final.samples[0].elapsed_ms, 3200)
  assert.equal(final.samples[1].elapsed_ms, 4500)
  assert.equal(final.samples[2].elapsed_ms, 3900)
  assert.equal(final.history.saved, true)
  assert.equal(t.cancelled.length, 0)
  assert.deepEqual(t.archived.map(a => a.taskId), ['child-1', 'child-2', 'child-3'])
  assert.equal(cards.length, 3)
  assertSanitizerSafeCard(cards[2])
  assert.equal(cards[2].callId, startCardCallId)
  assert.equal(cards[2].state, 'done')
  assert.ok(cards[2].sourceCallId && cards[2].sourceCallId !== startCardCallId)

  // Repeating status returns the exact same cached summary with history, never double-records and never re-emits a card
  const again = await batch('status')
  assert.equal(again.status, 'scored')
  assert.deepEqual(again.history, final.history)
  assert.equal((await c.call('timbre_history')).retained, 1)
  assert.equal(cards.length, 3)
})

test('isolated batch falls back to visible tasks when host lacks hiddenTasks capability', async () => {
  const t = mockTasks('vis-', { hiddenTasks: false })
  const childRuntimes = new Map()
  const c = chat('vis-parent', { ...memory(), tasks: t, childRuntimes })
  const started = await c.call('timbre_batch', { action: 'start' })
  assert.equal(started.status, 'started')
  assert.equal(started.hidden, false)
  for (let i = 0; i < 3; i++) {
    assert.equal(t.created[i].hidden, undefined)
    const taskId = 'vis-' + (i + 1)
    childRuntimes.set(taskId, makeRuntime(taskId, {
      top: { active: false, last_route_change: null },
      route_source: { model_group: null, managed_by: null }
    }))
    const cnt = Number(t.sent[i].text.match(/\b(29[2-9]|3[0-2]\d|33[0-2])\b/)[0])
    t.runs.set('run-' + taskId, {
      ...t.runs.get('run-' + taskId),
      status: 'completed', outputMessageId: 'm-' + i, acceptedAt: 1000, completedAt: 2000
    })
    t.messagePages.set(taskId, [{ items: [{ id: 'm-' + i, role: 'assistant', content: fixture(cnt, i) }], nextCursor: null }])
  }
  const done = await c.call('timbre_batch', { action: 'status' })
  assert.equal(done.status, 'scored')
  assert.equal(t.archived.length, 0)
})

test('isolated batch discards on child route drift, last_route_change, duplicate answer or child failure and cancels siblings', async () => {
  // 1. Provider drift on child 1 cancels children 2 & 3
  const t1 = mockTasks('drift-')
  const rt1 = new Map()
  const notif1 = []
  const c1 = chat('drift', { tasks: t1, childRuntimes: rt1, notifications: notif1 })
  await c1.call('timbre_batch', { action: 'start' })
  rt1.set('drift-1', makeRuntime('drift-1', {
    top: { active: false, last_route_change: null },
    effective: { provider_id: 'wrong-provider' },
    route_source: { model_group: null, managed_by: null }
  }))
  t1.runs.set('run-drift-1', { ...t1.runs.get('run-drift-1'), status: 'completed', outputMessageId: 'm1' })
  const res1 = await c1.call('timbre_batch', { action: 'status' })
  assert.equal(res1.status, 'route_or_turn_changed')
  assert.equal(res1.notified, true)
  assert.deepEqual(t1.cancelled.map(x => x.runId), ['run-drift-2', 'run-drift-3'])
  assert.equal(t1.archived.length, 3)

  // 2. Child failure aborts batch and cancels remaining runs
  const t2 = mockTasks('fail-')
  const notif2 = []
  const c2 = chat('fail-child', { tasks: t2, notifications: notif2 })
  await c2.call('timbre_batch', { action: 'start' })
  t2.runs.set('run-fail-1', { ...t2.runs.get('run-fail-1'), status: 'failed' })
  const res2 = await c2.call('timbre_batch', { action: 'status' })
  assert.equal(res2.status, 'sampling_failed')
  assert.equal(res2.failed_sample, 1)
  assert.equal(res2.run_status, 'failed')
  assert.equal(res2.notified, true)
  assert.deepEqual(t2.cancelled.map(x => x.runId), ['run-fail-2', 'run-fail-3'])

  // 3. Duplicate answers across isolated children discard batch
  const t3 = mockTasks('dup-')
  const rt3 = new Map()
  const c3 = chat('dup-child', { tasks: t3, childRuntimes: rt3 })
  await c3.call('timbre_batch', { action: 'start' })
  const sameText = fixture(340, 0)
  for (let i = 0; i < 2; i++) {
    const taskId = 'dup-' + (i + 1)
    rt3.set(taskId, makeRuntime(taskId, {
      top: { active: false, last_route_change: null },
      route_source: { model_group: null, managed_by: null }
    }))
    t3.runs.set('run-' + taskId, { ...t3.runs.get('run-' + taskId), status: 'completed', outputMessageId: 'd-' + i })
    t3.messagePages.set(taskId, [{ items: [{ id: 'd-' + i, role: 'assistant', content: sameText }], nextCursor: null }])
  }
  const res3 = await c3.call('timbre_batch', { action: 'status' })
  assert.equal(res3.status, 'duplicate_sample')
  assert.deepEqual(t3.cancelled.map(x => x.runId), ['run-dup-3'])

  // 4. Child last_route_change discards batch even if current effective matches
  const t4 = mockTasks('fb-')
  const rt4 = new Map()
  const c4 = chat('fb-child', { tasks: t4, childRuntimes: rt4 })
  await c4.call('timbre_batch', { action: 'start' })
  rt4.set('fb-1', makeRuntime('fb-1', {
    top: { active: false, last_route_change: { at: '2026-12-24T00:00:00Z', reason: 'fallback' } },
    route_source: { model_group: null, managed_by: null }
  }))
  t4.runs.set('run-fb-1', { ...t4.runs.get('run-fb-1'), status: 'completed', outputMessageId: 'f1' })
  const res4 = await c4.call('timbre_batch', { action: 'status' })
  assert.equal(res4.status, 'route_or_turn_changed')
  assert.deepEqual(t4.cancelled.map(x => x.runId), ['run-fb-2', 'run-fb-3'])
})

test('dispatch failure revokes batch without resending', async () => {
  const t = mockTasks('failure-')
  const cards = []
  let attempts = 0
  t.send = async () => { attempts++; throw Error('unknown') }
  const c = chat('failure', { tasks: t, cards })
  assert.equal((await c.call('timbre_batch', { action: 'start' })).status, 'dispatch_failed')
  assert.equal(attempts, 1)
  assert.equal(cards.length, 0)
  assert.equal((await c.call('timbre_batch', { action: 'status' })).status, 'dispatch_failed')
  assert.equal(cards.length, 1)
  assert.equal(cards[0].state, 'done')
  assert.equal(cards[0].sourceCallId, undefined)
  assert.equal((await c.call('timbre_batch', { action: 'status' })).status, 'dispatch_failed')
  assert.equal(cards.length, 1)
})

test('repeated isolated batch polls update one card in-place and subsequent batches open a fresh card', async () => {
  const t = mockTasks('single-')
  const childRuntimes = new Map()
  const cards = []
  const c = chat('single-card', { ...memory(), tasks: t, childRuntimes, cards })

  assert.equal((await c.call('timbre_batch', { action: 'start' })).status, 'started')
  const firstCardId = cards[0].callId
  assert.equal(cards[0].state, 'working')
  assert.match(cards[0].html, /0\/3/)

  // Three consecutive 0/3 polls all update the same card slot instead of creating new cards
  for (let p = 0; p < 3; p++) {
    const res = await c.call('timbre_batch', { action: 'status' })
    assert.equal(res.status, 'running')
    assert.equal(res.completed, 0)
  }
  assert.equal(cards.length, 4)
  for (let i = 1; i < cards.length; i++) {
    assertSanitizerSafeCard(cards[i])
    assert.equal(cards[i].callId, firstCardId)
    assert.equal(cards[i].state, 'working')
    assert.ok(cards[i].sourceCallId && cards[i].sourceCallId !== firstCardId)
  }

  // Complete all 3 tasks -> same card transitions to done
  for (let i = 0; i < 3; i++) {
    const taskId = 'single-' + (i + 1)
    const cnt = Number(t.sent[i].text.match(/\b(29[2-9]|3[0-2]\d|33[0-2])\b/)[0])
    childRuntimes.set(taskId, makeRuntime(taskId, {
      top: { active: false, last_route_change: null },
      route_source: { model_group: null, managed_by: null }
    }))
    t.runs.set('run-' + taskId, {
      ...t.runs.get('run-' + taskId),
      status: 'completed', outputMessageId: 's1-' + i, acceptedAt: 1000, completedAt: 3000
    })
    t.messagePages.set(taskId, [{ items: [{ id: 's1-' + i, role: 'assistant', content: fixture(cnt, i) }], nextCursor: null }])
  }
  assert.equal((await c.call('timbre_batch', { action: 'status' })).status, 'scored')
  assert.equal(cards.length, 5)
  assert.equal(cards[4].callId, firstCardId)
  assert.equal(cards[4].state, 'done')
  assert.ok(cards[4].sourceCallId && cards[4].sourceCallId !== firstCardId)

  // Starting a second batch in the same session allocates a new card slot
  assert.equal((await c.call('timbre_batch', { action: 'start' })).status, 'started')
  assert.equal(cards.length, 6)
  assert.equal(cards[5].state, 'working')
  assert.equal(cards[5].sourceCallId, undefined)
  assert.notEqual(cards[5].callId, firstCardId)
})

test('remote Codex batch inherits bypassPermissions without escalating non-bypass or local/non-Codex routes', async () => {
  // 1. Remote Codex + parent bypassPermissions -> inherits bypassPermissions and stays hidden
  const t1 = mockTasks('rc-bypass-')
  const c1 = chat('rc-bypass', { tasks: t1 })
  c1.runtime.permission_mode = 'bypassPermissions'
  const s1 = await c1.call('timbre_batch', { action: 'start' })
  assert.equal(s1.status, 'started')
  assert.equal(s1.hidden, true)
  assert.equal(s1.inherited_permission_mode, 'bypassPermissions')
  assert.equal(t1.created.length, 3)
  for (const created of t1.created) {
    assert.equal(created.permissionMode, 'bypassPermissions')
    assert.equal(created.hidden, true)
  }

  // 2. Local Codex + parent bypassPermissions -> does not pass permissionMode
  const t2 = mockTasks('local-codex-')
  const c2 = chat('local-codex', { tasks: t2 })
  c2.runtime.permission_mode = 'bypassPermissions'
  c2.runtime.effective.provider_device_id = 'local'
  c2.runtime.route_source.provider_device_id = 'local'
  const s2 = await c2.call('timbre_batch', { action: 'start' })
  assert.equal(s2.status, 'started')
  assert.equal(s2.hidden, true)
  assert.equal(s2.inherited_permission_mode, undefined)
  for (const created of t2.created) {
    assert.equal(created.permissionMode, undefined)
    assert.equal(created.hidden, true)
  }

  // 3. Remote Claude Code + parent bypassPermissions -> does not pass permissionMode
  const t3 = mockTasks('remote-cc-')
  const c3 = chat('remote-cc', { tasks: t3 })
  c3.runtime.permission_mode = 'bypassPermissions'
  c3.runtime.effective.harness = 'cc'
  const s3 = await c3.call('timbre_batch', { action: 'start' })
  assert.equal(s3.status, 'started')
  assert.equal(s3.hidden, true)
  assert.equal(s3.inherited_permission_mode, undefined)
  for (const created of t3.created) {
    assert.equal(created.permissionMode, undefined)
    assert.equal(created.hidden, true)
  }

  // 4. Remote Codex + parent ask -> never escalates, stays visible (hidden=false) so permission prompts are actionable
  const t4 = mockTasks('rc-ask-')
  const cards4 = []
  const c4 = chat('rc-ask', { tasks: t4, cards: cards4, locale: 'zh-CN' })
  c4.runtime.permission_mode = 'ask'
  const s4 = await c4.call('timbre_batch', { action: 'start' })
  assert.equal(s4.status, 'started')
  assert.equal(s4.hidden, false)
  assert.equal(s4.inherited_permission_mode, undefined)
  assert.match(s4.next, /visible in the sidebar/i)
  assert.equal(cards4.length, 1)
  assertSanitizerSafeCard(cards4[0])
  assert.match(cards4[0].html, /保持可见/)
  for (const created of t4.created) {
    assert.equal(created.permissionMode, undefined)
    assert.equal(created.hidden, undefined)
  }
})

test('remote Codex permissionMode rejection falls back cleanly to visible tasks without escalating', async () => {
  const t = mockTasks('rc-fallback-')
  const rawCreate = t.create
  let rejectedOnce = false
  t.create = async args => {
    if (args.permissionMode === 'bypassPermissions') {
      rejectedOnce = true
      const err = new Error('Requested permission exceeds plugin dispatch policy')
      err.errorCode = 'PERMISSION_DENIED'
      throw err
    }
    return rawCreate(args)
  }
  const c = chat('rc-fallback', { tasks: t })
  c.runtime.permission_mode = 'bypassPermissions'
  const s = await c.call('timbre_batch', { action: 'start' })
  assert.equal(rejectedOnce, true)
  assert.equal(s.status, 'started')
  assert.equal(s.hidden, false)
  assert.equal(s.inherited_permission_mode, undefined)
  assert.equal(t.created.length, 3)
  assert.match(t.created[0].requestKey, /-fallback$/)
  for (const created of t.created) {
    assert.equal(created.permissionMode, undefined)
    assert.equal(created.hidden, undefined)
  }
})

test('stalled hidden remote Codex children auto-reveal during poll and still archive on completion', async () => {
  const t = mockTasks('rc-stall-')
  const childRuntimes = new Map()
  const cards = []
  const c = chat('rc-stall', { tasks: t, childRuntimes, cards, locale: 'en-US' })
  c.runtime.permission_mode = 'bypassPermissions'
  const started = await c.call('timbre_batch', { action: 'start' })
  assert.equal(started.status, 'started')
  assert.equal(started.hidden, true)

  const staleStartedAt = new Date(Date.now() - 60 * 1000).toISOString()
  // Child 1 stalled with silent active start (>45s, last_activity_at=null), child 2 explicitly waiting-permission, child 3 freshly active
  childRuntimes.set('rc-stall-1', makeRuntime('rc-stall-1', {
    top: { active: true, phase: 'running', started_at: staleStartedAt, last_activity_at: null, last_route_change: null },
    route_source: { model_group: null, managed_by: null }
  }))
  childRuntimes.set('rc-stall-2', makeRuntime('rc-stall-2', {
    top: { active: true, phase: 'waiting-permission', started_at: new Date().toISOString(), last_activity_at: null, last_route_change: null },
    route_source: { model_group: null, managed_by: null }
  }))
  childRuntimes.set('rc-stall-3', makeRuntime('rc-stall-3', {
    top: { active: true, phase: 'running', started_at: new Date().toISOString(), last_activity_at: null, last_route_change: null },
    route_source: { model_group: null, managed_by: null }
  }))

  const mid = await c.call('timbre_batch', { action: 'status' })
  assert.equal(mid.status, 'running')
  assert.equal(mid.hidden, false)
  assert.equal(mid.stalled_samples, 2)
  assert.equal(mid.revealed, true)
  assert.match(mid.next, /remote permission prompt/i)
  assert.deepEqual(t.setHiddenCalls.map(x => [x.taskId, x.hidden]), [
    ['rc-stall-1', false],
    ['rc-stall-2', false]
  ])
  const warnCard = cards.at(-1)
  assertSanitizerSafeCard(warnCard)
  assert.match(warnCard.html, /2 sampling task\(s\).*unhidden in the sidebar/i)

  // Complete all 3 children -> originally hidden tasks should still be archived (autoArchive=true)
  for (let i = 0; i < 3; i++) {
    const taskId = 'rc-stall-' + (i + 1)
    const count = Number(t.sent[i].text.match(/\b(29[2-9]|3[0-2]\d|33[0-2])\b/)[0])
    childRuntimes.set(taskId, makeRuntime(taskId, {
      top: { active: false, last_route_change: null },
      route_source: { model_group: null, managed_by: null }
    }))
    t.runs.set('run-' + taskId, {
      ...t.runs.get('run-' + taskId),
      status: 'completed', outputMessageId: 'done-' + i, acceptedAt: 1000, completedAt: 2500
    })
    t.messagePages.set(taskId, [{ items: [{ id: 'done-' + i, role: 'assistant', content: fixture(count, i) }], nextCursor: null }])
  }
  const done = await c.call('timbre_batch', { action: 'status' })
  assert.equal(done.status, 'scored')
  assert.equal(t.archived.length, 3)
})

test('differential tokenizer check permits fixed overhead, rejects estimates and mismatches', async () => {
  const c = chat('tokenizer')
  const { probes } = await c.call('timbre_tokenizer')
  assert.equal(probes.length, 6)
  for (const name of ['o200k_base', 'cl100k_base', 'p50k_base']) {
    const { encode } = await import('gpt-tokenizer/encoding/' + name)
    const counts = probes.map(text => encode(text).length + 13)
    assert.deepEqual((await c.call('timbre_tokenizer', { counts })).matches, [name])
  }
  assert.equal((await c.call('timbre_tokenizer', { counts: [2] })).status, 'invalid_counts')
  assert.equal((await c.call('timbre_tokenizer', { counts: Array(6).fill(50) })).status, 'no_match')
})

test('schedule requires explicit input and uses the actual host envelope, without retry on lost receipt', async () => {
  const calls = []
  const c = chat('scheduled', {
    scheduler: async (tool, args) => {
      calls.push({ tool, args })
      if (calls.length > 1) throw Error('lost')
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, data: { ...args, id: 's1' } }) }] }
    }
  })
  assert.equal((await c.call('timbre_schedule')).errorCode, 'INVALID_REQUEST')
  const args = { cron: '0 9 * * *', timezone: 'Asia/Shanghai', targetSessionId: 'other' }
  const r = await c.call('timbre_schedule', args)
  assert.equal(r.schedule_id, 's1')
  assert.equal(calls[0].tool, 'schedule_create')
  assert.equal(calls[0].args.targetSessionId, 'scheduled')
  assert.equal(calls[0].args.silentWhenIdle, true)
  assert.equal((await c.call('timbre_schedule', args)).status, 'schedule_unconfirmed')
  assert.equal(calls.length, 2)
})

test('monitor cron parser and timezone matcher validate syntax and fire once per slot', async () => {
  const c = chat('cron-test', { exportInternals: true })
  const { parseCron, validateTimezone, getZonedParts, cronMatches } = c.internals

  assert.equal(parseCron('invalid'), null)
  assert.equal(parseCron('60 * * * *'), null)
  assert.equal(parseCron('0 24 * * *'), null)
  assert.equal(validateTimezone('Asia/Shanghai'), true)
  assert.equal(validateTimezone('Not/A_Zone'), false)

  const hourly = parseCron('0 * * * *')
  const shanghaiParts = getZonedParts(new Date('2026-12-28T01:00:15Z'), 'Asia/Shanghai') // 09:00 CST
  assert.equal(shanghaiParts.hour, 9)
  assert.equal(shanghaiParts.minute, 0)
  assert.equal(cronMatches(hourly, shanghaiParts), true)

  const stepCron = parseCron('*/15 9-17 * * 1-5')
  assert.equal(cronMatches(stepCron, getZonedParts(new Date('2026-12-28T01:30:00Z'), 'Asia/Shanghai')), true) // Mon 09:30
  assert.equal(cronMatches(stepCron, getZonedParts(new Date('2026-12-28T01:31:00Z'), 'Asia/Shanghai')), false)
  assert.equal(cronMatches(stepCron, getZonedParts(new Date('2026-12-27T01:30:00Z'), 'Asia/Shanghai')), false) // Sun

  assert.equal((await c.call('timbre_monitor', { action: 'configure', cron: 'bad cron' })).errorCode, 'INVALID_REQUEST')
  assert.equal((await c.call('timbre_monitor', { action: 'configure', timezone: 'Bad/TZ' })).errorCode, 'INVALID_REQUEST')
})

test('monitor target matrix snapshots current chat cleanly, expands provider groups and deduplicates routes', async () => {
  const cards = []
  const c = chat('matrix', {
    cards,
    exportInternals: true,
    getProviderGroup: async args => {
      if (args.providerId === 'grp-codex') {
        return {
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              name: 'Codex Pool',
              members: [
                { memberId: 'm1', providerId: 'secret-provider', deviceId: 'share:secret-device', providerName: 'SG-1', paused: false },
                { memberId: 'm2', providerId: 'prov-tokyo', deviceId: 'dev-jp', providerName: 'JP-1', paused: false },
                { memberId: 'm3', providerId: 'prov-paused', deviceId: 'dev-us', providerName: 'US-Paused', paused: true },
                { memberId: 'm4', providerId: 'prov-tokyo', deviceId: 'dev-jp', providerName: 'JP-Dup', paused: false }
              ]
            })
          }]
        }
      }
      return { isError: true, content: [{ type: 'text', text: '{}' }] }
    }
  })

  // Snapshot active chat route without leaking secret-* into response or card
  const added = await c.call('timbre_monitor', {
    action: 'upsert_target',
    from_current_session: true,
    target: { id: 'current-chat', label: 'Primary Route' }
  })
  assert.equal(added.status, 'target_saved')
  assert.equal(added.target_id, 'current-chat')
  assert.equal(added.monitor.targets.length, 1)
  assert.equal(added.monitor.targets[0].remote, true)
  assert.ok(added.monitor.targets[0].provider_alias)

  // Add a provider_group target + a broken group target
  await c.call('timbre_monitor', {
    action: 'upsert_target',
    target: {
      id: 'codex-pool',
      label: 'Codex Pool',
      kind: 'provider_group',
      group: { providerId: 'grp-codex', agentKind: 'codex', model: 'model-a', effort: 'high', fastMode: false }
    }
  })
  await c.call('timbre_monitor', {
    action: 'upsert_target',
    target: {
      id: 'missing-pool',
      label: 'Missing Pool',
      kind: 'provider_group',
      group: { providerId: 'grp-missing', agentKind: 'codex', model: 'model-a' }
    }
  })

  const status = await c.call('timbre_monitor', { action: 'status' })
  assert.equal(status.targets.length, 3)
  assert.equal(cards.length, 1)
  assertSanitizerSafeCard(cards[0])

  const storedTargets = c.mem.read().monitor.targets
  const expanded = await c.internals.expandMonitorTargets(storedTargets)
  // m1 duplicates current-chat, m3 is paused, m4 duplicates m2 -> only 2 unique concrete routes!
  assert.equal(expanded.items.length, 2)
  assert.equal(expanded.dedupedCount, 2)
  assert.equal(expanded.warnings.length, 1)
  assert.equal(expanded.warnings[0].target_id, 'missing-pool')
  assert.equal(expanded.warnings[0].reason, 'provider_group_unavailable')
})

test('two-stage anomaly evaluator handles hard anomalies, sibling tolerance, baseline drift, foreign surge and untracked models', async () => {
  const baseScored = {
    status: 'scored',
    probability: 0.85,
    declared_probability: 0.85,
    declared_rank: 1,
    declared_family: 'Claude',
    bank: { matched_model_id: 'claude-opus-4.6', exact_id_in_bank: true },
    route: { model: 'claude-opus-4.6' },
    candidates: [
      { id: 'claude-opus-4.6', family: 'Claude', probability: 0.85 },
      { id: 'claude-opus-4.5', family: 'Claude', probability: 0.10 },
      { id: 'gpt-4o', family: 'OpenAI', probability: 0.05 }
    ]
  }

  const evalRpc = async (result, rules = {}, baseline = { count: 0, meanProb: null }) =>
    (await rpc({ method: 'evaluate_anomaly', params: { result, rules, baseline } })).result

  // 1. Healthy
  assert.equal((await evalRpc(baseScored)).verdict, 'ok')

  // 2. Hard anomaly: non-sibling Top1 differs
  const swapped = {
    ...baseScored,
    declared_probability: 0.08,
    declared_rank: 3,
    candidates: [
      { id: 'gpt-4o', family: 'OpenAI', probability: 0.78 },
      { id: 'claude-opus-4.6', family: 'Claude', probability: 0.08 }
    ]
  }
  const hard = await evalRpc(swapped)
  assert.equal(hard.verdict, 'anomaly')
  assert.equal(hard.severity, 'critical')
  assert.ok(hard.reasons.includes('top_candidate_differs'))

  // 3. Stage 2 grey_zone: sibling split within configured siblingGroups (no false critical alert)
  const siblingSplit = {
    ...baseScored,
    declared_probability: 0.42,
    declared_rank: 2,
    candidates: [
      { id: 'claude-opus-4.5', family: 'Claude', probability: 0.48 },
      { id: 'claude-opus-4.6', family: 'Claude', probability: 0.42 },
      { id: 'gpt-4o', family: 'OpenAI', probability: 0.05 }
    ]
  }
  const sibEval = await evalRpc(siblingSplit, {
    minDeclaredProbability: 0.5,
    siblingGroups: [['claude-opus-4.6', 'claude-opus-4.5']]
  })
  assert.equal(sibEval.verdict, 'grey_zone')
  assert.equal(sibEval.severity, 'warning')
  assert.deepEqual(sibEval.reasons, ['sibling_split'])

  // 4. Stage 2 grey_zone: baseline drop + foreign runner-up surge while declared still Top1
  const drifting = {
    ...baseScored,
    declared_probability: 0.58,
    candidates: [
      { id: 'claude-opus-4.6', family: 'Claude', probability: 0.58 },
      { id: 'gpt-4o', family: 'OpenAI', probability: 0.28 }
    ]
  }
  const driftEval = await evalRpc(
    drifting,
    { minDeclaredProbability: 0.5, baselineDropThreshold: 0.25, foreignRunnerUpThreshold: 0.2 },
    { count: 5, meanProb: 0.88 }
  )
  assert.equal(driftEval.verdict, 'grey_zone')
  assert.ok(driftEval.reasons.includes('baseline_drop'))
  assert.ok(driftEval.reasons.includes('foreign_candidate_surge'))

  // 5. Hard operational failures
  assert.equal((await evalRpc({ status: 'target_timeout' })).reasons[0], 'target_timeout')
  assert.equal((await evalRpc({ status: 'route_or_turn_changed' })).reasons[0], 'route_drift')

  // 6. Out-of-bank declared model is untracked (no false positive)
  const unknown = { ...baseScored, bank: { matched_model_id: null, exact_id_in_bank: false }, route: { model: 'custom/my-model' } }
  assert.equal((await evalRpc(unknown)).verdict, 'untracked')
})

test('background monitor runs end-to-end with confirmRounds, cooldown, recovery, grey-zone re-probe and routineEvents', async () => {
  const notifications = []
  const routineRequests = []
  const childRuntimes = new Map()
  let taskSeq = 0

  // Helper to build a self-completing tasks mock where every created task completes cleanly
  let currentDeclaredModel = 'claude-opus-4.6'
  let answerMode = 'deterministic' // 'deterministic' | 'fail'
  const archived = []
  const cancelled = []
  const createdTasks = []

  const tasksMock = {
    capabilities: async () => ({ sourceCallContext: true, remoteRoutes: true, hiddenTasks: true }),
    create: async opts => {
      const taskId = 'mon-task-' + (++taskSeq)
      createdTasks.push({ taskId, ...opts })
      childRuntimes.set(taskId, makeRuntime(taskId, {
        effective: {
          model: opts.route.model,
          provider_id: opts.route.providerId,
          provider_device_id: opts.route.agentDeviceId || 'local',
          harness: opts.route.agentKind,
          effort: opts.route.effort,
          fast: opts.route.fastMode
        },
        route_source: { kind: 'local', model_group: null, managed_by: null },
        top: { active: false, last_route_change: null }
      }))
      return { taskId, revision: 1, hidden: Boolean(opts.hidden), resolvedConfig: opts.route }
    },
    send: async opts => {
      const runId = 'run-' + opts.taskId
      const countMatch = opts.text.match(/\b(29[2-9]|3[0-2]\d|33[0-2])\b/)
      const count = countMatch ? Number(countMatch[0]) : 300
      tasksMock._runs.set(runId, { taskId: opts.taskId, count, idx: (taskSeq - 1) % 3 })
      return { runId }
    },
    getRun: async ({ runId }) => {
      const r = tasksMock._runs.get(runId)
      if (answerMode === 'fail') return { runId, status: 'failed' }
      return { runId, status: 'completed', outputMessageId: 'msg-' + runId, acceptedAt: 1000, completedAt: 1500 }
    },
    readMessages: async ({ taskId }) => {
      const entry = [...tasksMock._runs.values()].find(x => x.taskId === taskId)
      return { items: [{ id: 'msg-run-' + taskId, role: 'assistant', content: fixture(entry.count, entry.idx) }], nextCursor: null }
    },
    cancel: async ({ runId }) => { cancelled.push(runId); return { ok: true } },
    archive: async ({ taskId }) => { archived.push(taskId); return { ok: true } },
    _runs: new Map()
  }

  const c = chat('mon-e2e', {
    tasks: tasksMock,
    childRuntimes,
    notifications,
    routineRequests,
    exportInternals: true,
    pollMs: 0
  })

  // First figure out which bank model our deterministic fixture maps to so we can test both match & mismatch!
  const probeTarget = {
    id: 't1',
    label: 'Target Alpha',
    kind: 'route',
    route: { agentKind: 'codex', providerId: 'prov-alpha', model: currentDeclaredModel, effort: 'high', fastMode: false }
  }
  await c.call('timbre_monitor', { action: 'upsert_target', target: probeTarget })
  await c.call('timbre_monitor', {
    action: 'configure',
    enabled: true,
    cron: '0 * * * *',
    timezone: 'UTC',
    rules: { confirmRounds: 2, cooldownMinutes: 120, minDeclaredProbability: 0.5 }
  })

  // Round 1 (abnormal because fixture won't match claude-opus-4.6): consecutive=1 < confirmRounds=2 -> NO alert yet
  const r1Start = await c.internals.startMonitorRound({ trigger: 'manual' })
  assert.equal(r1Start.status, 'started')
  const r1 = await c.internals.getActiveMonitorRun().promise
  assert.equal(r1.status, 'succeeded')
  assert.equal(r1.targets.length, 1)
  assert.equal(r1.targets[0].verdict, 'anomaly')
  assert.equal(r1.targets[0].alerted, false)
  assert.equal(r1.targets[0].consecutive_failures, 1)
  assert.equal(archived.length, 3)
  assert.equal(routineRequests.filter(x => x.event?.type === 'timbre.anomaly').length, 0)
  assert.equal(routineRequests.filter(x => x.event?.type === 'timbre.run_completed').length, 1)

  // Round 2 (2nd consecutive anomaly): confirms & emits timbre.anomaly + desktop notify!
  const r2Start = await c.internals.startMonitorRound({ trigger: 'manual' })
  assert.equal(r2Start.status, 'started')
  const r2 = await c.internals.getActiveMonitorRun().promise
  assert.equal(r2.targets[0].alerted, true)
  assert.equal(r2.targets[0].consecutive_failures, 2)
  assert.equal(routineRequests.filter(x => x.event?.type === 'timbre.anomaly').length, 1)
  assert.equal(notifications.length, 1)

  // Round 3 (within 120m cooldown): suppressed (no duplicate alert)
  await c.internals.startMonitorRound({ trigger: 'manual' })
  const r3 = await c.internals.getActiveMonitorRun().promise
  assert.equal(r3.targets[0].alerted, false)
  assert.equal(r3.targets[0].consecutive_failures, 3)
  assert.equal(routineRequests.filter(x => x.event?.type === 'timbre.anomaly').length, 1)

  // Round 4: switch target model to the exact top1 candidate from r1 so it recovers -> emits timbre.recovered!
  const matchedModel = r1.targets[0].top1
  assert.ok(matchedModel)
  await c.call('timbre_monitor', {
    action: 'upsert_target',
    target: { ...probeTarget, route: { ...probeTarget.route, model: matchedModel } }
  })
  await c.call('timbre_monitor', {
    action: 'configure',
    rules: { confirmRounds: 2, cooldownMinutes: 120, minDeclaredProbability: 0.01, foreignRunnerUpThreshold: 0.99 }
  })
  await c.internals.startMonitorRound({ trigger: 'manual' })
  const r4 = await c.internals.getActiveMonitorRun().promise
  assert.equal(r4.targets[0].verdict, 'ok')
  assert.equal(r4.targets[0].recovered, true)
  assert.equal(routineRequests.filter(x => x.event?.type === 'timbre.recovered').length, 1)

  // Re-probe test: configure sibling group so Top1 is a sibling -> grey_zone triggers automatic 2nd batch!
  const beforeCreates = createdTasks.length
  await c.call('timbre_monitor', {
    action: 'upsert_target',
    target: { ...probeTarget, route: { ...probeTarget.route, model: 'claude-opus-4.6' } }
  })
  await c.call('timbre_monitor', {
    action: 'configure',
    rules: {
      confirmRounds: 1,
      cooldownMinutes: 0,
      minDeclaredProbability: 0.01,
      reprobeOnGreyZone: true,
      siblingGroups: [['claude-opus-4.6', matchedModel]]
    }
  })
  await c.internals.startMonitorRound({ trigger: 'manual' })
  const r5 = await c.internals.getActiveMonitorRun().promise
  assert.equal(r5.targets[0].verdict, 'grey_zone')
  assert.equal(r5.targets[0].reprobed, true)
  assert.equal(createdTasks.length - beforeCreates, 6) // 3 initial + 3 re-probe!
})

test('watchdog handles target timeouts with cleanup, stale-window alerts, and boot recovery of interrupted runs', async () => {
  const notifications = []
  const routineRequests = []
  const archived = []
  const cancelled = []
  let seq = 0

  const hangingTasks = {
    capabilities: async () => ({ sourceCallContext: true, remoteRoutes: true, hiddenTasks: true }),
    create: async opts => ({ taskId: 'hang-' + (++seq), revision: 1, hidden: Boolean(opts.hidden), resolvedConfig: opts.route }),
    send: async opts => ({ runId: 'hrun-' + opts.taskId }),
    getRun: async ({ runId }) => ({ runId, status: 'running' }),
    readMessages: async () => ({ items: [], nextCursor: null }),
    cancel: async ({ runId }) => { cancelled.push(runId); return { ok: true } },
    archive: async ({ taskId }) => { archived.push(taskId); return { ok: true } }
  }

  const mem = memory()
  const c = chat('wd-test', {
    fetch: mem.fetch,
    tasks: hangingTasks,
    notifications,
    routineRequests,
    exportInternals: true,
    pollMs: 5
  })

  await c.call('timbre_monitor', {
    action: 'upsert_target',
    target: { id: 'slow', label: 'Slow Target', kind: 'route', route: { agentKind: 'codex', providerId: 'prov-slow', model: 'gpt-4o' } }
  })
  await c.call('timbre_monitor', {
    action: 'configure',
    enabled: true,
    target_timeout_ms: 1000,
    round_timeout_ms: 5000,
    stale_window_minutes: 60,
    rules: { confirmRounds: 1, cooldownMinutes: 0 }
  })

  // Override targetTimeoutMs in KV to 25ms for fast deterministic timeout verification
  const st = mem.read()
  st.monitor.targetTimeoutMs = 25
  await mem.fetch('/kv', { method: 'PUT', body: JSON.stringify(st) })

  await c.internals.startMonitorRound({ trigger: 'manual' })
  const timed = await c.internals.getActiveMonitorRun().promise
  assert.equal(timed.status, 'failed')
  assert.equal(timed.targets[0].status, 'target_timeout')
  assert.equal(timed.targets[0].verdict, 'anomaly')
  assert.equal(cancelled.length, 3)
  assert.equal(archived.length, 3)

  // Stale-window watchdog detection (simulate 2 hours elapsed since lastCompletedAt)
  const st2 = mem.read()
  st2.monitor.watchdog.lastCompletedAt = new Date(Date.now() - 120 * 60 * 1000).toISOString()
  st2.monitor.watchdog.lastStalledAlertAt = null
  await mem.fetch('/kv', { method: 'PUT', body: JSON.stringify(st2) })

  const wd1 = await c.internals.checkWatchdog(Date.now())
  assert.equal(wd1.stalled, true)
  assert.equal(routineRequests.filter(x => x.event?.type === 'timbre.stalled').length, 1)
  // Immediate second check suppressed by staleWindow cooldown
  const wd2 = await c.internals.checkWatchdog(Date.now())
  assert.equal(wd2.stalled, false)

  // Simulate leftover 'running' run before restart -> boot recovery marks it interrupted & reports listening
  const st3 = mem.read()
  st3.monitor.runs.push({ id: 'leftover', status: 'running', started_at: new Date().toISOString(), targets: [] })
  st3.monitor.watchdog.status = 'running'
  await mem.fetch('/kv', { method: 'PUT', body: JSON.stringify(st3) })

  const bootEvents = []
  chat('wd-boot', { fetch: mem.fetch, routineRequests: bootEvents, boot: true })
  await new Promise(r => setTimeout(r, 30))
  const afterBoot = mem.read()
  assert.equal(afterBoot.monitor.runs.find(r => r.id === 'leftover').status, 'interrupted')
  assert.equal(bootEvents.some(e => e.action === 'status' && e.status === 'listening'), true)
})
