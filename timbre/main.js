// /kv is a single 64 KiB object shared by the plugin. Serialize read-modify-write.
let writes = Promise.resolve()
function historyTransaction(action) {
  const next = writes.then(async () => {
    const response = await fetch('/kv')
    if (!response.ok) throw Error('HISTORY_UNAVAILABLE')
    const state = await response.json()
    state.records ??= []
    const save = async () => {
      while (new TextEncoder().encode(JSON.stringify(state)).length > 62000 && state.records.length)
        state.records.shift()
      while (new TextEncoder().encode(JSON.stringify(state)).length > 62000 && state.monitor?.runs?.length > 1)
        state.monitor.runs.shift()
      const saved = await fetch('/kv', { method: 'PUT', body: JSON.stringify(state) })
      if (!saved.ok) throw Error('HISTORY_UNAVAILABLE')
    }
    return action(state, save)
  })
  writes = next.catch(() => {})
  return next
}

function summarize(records) {
  const groups = new Map()
  for (const row of records) {
    const { provider, source, group, model, mode, effort, fast, harness, bank } = row
    const key = JSON.stringify([provider, source, group, model, mode, effort, fast, harness, bank])
    if (!groups.has(key)) groups.set(key, {
      provider, source, group, model, mode, effort, fast,
      harness, bank, runs: 0, comparable: 0, matches: 0, calibrated: 0, top1: {}, top5: {}, sum: 0, ms: 0
    })
    const g = groups.get(key)
    g.runs++
    g.ms += row.elapsed_ms
    if (row.match !== null) {
      g.comparable++
      if (row.match) g.matches++
    }
    if (row.probability !== null) {
      g.calibrated++
      g.sum += row.probability
      row.candidates.forEach((id, i) => {
        if (!i) g.top1[id] = (g.top1[id] || 0) + 1
        g.top5[id] = (g.top5[id] || 0) + 1
      })
    }
  }
  return [...groups.values()].map(({ sum, ms, ...g }) => ({
    ...g,
    mean_elapsed_ms: Math.round(ms / g.runs),
    mean_probability: g.calibrated ? sum / g.calibrated : null,
    match_rate: g.comparable ? g.matches / g.comparable : null
  }))
}

function history(args) {
  return historyTransaction(async (state, save) => {
    if (args.action === 'clear') {
      state.records = []
      delete state.salt
      await save()
      return { status: 'cleared' }
    }
    const records = state.records.slice(-Math.max(1, Math.min(100, args.limit ?? 20)))
    return {
      status: 'history', retained: state.records.length, trend: records, groups: summarize(records),
      guidance: 'Oldest first. Only calibrated runs contribute candidate counts. Match rate excludes unknown IDs and incomplete samples. Compare equal settings and bank versions. Provider aliases are local.'
    }
  })
}

async function record(result, request, provider, batchId) {
  return historyTransaction(async (state, save) => {
    const { salt, alias } = await request('provider', {
      salt: state.salt,
      ...(provider ? { provider } : { batchId })
    })
    state.salt = salt
    const { source, group, model, harness, effort, fast } = result.route
    const row = {
      at: result.finished_at, mode: result.mode, provider: alias, source, group, model,
      harness, effort, fast, bank: result.bank.built_at, elapsed_ms: result.elapsed_ms,
      sample_ms: result.samples.map(s => s.elapsed_ms), status: result.status,
      candidates: result.candidates.map(c => c.id), probability: result.probability,
      match: result.matches_declared, alerts: result.alerts
    }
    state.records.push(row)
    state.records = state.records.slice(-100)
    await save()
    return { saved: state.records.includes(row), provider: alias }
  })
}

function payload(response) {
  return JSON.parse(response?.content?.find(item => item.type === 'text')?.text || 'null')
}

function normKind(kind) {
  return kind === 'claude-code' ? 'cc' : kind
}

const STALL_HINT_MS = 45 * 1000

function isRemoteCodex(route) {
  return Boolean(route && normKind(route.agentKind) === 'codex' && route.agentDeviceId)
}

function isPermissionModeRejected(err) {
  const code = String(err?.errorCode || err?.code || '')
  const msg = String(err?.message || '')
  return code === 'PERMISSION_DENIED' || code === 'INVALID_REQUEST' ||
    /PERMISSION_DENIED|exceeds plugin dispatch policy|Unsupported task creation permission/i.test(msg)
}

function isChildPermissionStalled(childRt, now = Date.now()) {
  if (!childRt?.ok) return false
  if (childRt.phase === 'waiting-permission' || childRt.attention === true) return true
  if (childRt.active === true && childRt.last_activity_at == null && typeof childRt.started_at === 'string') {
    const startedMs = Date.parse(childRt.started_at)
    if (Number.isFinite(startedMs) && now - startedMs >= STALL_HINT_MS) return true
  }
  return false
}

function sameRouteConfig(a, b) {
  if (!a || !b) return false
  return normKind(a.agentKind) === normKind(b.agentKind) &&
    a.model === b.model &&
    a.providerId === b.providerId &&
    (a.effort ?? '') === (b.effort ?? '') &&
    Boolean(a.fastMode) === Boolean(b.fastMode) &&
    (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null)
}

function snapshotRuntime(runtime) {
  const profile = runtime.effective
  const source = runtime.route_source
  const route = {
    model: profile.model, harness: profile.harness, effort: profile.effort, fast: profile.fast,
    source: source.kind, group: source.model_group?.name ?? null,
    managed_by: source.managed_by ?? null, fallback_enabled: runtime.fallback_enabled,
    pending_change: !!runtime.pending
  }
  const provider = JSON.stringify([profile.provider_id, profile.provider_device_id ?? null, source.provider_device_id ?? null])
  const pinnedKey = JSON.stringify([provider, profile.harness, profile.model, profile.effort ?? '', Boolean(profile.fast),
    source.kind, source.account_id ?? null])
  const sourceKey = JSON.stringify([pinnedKey, source.managed_by ?? null, source.model_group?.id ?? null])
  const identity = JSON.stringify([sourceKey, runtime.turn_generation, runtime.generation, runtime.last_route_change ?? null])
  return { route, provider, pinnedKey, sourceKey, identity }
}

function extractMessageText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(block => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object' &&
            (block.type === 'text' || block.type === 'output_text') &&
            typeof block.text === 'string') return block.text
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    if (Array.isArray(content.content)) return extractMessageText(content.content)
  }
  return ''
}

async function readRunOutput(taskId, outputMessageId) {
  let cursor
  let matched = null
  let lastAssistant = null
  for (let page = 0; page < 10; page++) {
    const res = await cindy.tasks.readMessages({ taskId, limit: 50, ...(cursor ? { after: cursor } : {}) })
    const items = Array.isArray(res?.items) ? res.items : []
    for (const item of items) {
      if (outputMessageId && item.id === outputMessageId) matched = item
      if (item.role === 'assistant') lastAssistant = item
    }
    if (matched || !res?.nextCursor) break
    cursor = res.nextCursor
  }
  const target = matched || lastAssistant
  return target ? extractMessageText(target.content) : ''
}

async function getLocale() {
  try {
    const { context } = await cindy.request({ kind: 'app-context' })
    const loc = context?.uiLocale ?? context?.locale ?? ''
    return String(loc).startsWith('zh') ? 'zh' : 'en'
  } catch {
    return 'en'
  }
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function fmtMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  return ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms) + 'ms'
}

function fmtPct(p) {
  if (typeof p !== 'number' || !Number.isFinite(p)) return '—'
  return (p * 100).toFixed(1) + '%'
}

async function sendCard(callId, html, height, options = {}) {
  if (!callId || !html) return
  const state = options.state === 'working' ? 'working' : 'done'
  const msg = {
    type: 'card-update', callId, html,
    height: Math.max(96, Math.min(600, Math.round(height || 220))),
    v: 2, state
  }
  if (typeof options.sourceCallId === 'string' && options.sourceCallId && options.sourceCallId !== callId) {
    msg.sourceCallId = options.sourceCallId
  }
  try {
    await cindy.send(msg)
  } catch { /* Optional card rendering must never block tool results. */ }
}

function cardWrap(body) {
  return '<section style="font-family:system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.45;color:var(--text-primary,#18181b);background:var(--surface,#ffffff);border:1px solid var(--border-default,#e5e7eb);border-radius:10px;padding:12px 14px;box-sizing:border-box;">' +
    body + '</section>'
}

function badge(text, tone) {
  const styles = {
    ok: 'background:rgba(16,185,129,0.14);color:#059669;',
    warn: 'background:rgba(245,158,11,0.16);color:#d97706;',
    err: 'background:rgba(239,68,68,0.14);color:#dc2626;',
    info: 'background:rgba(37,99,235,0.14);color:var(--accent,#2563eb);',
    muted: 'background:rgba(107,114,128,0.14);color:var(--text-secondary,#6b7280);'
  }
  return '<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;' +
    (styles[tone] || styles.muted) + '">' + esc(text) + '</span>'
}

function renderRouteCard(route, lang) {
  const zh = lang === 'zh'
  const meta = [
    route.harness,
    route.effort ? (zh ? '推理 ' : 'effort ') + route.effort : null,
    route.fast ? 'fast' : null,
    route.source,
    route.group ? (zh ? '路由组 ' : 'group ') + route.group : null
  ].filter(Boolean).join(' · ')
  const html = cardWrap(
    '<header style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">' +
      '<strong style="font-size:13px;">' + (zh ? '听弦 Timbre · 当前路由' : 'Timbre · Active Route') + '</strong>' +
      (route.pending_change ? badge(zh ? '有待生效变更' : 'Pending change', 'warn') : badge(zh ? '仅元数据' : 'Metadata only', 'muted')) +
    '</header>' +
    '<div style="font-size:14px;font-weight:600;margin-bottom:4px;word-break:break-all;">' + esc(route.model) + '</div>' +
    '<div style="font-size:12px;color:var(--text-secondary,#6b7280);">' + esc(meta) + '</div>'
  )
  return { html, height: 106 }
}

function renderProgressCard(route, completed, total, hidden, lang, options = {}) {
  const zh = lang === 'zh'
  const pct = Math.max(8, Math.round((completed / Math.max(1, total)) * 100))
  const stalled = Number(options.stalled) > 0 ? Number(options.stalled) : 0
  const sub = [
    route?.model,
    route?.harness,
    route?.effort ? (zh ? '推理 ' : 'effort ') + route.effort : null,
    hidden ? (zh ? '后台独立任务' : 'background isolated tasks') : (zh ? '独立任务' : 'isolated tasks')
  ].filter(Boolean).join(' · ')
  let footerText
  let footerColor = 'var(--text-secondary,#6b7280)'
  let height = 126
  if (stalled > 0) {
    footerColor = 'var(--status-warn,#d97706)'
    height = 148
    footerText = zh
      ? '检测到 ' + stalled + ' 个子任务启动后长时间无输出，可能卡在远端权限确认' +
        (options.revealed ? '（已取消隐藏，请在侧栏查看并处理）' : '（请在侧栏对应独立任务中查看并处理）') + '。'
      : stalled + ' sampling task(s) have had no output since start and may be waiting on a remote permission prompt' +
        (options.revealed ? ' (unhidden in the sidebar so you can approve or deny).' : ' (check the isolated tasks in the sidebar).')
  } else if (options.visibleForPermission) {
    height = 138
    footerText = zh
      ? '当前对话非完全访问，三个远端 Codex 独立任务保持可见，如弹出权限确认可直接处理。'
      : 'Parent chat is not in Full access; keeping the three remote Codex tasks visible in case a permission prompt appears.'
  } else {
    footerText = zh
      ? '三个任务并行发送纯文本题目，锁定当前具体路由。稍后查询即可汇总结果。'
      : 'Three clean plain-text tasks pinned to the current concrete route. Poll status shortly for combined results.'
  }
  const html = cardWrap(
    '<header style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">' +
      '<strong style="font-size:13px;">' + (zh ? '听弦 Timbre · 独立采样进行中' : 'Timbre · Isolated Sampling') + '</strong>' +
      badge(completed + '/' + total, stalled > 0 ? 'warn' : 'info') +
    '</header>' +
    '<div style="font-size:12px;color:var(--text-secondary,#6b7280);margin-bottom:8px;">' + esc(sub) + '</div>' +
    '<div style="height:6px;border-radius:999px;background:var(--border-default,#e5e7eb);overflow:hidden;">' +
      '<div style="height:100%;width:' + pct + '%;background:var(--accent,#2563eb);border-radius:999px;transition:width 0.3s ease;"></div>' +
    '</div>' +
    '<footer style="margin-top:8px;font-size:11px;color:' + footerColor + ';">' +
      esc(footerText) +
    '</footer>'
  )
  return { html, height }
}

function renderResultCard(result, lang) {
  const zh = lang === 'zh'
  const modeLabel = result.mode === 'isolated'
    ? (zh ? '独立上下文' : 'Isolated')
    : (zh ? '当前对话' : 'Current chat')

  if (!result.samples) {
    const labels = {
      route_or_turn_changed: zh ? '路由变化 · 已丢弃' : 'Route changed · Discarded',
      duplicate_sample: zh ? '重复回答 · 已丢弃' : 'Duplicate · Discarded',
      sampling_failed: zh ? '采样失败' : 'Sampling failed'
    }
    const title = labels[result.status] || result.status
    const html = cardWrap(
      '<header style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">' +
        '<strong style="font-size:13px;">' + (zh ? '听弦 Timbre' : 'Timbre') + ' · ' + esc(modeLabel) + '</strong>' +
        badge(title, 'err') +
      '</header>' +
      '<div style="font-size:12px;color:var(--text-secondary,#6b7280);">' + esc(result.guidance || title) + '</div>'
    )
    return { html, height: 108 }
  }

  let statusText, statusTone
  if (result.status === 'not_model') {
    statusText = zh ? '非模型特征' : 'Non-model pattern'
    statusTone = 'err'
  } else if (result.status === 'unscorable') {
    statusText = zh ? '样本不足' : 'Unscorable'
    statusTone = 'warn'
  } else if (result.matches_declared === true) {
    statusText = zh ? '首候选一致' : 'Top match agrees'
    statusTone = 'ok'
  } else if (result.matches_declared === false) {
    statusText = zh ? '首候选不同' : 'Top match differs'
    statusTone = 'warn'
  } else if (result.status === 'scored' && !result.bank?.exact_id_in_bank) {
    statusText = zh ? '声明未入库' : 'ID not in bank'
    statusTone = 'muted'
  } else {
    statusText = zh ? '未校准' : 'Uncalibrated'
    statusTone = 'warn'
  }

  const route = result.route || {}
  const matchedBankId = result.bank?.matched_model_id
  const modelDisplay = matchedBankId && matchedBankId !== route.model
    ? route.model + ' → ' + matchedBankId
    : (route.model || '—')
  const routeSub = [
    route.harness,
    route.effort ? (zh ? '推理 ' : 'effort ') + route.effort : null,
    route.fast ? 'fast' : null,
    route.source,
    route.group ? (zh ? '路由组 ' : 'group ') + route.group : null,
    fmtMs(result.elapsed_ms)
  ].filter(Boolean).join(' · ')

  const candidates = Array.isArray(result.candidates) ? result.candidates : []
  const maxScore = candidates.reduce((m, c) => (typeof c.score === 'number' && c.score > m ? c.score : m), 0)
  const minScore = candidates.reduce((m, c) => (typeof c.score === 'number' && c.score < m ? c.score : m), maxScore)

  const rows = candidates.map((c, idx) => {
    const isDeclared = matchedBankId && c.id === matchedBankId
    const barPct = typeof c.probability === 'number'
      ? Math.max(2, Math.min(100, Math.round(c.probability * 100)))
      : (typeof c.score === 'number' && maxScore > minScore
        ? Math.max(8, Math.round(((c.score - minScore) / (maxScore - minScore)) * 92) + 8)
        : (idx === 0 ? 100 : Math.max(12, 80 - idx * 16)))
    const metric = typeof c.probability === 'number'
      ? fmtPct(c.probability)
      : (typeof c.score === 'number' ? c.score.toFixed(3) : '—')
    const barColor = idx === 0
      ? (result.matches_declared === false ? '#d97706' : 'var(--accent,#2563eb)')
      : 'rgba(107,114,128,0.45)'
    return '<tr>' +
      '<td style="padding:4px 6px 4px 0;width:22px;color:var(--text-secondary,#6b7280);font-size:12px;">#' + (idx + 1) + '</td>' +
      '<td style="padding:4px 8px 4px 0;">' +
        '<div style="font-weight:' + (idx === 0 ? '600' : '500') + ';font-size:12.5px;">' +
          esc(c.model) +
          (isDeclared ? ' <span style="font-size:10.5px;padding:1px 5px;border-radius:4px;background:rgba(16,185,129,0.14);color:#059669;">' + (zh ? '声明' : 'declared') + '</span>' : '') +
        '</div>' +
        '<div style="height:4px;margin-top:3px;border-radius:999px;background:var(--border-default,#e5e7eb);overflow:hidden;">' +
          '<div style="height:100%;width:' + barPct + '%;background:' + barColor + ';border-radius:999px;"></div>' +
        '</div>' +
      '</td>' +
      '<td style="padding:4px 8px;font-size:11.5px;color:var(--text-secondary,#6b7280);white-space:nowrap;">' + esc(c.family) + '</td>' +
      '<td style="padding:4px 0;text-align:right;font-variant-numeric:tabular-nums;font-weight:' + (idx === 0 ? '600' : '400') + ';font-size:12px;white-space:nowrap;">' + esc(metric) + '</td>' +
    '</tr>'
  }).join('')

  const sampleChips = (result.samples || []).map((s, i) => {
    const ok = s.accepted
    const oor = s.out_of_range > 0 ? ' · ' + s.out_of_range + (zh ? '越界' : ' OOR') : ''
    const chipBg = ok ? 'var(--bg-secondary,#f5f5f4)' : 'rgba(245,158,11,0.12)'
    return '<span style="display:inline-block;padding:2px 7px;margin:2px 4px 2px 0;border-radius:6px;font-size:11px;background:' +
      chipBg + ';color:var(--text-secondary,#6b7280);">S' + (i + 1) + ': ' +
      s.received + '/' + s.requested + ' · ' + fmtMs(s.elapsed_ms) + oor + '</span>'
  }).join('')

  const seqNote = result.sequence
    ? '<div style="margin-top:4px;font-size:11px;color:var(--text-secondary,#6b7280);">' +
        (zh ? '序列特征：' : 'Sequence: ') +
        'autocorr ' + (typeof result.sequence.autocorrelation === 'number' ? result.sequence.autocorrelation.toFixed(3) : '—') +
        ' · small-step ' + (typeof result.sequence.small_step_share === 'number' ? fmtPct(result.sequence.small_step_share) : '—') +
      '</div>'
    : ''

  const body =
    '<header style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">' +
      '<div><strong style="font-size:13.5px;">' + (zh ? '听弦 Timbre' : 'Timbre') + '</strong> ' + badge(modeLabel, 'muted') + '</div>' +
      badge(statusText, statusTone) +
    '</header>' +
    '<div style="padding:7px 9px;border-radius:7px;background:var(--bg-secondary,#f5f5f4);margin-bottom:10px;">' +
      '<div style="font-size:12.5px;font-weight:600;word-break:break-all;">' + esc(modelDisplay) + '</div>' +
      '<div style="font-size:11.5px;color:var(--text-secondary,#6b7280);margin-top:2px;">' + esc(routeSub) + '</div>' +
    '</div>' +
    (rows
      ? '<table style="width:100%;border-collapse:collapse;margin-bottom:8px;"><tbody>' + rows + '</tbody></table>'
      : '<div style="padding:8px 0;font-size:12px;color:var(--text-secondary,#6b7280);">' +
          (zh ? '未生成有效候选排名。' : 'No candidate ranking produced.') +
        '</div>') +
    '<div style="margin-top:4px;">' + sampleChips + '</div>' +
    seqNote +
    '<footer style="margin-top:8px;padding-top:6px;border-top:1px solid var(--border-default,#e5e7eb);font-size:11px;color:var(--text-secondary,#6b7280);">' +
      (zh
        ? '参考库 ' + (result.bank?.identities ?? 89) + ' 个指纹 · 统计候选仅供参考，不构成身份证明或流量占比。'
        : 'Bank of ' + (result.bank?.identities ?? 89) + ' fingerprints · Statistical candidates only; not proof of identity or traffic share.') +
    '</footer>'

  const height = 175 + candidates.length * 36 + (result.sequence ? 18 : 0)
  return { html: cardWrap(body), height }
}

const starting = new Set()
const polling = new Map()

async function cleanupChildren(children, runs, hidden) {
  if (Array.isArray(runs)) {
    for (const r of runs) {
      if (!r?.runId) continue
      try { await cindy.tasks.cancel?.({ runId: r.runId, requestKey: 'timbre-cancel-' + r.runId }) } catch {}
    }
  }
  if (hidden && Array.isArray(children)) {
    for (const taskId of children) {
      if (!taskId) continue
      try { await cindy.tasks.archive?.({ taskId }) } catch {}
    }
  }
}

async function pollBatch(session, callId, request) {
  const prev = polling.get(session)
  const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(async () => {
    const state = await request('batch_poll_state')
    if (state.status === 'no_batch') return { status: 'no_batch' }
    if (state.status === 'done') {
      if (!state.cardFinalized) {
        const lang = await getLocale()
        const card = renderResultCard(state.result, lang)
        const targetCallId = state.cardCallId || callId
        await sendCard(targetCallId, card.html, card.height, { state: 'done', sourceCallId: callId })
        try { await request('batch_set_meta', { id: state.id, cardFinalized: true }) } catch {}
      }
      return state.result
    }

    let finalResult = null
    const terminalRunIds = new Set()
    let stalledCount = 0
    let revealedNow = false
    const checkRemoteStall = isRemoteCodex(state.pinnedRoute)

    for (const item of state.runs || []) {
      const runInfo = await cindy.tasks.getRun({ runId: item.runId })
      const status = runInfo?.status
      if (status === 'completed') {
        terminalRunIds.add(item.runId)
        let routeChanged = false
        let childRoute = null
        let childPinnedKey = null
        if (runInfo.acceptedConfig && !sameRouteConfig(runInfo.acceptedConfig, state.pinnedRoute)) {
          routeChanged = true
        }
        const rtRes = await cindy.host.call('cindy_helper', 'get_session_runtime', { session_id: item.taskId })
        if (rtRes?.isError) {
          routeChanged = true
        } else {
          const childRt = payload(rtRes)
          if (!childRt?.ok || childRt.session_id !== item.taskId ||
              !childRt.effective?.model || !childRt.effective?.provider_id || !childRt.route_source?.kind ||
              childRt.last_route_change != null) {
            routeChanged = true
            if (childRt?.effective && childRt?.route_source) childRoute = snapshotRuntime(childRt).route
          } else {
            const snap = snapshotRuntime(childRt)
            childRoute = snap.route
            childPinnedKey = snap.pinnedKey
            if (childPinnedKey !== state.pinnedKey) routeChanged = true
          }
        }
        let text = ''
        if (!routeChanged) text = await readRunOutput(item.taskId, runInfo.outputMessageId)
        const elapsedMs = typeof runInfo.completedAt === 'number' && typeof runInfo.acceptedAt === 'number'
          ? Math.max(0, runInfo.completedAt - runInfo.acceptedAt)
          : Math.max(0, Date.now() - (item.sentAt || Date.now()))
        const submitted = await request('batch_submit_sample', {
          id: state.id, index: item.index, text, elapsed_ms: elapsedMs,
          childRoute, childPinnedKey, routeChanged
        })
        if (submitted.status === 'finished' || submitted.status === 'done') {
          finalResult = submitted.result
          break
        }
      } else if (status === 'failed' || status === 'cancelled' || status === 'interrupted') {
        terminalRunIds.add(item.runId)
        const failed = await request('batch_fail_child', {
          id: state.id, index: item.index, run_status: status
        })
        finalResult = failed.result
        break
      } else if (status === 'running' && checkRemoteStall) {
        try {
          const rtRes = await cindy.host.call('cindy_helper', 'get_session_runtime', { session_id: item.taskId })
          if (!rtRes?.isError && isChildPermissionStalled(payload(rtRes))) {
            stalledCount++
            if (state.hidden && typeof cindy.tasks.setHidden === 'function') {
              try {
                await cindy.tasks.setHidden({ taskId: item.taskId, hidden: false })
                revealedNow = true
              } catch {}
            }
          }
        } catch {}
      }
    }

    if (finalResult) {
      if (finalResult.samples) {
        try { finalResult.history = await record(finalResult, request, null, state.id) }
        catch { finalResult.history = { saved: false, reason: 'HISTORY_UNAVAILABLE' } }
      }
      await notify(finalResult)
      const lang = await getLocale()
      const card = renderResultCard(finalResult, lang)
      const targetCallId = state.cardCallId || callId
      await sendCard(targetCallId, card.html, card.height, { state: 'done', sourceCallId: callId })
      try {
        await request('batch_set_meta', {
          id: state.id,
          history: finalResult.history,
          notified: finalResult.notified,
          cardFinalized: true
        })
      } catch {}
      const remaining = (state.runs || []).filter(r => !terminalRunIds.has(r.runId))
      await cleanupChildren(state.children, remaining, state.autoArchive ?? state.hidden)
      return finalResult
    }

    const statusObj = await request('batch_status', {
      id: state.id,
      ...(revealedNow ? { revealed: true } : {})
    })
    const effectiveHidden = statusObj.hidden ?? state.hidden
    const lang = await getLocale()
    const card = renderProgressCard(
      state.route, statusObj.completed ?? 0, statusObj.total ?? 3, effectiveHidden, lang,
      { stalled: stalledCount, revealed: revealedNow, visibleForPermission: state.visibleForPermission }
    )
    const targetCallId = state.cardCallId || callId
    await sendCard(targetCallId, card.html, card.height, { state: 'working', sourceCallId: callId })
    return {
      ...statusObj,
      ...(stalledCount > 0 ? { stalled_samples: stalledCount } : {}),
      ...(revealedNow ? { revealed: true } : {}),
      next: stalledCount > 0
        ? 'One or more sampling tasks have had no output since start and may be waiting on a remote permission prompt' +
          (revealedNow ? ' (unhidden in the sidebar so the user can approve or deny).' : ' (check the visible isolated tasks in the sidebar).') +
          ' Poll timbre_batch with action=status again after handling or waiting.'
        : 'Wait a moment and check timbre_batch with action=status again.'
    }
  })
  polling.set(session, run)
  try {
    return await run
  } finally {
    if (polling.get(session) === run) polling.delete(session)
  }
}

async function isolated(action, session, callId, request, runtime, snap) {
  if (action === 'status') return pollBatch(session, callId, request)
  if (action !== 'start') throw Error('INVALID_REQUEST')
  if (starting.has(session)) return { status: 'already_running' }
  starting.add(session)
  const tasks = []
  const sentRuns = []
  let batch
  let hidden = false
  try {
    const previous = await request('batch_status')
    if (previous.status === 'running') return previous
    const caps = await cindy.tasks?.capabilities()
    if (!caps?.sourceCallContext) return { status: 'isolated_unsupported' }
    const p = runtime.effective
    // Pin concrete route without modelGroup so parallel tasks do not load-balance across sources.
    const route = {
      agentKind: normKind(p.harness),
      model: p.model,
      providerId: p.provider_id,
      effort: p.effort ?? '',
      fastMode: Boolean(p.fast)
    }
    if (p.provider_device_id && p.provider_device_id !== 'local') {
      if (!caps.remoteRoutes) return { status: 'remote_route_unsupported' }
      route.agentDeviceId = p.provider_device_id
    }
    const remoteCodex = isRemoteCodex(route)
    const parentPerm = typeof runtime.permission_mode === 'string' ? runtime.permission_mode : null
    // Inherit bypassPermissions (never escalate) on remote Codex so exec-server startup scans do not stall hidden tasks for 10m.
    let useBypass = remoteCodex && parentPerm === 'bypassPermissions'
    let visibleForPermission = remoteCodex && parentPerm !== null && !useBypass
    hidden = caps.hiddenTasks === true && !visibleForPermission
    for (let i = 1; i <= 3; i++) {
      const makeCreateOpts = (withBypass, useHidden, suffix = '') => {
        const opts = {
          route, callId, isolatedWorkspace: true,
          requestKey: 'timbre-' + callId + '-create-' + i + suffix,
          title: 'Timbre · ' + i + '/3'
        }
        if (useHidden) opts.hidden = true
        if (withBypass) opts.permissionMode = 'bypassPermissions'
        return opts
      }
      let created
      try {
        created = await cindy.tasks.create(makeCreateOpts(useBypass, hidden))
      } catch (createErr) {
        if (!useBypass || !isPermissionModeRejected(createErr)) throw createErr
        useBypass = false
        visibleForPermission = true
        hidden = false
        for (const prior of tasks) {
          if (prior?.taskId) {
            try { await cindy.tasks.setHidden?.({ taskId: prior.taskId, hidden: false }) } catch {}
          }
        }
        created = await cindy.tasks.create(makeCreateOpts(false, false, '-fallback'))
      }
      if (created?.resolvedConfig && !sameRouteConfig(created.resolvedConfig, route))
        throw Error('ROUTE_MISMATCH_ON_CREATE')
      tasks.push(created)
    }
    batch = await request('batch_begin', {
      pinnedKey: snap.pinnedKey, pinnedRoute: route, hidden, visibleForPermission,
      provider: snap.provider, children: tasks.map(t => t.taskId)
    })
    if (batch.status !== 'ready') return batch
    for (const [i, task] of tasks.entries()) {
      const sentAt = Date.now()
      const run = await cindy.tasks.send({
        taskId: task.taskId, expectedRevision: task.revision,
        requestKey: 'timbre-' + callId + '-send-' + i,
        text: batch.questions[i].prompt
      })
      if (!run?.runId) throw Error('DISPATCH_UNKNOWN')
      sentRuns.push({ index: i, taskId: task.taskId, runId: run.runId, sentAt })
    }
    await request('batch_attach_runs', { id: batch.id, runs: sentRuns, cardCallId: callId })
    const lang = await getLocale()
    const card = renderProgressCard(snap.route, 0, 3, hidden, lang, { visibleForPermission })
    await sendCard(callId, card.html, card.height, { state: 'working' })
    return {
      status: 'started', total: 3, hidden,
      ...(useBypass ? { inherited_permission_mode: 'bypassPermissions' } : {}),
      next: visibleForPermission
        ? 'Isolated remote Codex tasks are kept visible in the sidebar in case a permission prompt appears. Wait a moment and call timbre_batch with action=status in this parent chat for the combined result. Do not start again. Keeps alive while running (up to 45 minutes).'
        : 'Wait a moment and call timbre_batch with action=status in this parent chat for the combined result. Do not start again. Keeps alive while running (up to 45 minutes).'
    }
  } catch (err) {
    if (batch?.id) await request('batch_abort', { id: batch.id })
    await cleanupChildren(tasks.map(t => t.taskId), sentRuns, hidden)
    if (err?.message === 'ROUTE_MISMATCH_ON_CREATE') {
      return {
        status: 'route_or_turn_changed', mode: 'isolated',
        guidance: 'Created task route did not match the pinned concrete route. Batch cancelled.'
      }
    }
    return {
      status: 'dispatch_failed', created: tasks.length,
      guidance: hidden
        ? 'Failed to start isolated background tasks. No automatic retry.'
        : 'Check the visible tasks. A task may already be running. No automatic retry.'
    }
  } finally {
    starting.delete(session)
  }
}

async function schedule(args, session, harness) {
  if (typeof args.cron !== 'string' || args.cron.trim().split(/\s+/).length !== 5 ||
      typeof args.timezone !== 'string' || !args.timezone) throw Error('INVALID_REQUEST')
  const agentKind = harness === 'cc' ? 'claude-code' : harness
  if (!['claude-code', 'codex', 'pi', 'acp'].includes(agentKind)) return { status: 'unsupported_harness' }
  try {
    const response = await cindy.host.call('cindy_scheduler', 'schedule_create', {
      name: 'Timbre', cronExpr: args.cron, timezone: args.timezone, recurring: true,
      agentKind, targetSessionId: session, silentWhenIdle: true,
      prompt: '$timbre Run one current-chat fingerprint check with timbre_start and timbre_submit. Never create schedules. If alerts are nonempty, the route changes or sampling fails, report the anomaly and limitations via schedule_notify_current_run. Otherwise remain quiet. Never include raw answers.'
    })
    if (response?.isError) return { status: 'schedule_rejected' }
    const data = payload(response)
    const id = data?.data?.id
    if (data?.ok && id && data.data.targetSessionId === session && data.data.recurring === true)
      return { status: 'scheduled', schedule_id: id, cron: args.cron, timezone: args.timezone }
  } catch { /* A lost acknowledgement is not permission to create again. */ }
  return { status: 'schedule_unconfirmed', guidance: 'Inspect Cindy Automations before retrying.' }
}

async function notify(result) {
  const key = result.alerts?.[0] || result.status
  const messages = {
    route_or_turn_changed: '采样期间路由或配置发生变化，本轮已丢弃。',
    duplicate_sample: '检测到重复回答，本轮已丢弃。',
    sampling_failed: '独立采样任务未能全部完成，本轮已中止。',
    top_candidate_differs: '第一候选与声明模型不同，请结合历史复核。统计结果无法证明模型被替换。',
    insufficient_evidence: '本次检测没有得到可校准的结果，请检查样本。'
  }
  if (!messages[key]) return
  const english = {
    route_or_turn_changed: 'The route or settings changed. Samples discarded.',
    duplicate_sample: 'Duplicate answer. Samples discarded.',
    sampling_failed: 'One or more isolated sampling tasks failed to complete.',
    top_candidate_differs: 'Top match differs from the declared model. Review history. This is not proof of substitution.',
    insufficient_evidence: 'No calibrated result. Check sample quality.'
  }
  const lang = await getLocale()
  const message = lang === 'zh' ? messages[key] : english[key]
  try {
    result.notified = !!(await cindy.send({ type: 'notify', tone: 'warning', text: message }))?.ok
  } catch { result.notified = false }
}

// ---------- Multi-target background monitoring, anomaly rules, watchdog & routineEvents ----------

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

const MAX_MONITOR_TARGETS = 24
const MAX_MONITOR_RUNS = 15
const MONITOR_TICK_MS = 30 * 1000
const MONITOR_POLL_MS = 2500

function clampInt(val, min, max, fallback) {
  return Number.isInteger(val) ? Math.min(max, Math.max(min, val)) : fallback
}

function clampNum(val, min, max, fallback) {
  return typeof val === 'number' && Number.isFinite(val) ? Math.min(max, Math.max(min, val)) : fallback
}

function normalizeMonitorRules(raw, base = DEFAULT_MONITOR_RULES) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const b = base && typeof base === 'object' ? base : DEFAULT_MONITOR_RULES
  const siblingGroups = Array.isArray(src.siblingGroups)
    ? src.siblingGroups
        .filter(g => Array.isArray(g))
        .map(g => [...new Set(g.map(x => String(x || '').trim()).filter(Boolean))])
        .filter(g => g.length >= 2)
        .slice(0, 32)
    : (Array.isArray(b.siblingGroups) ? b.siblingGroups : [])
  return {
    minDeclaredProbability: clampNum(src.minDeclaredProbability, 0, 1, b.minDeclaredProbability ?? 0.5),
    baselineWindow: clampInt(src.baselineWindow, 3, 30, b.baselineWindow ?? 7),
    baselineDropThreshold: clampNum(src.baselineDropThreshold, 0.05, 1, b.baselineDropThreshold ?? 0.25),
    foreignRunnerUpThreshold: clampNum(src.foreignRunnerUpThreshold, 0.05, 1, b.foreignRunnerUpThreshold ?? 0.2),
    confirmRounds: clampInt(src.confirmRounds, 1, 5, b.confirmRounds ?? 2),
    cooldownMinutes: clampInt(src.cooldownMinutes, 0, 1440, b.cooldownMinutes ?? 120),
    reprobeOnGreyZone: typeof src.reprobeOnGreyZone === 'boolean' ? src.reprobeOnGreyZone : Boolean(b.reprobeOnGreyZone),
    siblingGroups
  }
}

function parseCronField(field, min, max, isDow = false) {
  if (typeof field !== 'string' || !field.trim()) return null
  const values = new Set()
  const restricted = field !== '*'
  for (const rawPart of field.split(',')) {
    const part = rawPart.trim()
    if (!part) return null
    const stepParts = part.split('/')
    if (stepParts.length > 2) return null
    const rangeStr = stepParts[0]
    let step = 1
    if (stepParts.length === 2) {
      if (!/^\d+$/.test(stepParts[1])) return null
      step = Number(stepParts[1])
      if (step < 1 || step > max - min + 1) return null
    }
    let start, end
    if (rangeStr === '*') {
      start = min
      end = max
    } else if (rangeStr.includes('-')) {
      const bounds = rangeStr.split('-')
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) return null
      start = Number(bounds[0])
      end = Number(bounds[1])
      if (start < min || end > max || start > end) return null
    } else {
      if (!/^\d+$/.test(rangeStr)) return null
      start = Number(rangeStr)
      end = stepParts.length === 2 ? max : start
      if (start < min || start > max) return null
    }
    for (let n = start; n <= end; n += step) {
      values.add(isDow && n === 7 ? 0 : n)
    }
  }
  return values.size > 0 ? { values, restricted } : null
}

function parseCron(expr) {
  if (typeof expr !== 'string') return null
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const minute = parseCronField(parts[0], 0, 59)
  const hour = parseCronField(parts[1], 0, 23)
  const dom = parseCronField(parts[2], 1, 31)
  const mon = parseCronField(parts[3], 1, 12)
  const dow = parseCronField(parts[4], 0, 7, true)
  if (!minute || !hour || !dom || !mon || !dow) return null
  return { minute, hour, dom, mon, dow }
}

function validateTimezone(tz) {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 80) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() })
    return true
  } catch {
    return false
  }
}

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

function getZonedParts(date, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23'
  })
  const map = {}
  for (const p of dtf.formatToParts(date)) map[p.type] = p.value
  const year = Number(map.year)
  const month = Number(map.month)
  const day = Number(map.day)
  const hour = Number(map.hour) % 24
  const minute = Number(map.minute)
  const dow = WEEKDAY_MAP[map.weekday] ?? 0
  const pad = n => String(n).padStart(2, '0')
  return {
    year, month, day, hour, minute, dow,
    minuteKey: `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`
  }
}

function cronMatches(parsed, parts) {
  if (!parsed || !parts) return false
  if (!parsed.minute.values.has(parts.minute)) return false
  if (!parsed.hour.values.has(parts.hour)) return false
  if (!parsed.mon.values.has(parts.month)) return false
  const domMatch = parsed.dom.values.has(parts.day)
  const dowMatch = parsed.dow.values.has(parts.dow)
  if (parsed.dom.restricted && parsed.dow.restricted) return domMatch || dowMatch
  return domMatch && dowMatch
}

function defaultMonitor() {
  return {
    enabled: false,
    enabledAt: null,
    cron: '0 * * * *',
    timezone: 'UTC',
    concurrency: 1,
    targetTimeoutMs: 10 * 60 * 1000,
    roundTimeoutMs: 30 * 60 * 1000,
    staleWindowMinutes: 90,
    notifyDesktop: true,
    emitEvents: true,
    rules: normalizeMonitorRules(DEFAULT_MONITOR_RULES),
    targets: [],
    targetState: {},
    runs: [],
    watchdog: {
      status: 'idle',
      lastCompletedAt: null,
      lastRunStartedAt: null,
      lastScheduledMinuteKey: null,
      lastStalledAlertAt: null
    }
  }
}

function ensureMonitor(state) {
  const def = defaultMonitor()
  const m = state.monitor && typeof state.monitor === 'object' ? state.monitor : {}
  const mon = {
    enabled: Boolean(m.enabled),
    enabledAt: typeof m.enabledAt === 'string' ? m.enabledAt : null,
    cron: typeof m.cron === 'string' && parseCron(m.cron) ? m.cron.trim() : def.cron,
    timezone: typeof m.timezone === 'string' && validateTimezone(m.timezone) ? m.timezone.trim() : def.timezone,
    concurrency: clampInt(m.concurrency, 1, 2, def.concurrency),
    targetTimeoutMs: clampInt(m.targetTimeoutMs, 1000, 30 * 60 * 1000, def.targetTimeoutMs),
    roundTimeoutMs: clampInt(m.roundTimeoutMs, 2000, 120 * 60 * 1000, def.roundTimeoutMs),
    staleWindowMinutes: clampInt(m.staleWindowMinutes, 0, 1440, def.staleWindowMinutes),
    notifyDesktop: typeof m.notifyDesktop === 'boolean' ? m.notifyDesktop : def.notifyDesktop,
    emitEvents: typeof m.emitEvents === 'boolean' ? m.emitEvents : def.emitEvents,
    rules: normalizeMonitorRules(m.rules, def.rules),
    targets: Array.isArray(m.targets) ? m.targets.slice(0, MAX_MONITOR_TARGETS) : [],
    targetState: m.targetState && typeof m.targetState === 'object' ? m.targetState : {},
    runs: Array.isArray(m.runs) ? m.runs.slice(-MAX_MONITOR_RUNS) : [],
    watchdog: {
      status: ['idle', 'running', 'stalled'].includes(m.watchdog?.status) ? m.watchdog.status : 'idle',
      lastCompletedAt: typeof m.watchdog?.lastCompletedAt === 'string' ? m.watchdog.lastCompletedAt : null,
      lastRunStartedAt: typeof m.watchdog?.lastRunStartedAt === 'string' ? m.watchdog.lastRunStartedAt : null,
      lastScheduledMinuteKey: typeof m.watchdog?.lastScheduledMinuteKey === 'string' ? m.watchdog.lastScheduledMinuteKey : null,
      lastStalledAlertAt: typeof m.watchdog?.lastStalledAlertAt === 'string' ? m.watchdog.lastStalledAlertAt : null
    }
  }
  state.monitor = mon
  return mon
}

function sanitizeTargetId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return s || ('target-' + Math.random().toString(36).slice(2, 8))
}

function normalizeConcreteRoute(raw) {
  if (!raw || typeof raw !== 'object') return null
  const kind = normKind(String(raw.agentKind || raw.harness || '').trim())
  if (!['cc', 'codex', 'pi', 'acp'].includes(kind)) return null
  const providerId = String(raw.providerId || raw.provider_id || '').trim()
  const model = String(raw.model || '').trim()
  if (!providerId || !model) return null
  const route = {
    agentKind: kind,
    providerId,
    model,
    effort: typeof raw.effort === 'string' ? raw.effort.trim() : '',
    fastMode: Boolean(raw.fastMode ?? raw.fast)
  }
  const dev = raw.agentDeviceId ?? raw.provider_device_id ?? null
  if (typeof dev === 'string' && dev.trim() && dev.trim() !== 'local') {
    route.agentDeviceId = dev.trim()
  }
  return route
}

function normalizeMonitorTarget(raw) {
  if (!raw || typeof raw !== 'object') return null
  const kind = raw.kind === 'provider_group' ? 'provider_group' : 'route'
  const id = sanitizeTargetId(raw.id || raw.label || raw.route?.model || raw.group?.model)
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true
  const permissionMode = ['ask', 'auto', 'bypassPermissions'].includes(raw.permissionMode) ? raw.permissionMode : undefined
  const rules = raw.rules && typeof raw.rules === 'object' ? normalizeMonitorRules(raw.rules) : undefined
  if (kind === 'provider_group') {
    const g = raw.group && typeof raw.group === 'object' ? raw.group : {}
    const agentKind = normKind(String(g.agentKind || g.harness || '').trim())
    const providerId = String(g.providerId || g.provider_id || '').trim()
    const model = String(g.model || '').trim()
    if (!['cc', 'codex', 'pi', 'acp'].includes(agentKind) || !providerId || !model) return null
    const group = {
      providerId,
      agentKind,
      model,
      effort: typeof g.effort === 'string' ? g.effort.trim() : '',
      fastMode: Boolean(g.fastMode ?? g.fast),
      includePaused: Boolean(g.includePaused)
    }
    if (typeof g.device === 'string' && g.device.trim() && g.device.trim() !== 'local') {
      group.device = g.device.trim()
    }
    const label = String(raw.label || (group.model + ' · group')).trim().slice(0, 80)
    return {
      id, label, enabled, kind, group,
      ...(permissionMode ? { permissionMode } : {}),
      ...(rules ? { rules } : {})
    }
  }
  const route = normalizeConcreteRoute(raw.route || raw)
  if (!route) return null
  const label = String(raw.label || (route.model + (route.effort ? ' (' + route.effort + ')' : ''))).trim().slice(0, 80)
  return {
    id, label, enabled, kind: 'route', route,
    ...(permissionMode ? { permissionMode } : {}),
    ...(rules ? { rules } : {})
  }
}

function routeDedupKey(route, accountHint = null) {
  return JSON.stringify([
    normKind(route.agentKind),
    route.providerId,
    route.agentDeviceId ?? 'local',
    route.model,
    route.effort ?? '',
    Boolean(route.fastMode),
    accountHint ?? null
  ])
}

async function nodeRequest(method, params = {}, callId = null) {
  const req = { method, timeoutMs: 30000, params }
  if (callId) {
    req.callId = callId
    req.cancelWithCall = true
  }
  const reply = await cindy.node.request(req)
  if (!reply?.ok) throw Error('SCORER_UNAVAILABLE')
  return reply.result
}

async function computeProviderAlias(state, rawProvider, callId = null) {
  const { salt, alias } = await nodeRequest('provider_alias', { salt: state.salt, provider: rawProvider }, callId)
  state.salt = salt
  return alias
}

function sanitizeTargetForView(target, targetState, providerAlias) {
  const base = target.kind === 'provider_group'
    ? {
        model: target.group.model,
        harness: target.group.agentKind,
        effort: target.group.effort,
        fast: target.group.fastMode,
        remote: Boolean(target.group.device),
        include_paused: Boolean(target.group.includePaused)
      }
    : {
        model: target.route.model,
        harness: target.route.agentKind,
        effort: target.route.effort,
        fast: target.route.fastMode,
        remote: Boolean(target.route.agentDeviceId)
      }
  const st = targetState?.[target.id] || null
  return {
    id: target.id,
    label: target.label,
    kind: target.kind,
    enabled: target.enabled,
    provider_alias: providerAlias || null,
    ...base,
    ...(target.permissionMode ? { permission_mode: target.permissionMode } : {}),
    ...(target.rules ? { rules: target.rules } : {}),
    state: st
      ? {
          last_verdict: st.lastVerdict ?? null,
          last_severity: st.lastSeverity ?? null,
          last_reasons: st.lastReasons ?? [],
          last_top1: st.lastTop1 ?? null,
          last_declared_prob: st.lastDeclaredProb ?? null,
          baseline_prob: st.baselineProb ?? null,
          baseline_count: Array.isArray(st.recentProbs) ? st.recentProbs.length : 0,
          consecutive_failures: st.consecutiveFailures ?? 0,
          last_completed_at: st.lastCompletedAt ?? null,
          last_alert_at: st.lastAlertAt ?? null
        }
      : null
  }
}

async function expandMonitorTargets(targets, subsetIds = null) {
  const filterSet = Array.isArray(subsetIds) && subsetIds.length > 0 ? new Set(subsetIds) : null
  const seen = new Set()
  const items = []
  const warnings = []
  let dedupedCount = 0

  for (const target of targets) {
    if (!target.enabled && !filterSet) continue
    if (filterSet && !filterSet.has(target.id)) continue
    if (target.kind === 'provider_group') {
      const g = target.group
      let groupData = null
      try {
        const res = await cindy.host.call('cindy_helper', 'get_provider_group', {
          providerId: g.providerId,
          ...(g.device ? { device: g.device } : {})
        })
        if (res?.isError) {
          warnings.push({ target_id: target.id, reason: 'provider_group_unavailable' })
          continue
        }
        groupData = payload(res)
      } catch {
        warnings.push({ target_id: target.id, reason: 'provider_group_unavailable' })
        continue
      }
      const rawMembers = Array.isArray(groupData?.members)
        ? groupData.members
        : (Array.isArray(groupData?.config?.members) ? groupData.config.members : [])
      let added = 0
      for (let i = 0; i < rawMembers.length; i++) {
        const m = rawMembers[i]
        if (!m || typeof m !== 'object') continue
        const paused = Boolean(m.paused) || m.state === 'paused' || m.state === 'disabled' || m.enabled === false
        if (paused && !g.includePaused) continue
        const memberProviderId = String(m.providerId || m.provider_id || '').trim()
        if (!memberProviderId) continue
        const dev = m.agentDeviceId ?? m.deviceId ?? m.providerDeviceId ?? g.device ?? null
        const concrete = normalizeConcreteRoute({
          agentKind: g.agentKind,
          providerId: memberProviderId,
          model: g.model,
          effort: g.effort,
          fastMode: g.fastMode,
          ...(dev && dev !== 'local' ? { agentDeviceId: String(dev) } : {})
        })
        if (!concrete) continue
        const accountHint = typeof m.accountId === 'string' && m.accountId ? m.accountId : null
        const dKey = routeDedupKey(concrete, accountHint)
        if (seen.has(dKey)) {
          dedupedCount++
          continue
        }
        seen.add(dKey)
        const suffix = m.deviceName || m.providerName || ('m' + (i + 1))
        const memberId = sanitizeTargetId(target.id + '-' + (m.memberId || m.key || (i + 1)))
        items.push({
          targetId: memberId,
          parentTargetId: target.id,
          label: (target.label + ' · ' + suffix).slice(0, 80),
          route: concrete,
          permissionMode: target.permissionMode,
          rules: target.rules,
          groupName: groupData?.name || groupData?.groupName || target.label
        })
        added++
      }
      if (added === 0) warnings.push({ target_id: target.id, reason: 'provider_group_empty' })
      continue
    }

    const concrete = normalizeConcreteRoute(target.route)
    if (!concrete) {
      warnings.push({ target_id: target.id, reason: 'invalid_route' })
      continue
    }
    const dKey = routeDedupKey(concrete)
    if (seen.has(dKey)) {
      dedupedCount++
      continue
    }
    seen.add(dKey)
    items.push({
      targetId: target.id,
      parentTargetId: target.id,
      label: target.label,
      route: concrete,
      permissionMode: target.permissionMode,
      rules: target.rules,
      groupName: null
    })
  }

  return { items, dedupedCount, warnings }
}

async function reportRoutineStatus(status) {
  try {
    await cindy.send({ type: 'routine-request', action: 'status', status })
  } catch { /* Older hosts may not support routine-request. */ }
}

async function publishRoutineEvent(id, type, subject, data) {
  const cleanData = {}
  for (const [k, v] of Object.entries(data || {})) {
    if (typeof v === 'string') cleanData[k] = v.slice(0, 800)
    else if (typeof v === 'number' && Number.isFinite(v)) cleanData[k] = v
    else if (typeof v === 'boolean') cleanData[k] = v
  }
  try {
    return await cindy.send({
      type: 'routine-request',
      action: 'publish',
      event: {
        id: String(id).slice(0, 128),
        type,
        occurredAt: Date.now(),
        subject: String(subject).slice(0, 200),
        data: cleanData
      }
    })
  } catch {
    return { ok: false }
  }
}

async function sendDesktopNotify(text, tone = 'warning') {
  try {
    return !!(await cindy.send({ type: 'notify', tone, text }))?.ok
  } catch {
    return false
  }
}

function sleep(ms) {
  if (typeof setTimeout !== 'function') return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}

function monitorPollDelay() {
  const override = typeof globalThis !== 'undefined' && globalThis.__TIMBRE_TEST_POLL_MS__
  return Number.isInteger(override) && override >= 0 ? override : MONITOR_POLL_MS
}

let activeMonitorRun = null
let monitorTimer = null
let monitorChannel = null

function broadcastMonitor(msg) {
  try { monitorChannel?.postMessage(msg) } catch {}
}

async function runMonitorTargetBatch(item, runId, attempt, rules, baseline, deadlineMs, isCancelled) {
  const started = Date.now()
  const tasks = []
  const sentRuns = []
  let hidden = false
  const route = item.route
  const displayRoute = {
    model: route.model,
    harness: route.agentKind,
    effort: route.effort,
    fast: route.fastMode,
    source: route.agentDeviceId ? (route.agentDeviceId.startsWith('share:') ? 'share' : 'remote') : 'local',
    group: item.groupName ?? null,
    managed_by: null,
    fallback_enabled: false,
    pending_change: false
  }
  const rawProviderFallback = JSON.stringify([route.providerId, route.agentDeviceId ?? null, route.agentDeviceId ?? null])

  const makeFailure = async (status, extra = {}) => {
    const failRes = {
      status, mode: 'monitor', route: displayRoute,
      started_at: new Date(started).toISOString(),
      finished_at: new Date().toISOString(),
      elapsed_ms: Math.max(0, Date.now() - started),
      ...extra
    }
    const evaluation = await nodeRequest('evaluate_anomaly', { result: failRes, rules, baseline })
    return { result: failRes, evaluation, rawProvider: rawProviderFallback }
  }

  try {
    const caps = await cindy.tasks?.capabilities?.()
    if (!caps) return await makeFailure('sampling_failed', { error: 'tasks_unsupported' })
    if (route.agentDeviceId && !caps.remoteRoutes) {
      return await makeFailure('sampling_failed', { error: 'remote_route_unsupported' })
    }
    const { questions } = await nodeRequest('monitor_challenges')
    hidden = caps.hiddenTasks === true
    let permissionMode = item.permissionMode

    for (let i = 0; i < 3; i++) {
      if (isCancelled()) return await makeFailure('sampling_failed', { error: 'cancelled' })
      const makeOpts = (perm, useHidden, suffix = '') => {
        const opts = {
          route,
          isolatedWorkspace: true,
          requestKey: `timbre-mon-${runId}-${item.targetId}-a${attempt}-c${i}${suffix}`,
          title: `Timbre · ${item.label} (${i + 1}/3)`.slice(0, 96)
        }
        if (useHidden) opts.hidden = true
        if (perm) opts.permissionMode = perm
        return opts
      }
      let created
      try {
        created = await cindy.tasks.create(makeOpts(permissionMode, hidden))
      } catch (err) {
        if (!permissionMode || !isPermissionModeRejected(err)) throw err
        permissionMode = undefined
        created = await cindy.tasks.create(makeOpts(undefined, hidden, '-fb'))
      }
      if (created?.resolvedConfig && !sameRouteConfig(created.resolvedConfig, route)) {
        await cleanupChildren(tasks.map(t => t.taskId).concat(created.taskId), sentRuns, hidden)
        return await makeFailure('route_or_turn_changed')
      }
      tasks.push(created)
    }

    for (let i = 0; i < 3; i++) {
      if (isCancelled()) {
        await cleanupChildren(tasks.map(t => t.taskId), sentRuns, hidden)
        return await makeFailure('sampling_failed', { error: 'cancelled' })
      }
      const sentAt = Date.now()
      const run = await cindy.tasks.send({
        taskId: tasks[i].taskId,
        expectedRevision: tasks[i].revision,
        requestKey: `timbre-mon-${runId}-${item.targetId}-a${attempt}-s${i}`,
        text: questions[i].prompt
      })
      if (!run?.runId) throw Error('DISPATCH_UNKNOWN')
      sentRuns.push({ index: i, taskId: tasks[i].taskId, runId: run.runId, sentAt })
    }

    const outputs = [null, null, null]
    const terminalRunIds = new Set()
    let expectedPinnedKey = null
    let rawProvider = rawProviderFallback
    let observedRoute = displayRoute

    while (outputs.some(o => o === null)) {
      if (isCancelled()) {
        const remaining = sentRuns.filter(r => !terminalRunIds.has(r.runId))
        await cleanupChildren(tasks.map(t => t.taskId), remaining, hidden)
        return await makeFailure('sampling_failed', { error: 'cancelled' })
      }
      if (Date.now() >= deadlineMs) {
        const remaining = sentRuns.filter(r => !terminalRunIds.has(r.runId))
        await cleanupChildren(tasks.map(t => t.taskId), remaining, hidden)
        return await makeFailure('target_timeout')
      }

      for (const r of sentRuns) {
        if (outputs[r.index] !== null) continue
        const info = await cindy.tasks.getRun({ runId: r.runId })
        const st = info?.status
        if (st === 'completed') {
          terminalRunIds.add(r.runId)
          let drift = false
          if (info.acceptedConfig && !sameRouteConfig(info.acceptedConfig, route)) drift = true
          if (!drift) {
            try {
              const rtRes = await cindy.host.call('cindy_helper', 'get_session_runtime', { session_id: r.taskId })
              if (rtRes?.isError) {
                drift = true
              } else {
                const childRt = payload(rtRes)
                if (!childRt?.ok || childRt.session_id !== r.taskId ||
                    !childRt.effective?.model || !childRt.effective?.provider_id ||
                    !childRt.route_source?.kind || childRt.last_route_change != null) {
                  drift = true
                } else {
                  const snap = snapshotRuntime(childRt)
                  const actual = {
                    agentKind: normKind(childRt.effective.harness),
                    model: childRt.effective.model,
                    providerId: childRt.effective.provider_id,
                    effort: childRt.effective.effort ?? '',
                    fastMode: Boolean(childRt.effective.fast),
                    ...(childRt.effective.provider_device_id && childRt.effective.provider_device_id !== 'local'
                      ? { agentDeviceId: childRt.effective.provider_device_id }
                      : {})
                  }
                  if (!sameRouteConfig(actual, route)) drift = true
                  if (expectedPinnedKey === null) {
                    expectedPinnedKey = snap.pinnedKey
                    rawProvider = snap.provider
                    observedRoute = { ...snap.route, group: item.groupName ?? snap.route.group }
                  } else if (snap.pinnedKey !== expectedPinnedKey) {
                    drift = true
                  }
                }
              }
            } catch {
              drift = true
            }
          }
          if (drift) {
            const remaining = sentRuns.filter(x => !terminalRunIds.has(x.runId))
            await cleanupChildren(tasks.map(t => t.taskId), remaining, hidden)
            return await makeFailure('route_or_turn_changed')
          }
          const text = await readRunOutput(r.taskId, info.outputMessageId)
          const elapsedMs = typeof info.completedAt === 'number' && typeof info.acceptedAt === 'number'
            ? Math.max(0, info.completedAt - info.acceptedAt)
            : Math.max(0, Date.now() - r.sentAt)
          outputs[r.index] = { text, expected_count: questions[r.index].expected_count, elapsed_ms: elapsedMs }
        } else if (st === 'failed' || st === 'cancelled' || st === 'interrupted') {
          terminalRunIds.add(r.runId)
          const remaining = sentRuns.filter(x => !terminalRunIds.has(x.runId))
          await cleanupChildren(tasks.map(t => t.taskId), remaining, hidden)
          return await makeFailure('sampling_failed', { run_status: st, failed_sample: r.index + 1 })
        }
      }

      if (outputs.some(o => o === null)) {
        const waitMs = Math.min(monitorPollDelay(), Math.max(0, deadlineMs - Date.now()))
        if (waitMs > 0) await sleep(waitMs)
      }
    }

    const scored = await nodeRequest('monitor_score', {
      route: observedRoute,
      outputs,
      started,
      rules,
      baseline
    })
    await cleanupChildren(tasks.map(t => t.taskId), [], hidden)
    return { result: scored.result, evaluation: scored.evaluation, rawProvider }
  } catch {
    await cleanupChildren(tasks.map(t => t.taskId), sentRuns, hidden)
    return await makeFailure('sampling_failed')
  }
}

async function probeMonitorTarget(item, runId, globalRules, prevState, targetTimeoutMs, roundDeadlineMs, isCancelled) {
  const rules = normalizeMonitorRules(item.rules, globalRules)
  const recentProbs = Array.isArray(prevState?.recentProbs) ? prevState.recentProbs : []
  const baseline = recentProbs.length > 0
    ? {
        count: recentProbs.length,
        meanProb: recentProbs.reduce((a, b) => a + b, 0) / recentProbs.length
      }
    : { count: 0, meanProb: null }

  const deadline1 = Math.min(Date.now() + targetTimeoutMs, roundDeadlineMs)
  const first = await runMonitorTargetBatch(item, runId, 1, rules, baseline, deadline1, isCancelled)
  let final = first
  let reprobed = false
  let initialVerdict = first.evaluation.verdict

  if (first.evaluation.verdict === 'grey_zone' && rules.reprobeOnGreyZone &&
      !isCancelled() && Date.now() + Math.min(targetTimeoutMs, 15000) < roundDeadlineMs) {
    reprobed = true
    const deadline2 = Math.min(Date.now() + targetTimeoutMs, roundDeadlineMs)
    const second = await runMonitorTargetBatch(item, runId, 2, rules, baseline, deadline2, isCancelled)
    final = second
    if (second.evaluation.verdict === 'ok') {
      final = {
        ...second,
        evaluation: { ...second.evaluation, reprobed: true, initial_verdict: initialVerdict, resolved_by_reprobe: true }
      }
    } else {
      final = {
        ...second,
        evaluation: { ...second.evaluation, reprobed: true, initial_verdict: initialVerdict }
      }
    }
  } else if (reprobed) {
    final.evaluation.reprobed = true
  }

  return { ...final, rules }
}

function summarizeMonitorEvaluation(targetItem, probeOut, providerAlias, alertMeta) {
  const { result, evaluation } = probeOut
  return {
    target_id: targetItem.targetId,
    parent_target_id: targetItem.parentTargetId,
    label: targetItem.label,
    model: targetItem.route.model,
    harness: targetItem.route.agentKind,
    provider_alias: providerAlias,
    status: result.status,
    verdict: evaluation.verdict,
    severity: evaluation.severity,
    reasons: evaluation.reasons,
    reprobed: Boolean(evaluation.reprobed),
    top1: result.candidates?.[0]?.id ?? null,
    top1_prob: result.candidates?.[0]?.probability ?? null,
    declared_bank_id: result.bank?.matched_model_id ?? null,
    declared_prob: result.declared_probability ?? null,
    elapsed_ms: result.elapsed_ms ?? 0,
    alerted: Boolean(alertMeta.alerted),
    recovered: Boolean(alertMeta.recovered),
    consecutive_failures: alertMeta.consecutiveFailures
  }
}

async function applyMonitorTargetOutcome(targetItem, probeOut, monitorConfig, runId) {
  const now = Date.now()
  const nowIso = new Date(now).toISOString()
  const { result, evaluation, rawProvider, rules } = probeOut
  let alertAction = null
  let providerAlias = null
  let alertMeta = { alerted: false, recovered: false, consecutiveFailures: 0 }

  await historyTransaction(async (state, save) => {
    const mon = ensureMonitor(state)
    providerAlias = await computeProviderAlias(state, rawProvider)

    if (result.samples) {
      const { source, group, model, harness, effort, fast } = result.route
      state.records.push({
        at: result.finished_at || nowIso,
        mode: 'monitor',
        provider: providerAlias,
        source, group, model, harness, effort, fast,
        bank: result.bank?.built_at ?? null,
        elapsed_ms: result.elapsed_ms ?? 0,
        sample_ms: result.samples.map(s => s.elapsed_ms),
        status: result.status,
        candidates: (result.candidates || []).map(c => c.id),
        probability: result.probability ?? null,
        match: result.matches_declared ?? null,
        alerts: evaluation.reasons
      })
      state.records = state.records.slice(-100)
    }

    const prev = mon.targetState[targetItem.targetId] || {}
    const recentProbs = Array.isArray(prev.recentProbs) ? prev.recentProbs.slice() : []
    const isAbnormal = evaluation.verdict === 'anomaly' || evaluation.verdict === 'grey_zone'
    const wasAlerted = Boolean(prev.activeAlert)
    const prevSeverity = prev.lastAlertSeverity || null

    if (evaluation.verdict === 'ok' && typeof result.declared_probability === 'number') {
      recentProbs.push(Number(result.declared_probability.toFixed(4)))
      while (recentProbs.length > rules.baselineWindow) recentProbs.shift()
    }

    const consecutiveFailures = isAbnormal ? (prev.consecutiveFailures || 0) + 1 : 0
    const cooldownMs = rules.cooldownMinutes * 60 * 1000
    const lastAlertMs = prev.lastAlertAt ? Date.parse(prev.lastAlertAt) : 0
    const inCooldown = lastAlertMs > 0 && (now - lastAlertMs) < cooldownMs
    const escalated = prevSeverity === 'warning' && evaluation.severity === 'critical'

    let alerted = false
    let recovered = false
    let activeAlert = wasAlerted
    let lastAlertAt = prev.lastAlertAt ?? null
    let lastAlertSeverity = prev.lastAlertSeverity ?? null
    let lastAlertReason = prev.lastAlertReason ?? null

    if (isAbnormal && consecutiveFailures >= rules.confirmRounds && (!inCooldown || escalated)) {
      alerted = true
      activeAlert = true
      lastAlertAt = nowIso
      lastAlertSeverity = evaluation.severity
      lastAlertReason = evaluation.reasons[0] || evaluation.verdict
      alertAction = {
        kind: 'anomaly',
        eventId: `timbre:anomaly:${runId}:${targetItem.targetId}`,
        verdict: evaluation.verdict,
        severity: evaluation.severity,
        reason: lastAlertReason,
        reasons: evaluation.reasons,
        consecutiveFailures,
        providerAlias
      }
    } else if (!isAbnormal && wasAlerted) {
      recovered = true
      activeAlert = false
      lastAlertSeverity = null
      alertAction = {
        kind: 'recovered',
        eventId: `timbre:recovered:${runId}:${targetItem.targetId}`,
        previousSeverity: prevSeverity || 'warning',
        providerAlias
      }
    }

    mon.targetState[targetItem.targetId] = {
      consecutiveFailures,
      lastVerdict: evaluation.verdict,
      lastSeverity: evaluation.severity,
      lastReasons: evaluation.reasons,
      lastTop1: result.candidates?.[0]?.id ?? null,
      lastDeclaredProb: typeof result.declared_probability === 'number' ? Number(result.declared_probability.toFixed(4)) : null,
      baselineProb: recentProbs.length > 0
        ? Number((recentProbs.reduce((a, b) => a + b, 0) / recentProbs.length).toFixed(4))
        : null,
      recentProbs,
      lastCompletedAt: nowIso,
      activeAlert,
      lastAlertAt,
      lastAlertSeverity,
      lastAlertReason
    }
    await save()
    alertMeta = { alerted, recovered, consecutiveFailures }
  })

  if (alertAction?.kind === 'anomaly') {
    const lang = await getLocale()
    const zh = lang === 'zh'
    const top1 = result.candidates?.[0]?.id || '—'
    const subject = zh
      ? `听弦巡检异常：${targetItem.label}（${alertAction.reason}）`
      : `Timbre monitor anomaly: ${targetItem.label} (${alertAction.reason})`
    if (monitorConfig.emitEvents) {
      await publishRoutineEvent(alertAction.eventId, 'timbre.anomaly', subject, {
        targetId: targetItem.targetId,
        targetLabel: targetItem.label,
        model: targetItem.route.model,
        declaredBankId: result.bank?.matched_model_id || '',
        topCandidateId: top1,
        verdict: alertAction.verdict,
        severity: alertAction.severity,
        reason: alertAction.reason,
        consecutiveFailures: alertAction.consecutiveFailures,
        providerAlias: alertAction.providerAlias || ''
      })
    }
    if (monitorConfig.notifyDesktop) {
      const msg = zh
        ? `听弦巡检异常：${targetItem.label} · ${alertAction.reason}（连续 ${alertAction.consecutiveFailures} 轮，首候选 ${top1}）。统计结果仅供参考。`
        : `Timbre monitor anomaly: ${targetItem.label} · ${alertAction.reason} (${alertAction.consecutiveFailures} consecutive, top1 ${top1}). Statistical signal only.`
      await sendDesktopNotify(msg, alertAction.severity === 'critical' ? 'warning' : 'info')
    }
  } else if (alertAction?.kind === 'recovered') {
    const lang = await getLocale()
    const zh = lang === 'zh'
    const top1 = result.candidates?.[0]?.id || '—'
    const subject = zh
      ? `听弦巡检恢复正常：${targetItem.label}`
      : `Timbre monitor recovered: ${targetItem.label}`
    if (monitorConfig.emitEvents) {
      await publishRoutineEvent(alertAction.eventId, 'timbre.recovered', subject, {
        targetId: targetItem.targetId,
        targetLabel: targetItem.label,
        model: targetItem.route.model,
        declaredBankId: result.bank?.matched_model_id || '',
        topCandidateId: top1,
        previousSeverity: alertAction.previousSeverity,
        providerAlias: alertAction.providerAlias || ''
      })
    }
  }

  return summarizeMonitorEvaluation(targetItem, probeOut, providerAlias, alertMeta)
}

async function startMonitorRound({ trigger = 'manual', targetIds = null } = {}) {
  if (activeMonitorRun) {
    return { status: 'already_running', run_id: activeMonitorRun.id }
  }

  let snapshot
  await historyTransaction(async state => {
    snapshot = JSON.parse(JSON.stringify(ensureMonitor(state)))
  })

  const expanded = await expandMonitorTargets(snapshot.targets, targetIds)
  if (expanded.items.length === 0) {
    return {
      status: 'no_targets',
      deduped_count: expanded.dedupedCount,
      warnings: expanded.warnings
    }
  }

  const runId = 'mon-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
  const startedAt = new Date().toISOString()
  const roundDeadlineMs = Date.now() + snapshot.roundTimeoutMs
  const runCtrl = {
    id: runId,
    trigger,
    startedAt,
    cancelled: false,
    totalTargets: expanded.items.length,
    completedTargets: 0,
    promise: null
  }
  activeMonitorRun = runCtrl

  await historyTransaction(async (state, save) => {
    const mon = ensureMonitor(state)
    mon.watchdog.status = 'running'
    mon.watchdog.lastRunStartedAt = startedAt
    mon.runs.push({
      id: runId,
      trigger,
      status: 'running',
      started_at: startedAt,
      finished_at: null,
      total_targets: expanded.items.length,
      deduped_count: expanded.dedupedCount,
      warnings: expanded.warnings,
      targets: []
    })
    mon.runs = mon.runs.slice(-MAX_MONITOR_RUNS)
    await save()
  })
  broadcastMonitor({ type: 'monitor-status-changed', runId, status: 'running' })

  runCtrl.promise = (async () => {
    const results = []
    let timedOut = false
    try {
      const concurrency = clampInt(snapshot.concurrency, 1, 2, 1)
      let cursor = 0
      const workerLoop = async () => {
        while (cursor < expanded.items.length) {
          if (runCtrl.cancelled) break
          if (Date.now() >= roundDeadlineMs) {
            timedOut = true
            break
          }
          const idx = cursor++
          const item = expanded.items[idx]
          let prevState = null
          await historyTransaction(async state => {
            prevState = ensureMonitor(state).targetState[item.targetId] || null
          })
          const out = await probeMonitorTarget(
            item, runId, snapshot.rules, prevState,
            snapshot.targetTimeoutMs, roundDeadlineMs, () => runCtrl.cancelled
          )
          if (out.result?.status === 'target_timeout' && Date.now() >= roundDeadlineMs) timedOut = true
          const summary = await applyMonitorTargetOutcome(item, out, snapshot, runId)
          results[idx] = summary
          runCtrl.completedTargets = results.filter(Boolean).length
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, expanded.items.length) }, () => workerLoop()))

      const compactResults = results.filter(Boolean)
      const anomalyCount = compactResults.filter(r => r.verdict === 'anomaly').length
      const warningCount = compactResults.filter(r => r.verdict === 'grey_zone').length
      const okCount = compactResults.filter(r => r.verdict === 'ok' || r.verdict === 'untracked').length
      const failedCount = compactResults.filter(r =>
        ['sampling_failed', 'target_timeout', 'route_or_turn_changed', 'duplicate_sample'].includes(r.status)
      ).length

      let finalStatus = 'succeeded'
      if (runCtrl.cancelled) finalStatus = 'cancelled'
      else if (timedOut) finalStatus = 'timeout'
      else if (compactResults.length === 0 || failedCount === compactResults.length) finalStatus = 'failed'
      else if (failedCount > 0 || expanded.warnings.length > 0) finalStatus = 'partial'

      const finishedAt = new Date().toISOString()
      await historyTransaction(async (state, save) => {
        const mon = ensureMonitor(state)
        const entry = mon.runs.find(r => r.id === runId)
        if (entry) {
          entry.status = finalStatus
          entry.finished_at = finishedAt
          entry.anomaly_count = anomalyCount
          entry.warning_count = warningCount
          entry.ok_count = okCount
          entry.failed_count = failedCount
          entry.targets = compactResults
        }
        mon.watchdog.status = 'idle'
        if (finalStatus === 'succeeded' || finalStatus === 'partial') {
          mon.watchdog.lastCompletedAt = finishedAt
        }
        await save()
      })

      if (snapshot.emitEvents) {
        const lang = await getLocale()
        const zh = lang === 'zh'
        const subject = zh
          ? `听弦巡检完成（${finalStatus}）：${okCount} 正常 / ${warningCount} 观察 / ${anomalyCount} 异常`
          : `Timbre monitor run ${finalStatus}: ${okCount} ok / ${warningCount} watch / ${anomalyCount} anomaly`
        await publishRoutineEvent(`timbre:run:${runId}`, 'timbre.run_completed', subject, {
          runId,
          status: finalStatus,
          totalTargets: expanded.items.length,
          anomalyCount,
          warningCount,
          okCount,
          failedCount
        })
        if (finalStatus === 'timeout') {
          const stallSubject = zh ? `听弦巡检超时中止：${runId}` : `Timbre monitor round timed out: ${runId}`
          await publishRoutineEvent(`timbre:stalled:${runId}`, 'timbre.stalled', stallSubject, {
            reason: 'round_timeout',
            lastCompletedAt: snapshot.watchdog.lastCompletedAt || '',
            staleMinutes: Math.round((Date.now() - Date.parse(startedAt)) / 60000),
            targetId: '',
            targetLabel: ''
          })
          if (snapshot.notifyDesktop) {
            await sendDesktopNotify(
              zh ? '听弦多目标巡检本轮超时，已自动清理未完成任务。' : 'Timbre monitor round timed out and cleaned up pending tasks.',
              'warning'
            )
          }
        }
      }
      broadcastMonitor({ type: 'monitor-status-changed', runId, status: finalStatus })
      return {
        run_id: runId,
        status: finalStatus,
        total_targets: expanded.items.length,
        deduped_count: expanded.dedupedCount,
        anomaly_count: anomalyCount,
        warning_count: warningCount,
        ok_count: okCount,
        failed_count: failedCount,
        warnings: expanded.warnings,
        targets: compactResults
      }
    } finally {
      if (activeMonitorRun === runCtrl) activeMonitorRun = null
    }
  })()

  return {
    status: 'started',
    run_id: runId,
    trigger,
    total_targets: expanded.items.length,
    deduped_count: expanded.dedupedCount,
    warnings: expanded.warnings
  }
}

async function checkWatchdog(now = Date.now()) {
  let stalledPayload = null
  let shouldNotify = false
  let shouldEmit = false

  await historyTransaction(async (state, save) => {
    const mon = ensureMonitor(state)
    if (!mon.enabled || mon.staleWindowMinutes <= 0) return
    if (!mon.targets.some(t => t.enabled)) return
    if (activeMonitorRun) return
    const refIso = mon.watchdog.lastCompletedAt || mon.enabledAt
    if (!refIso) return
    const refMs = Date.parse(refIso)
    if (!Number.isFinite(refMs)) return
    const staleMs = now - refMs
    const windowMs = mon.staleWindowMinutes * 60 * 1000
    if (staleMs < windowMs) {
      if (mon.watchdog.status === 'stalled') {
        mon.watchdog.status = 'idle'
        await save()
      }
      return
    }
    const lastAlertMs = mon.watchdog.lastStalledAlertAt ? Date.parse(mon.watchdog.lastStalledAlertAt) : 0
    if (lastAlertMs > 0 && (now - lastAlertMs) < windowMs) return
    const staleMinutes = Math.round(staleMs / 60000)
    mon.watchdog.status = 'stalled'
    mon.watchdog.lastStalledAlertAt = new Date(now).toISOString()
    shouldNotify = mon.notifyDesktop
    shouldEmit = mon.emitEvents
    stalledPayload = {
      eventId: `timbre:stalled:${Math.floor(now / windowMs)}`,
      reason: 'stale_window_exceeded',
      lastCompletedAt: mon.watchdog.lastCompletedAt || '',
      staleMinutes
    }
    await save()
  })

  if (!stalledPayload) return { stalled: false }
  const lang = await getLocale()
  const zh = lang === 'zh'
  const subject = zh
    ? `听弦巡检停更告警：已超过 ${stalledPayload.staleMinutes} 分钟无完成记录`
    : `Timbre monitor stalled: no completed run for ${stalledPayload.staleMinutes} minutes`
  if (shouldEmit) {
    await publishRoutineEvent(stalledPayload.eventId, 'timbre.stalled', subject, {
      reason: stalledPayload.reason,
      lastCompletedAt: stalledPayload.lastCompletedAt,
      staleMinutes: stalledPayload.staleMinutes,
      targetId: '',
      targetLabel: ''
    })
  }
  if (shouldNotify) {
    await sendDesktopNotify(subject, 'warning')
  }
  broadcastMonitor({ type: 'monitor-status-changed', status: 'stalled' })
  return { stalled: true, ...stalledPayload }
}

async function monitorTick(now = Date.now()) {
  let due = false
  await historyTransaction(async (state, save) => {
    const mon = ensureMonitor(state)
    if (!mon.enabled || activeMonitorRun) return
    if (!mon.targets.some(t => t.enabled)) return
    const parsed = parseCron(mon.cron)
    if (!parsed || !validateTimezone(mon.timezone)) return
    const parts = getZonedParts(new Date(now), mon.timezone)
    if (mon.watchdog.lastScheduledMinuteKey === parts.minuteKey) return
    if (cronMatches(parsed, parts)) {
      mon.watchdog.lastScheduledMinuteKey = parts.minuteKey
      due = true
      await save()
    }
  })
  if (due) {
    await startMonitorRound({ trigger: 'cron' })
    return { triggered: true }
  }
  const wd = await checkWatchdog(now)
  return { triggered: false, watchdog: wd }
}

async function reconcileMonitorScheduler() {
  let enabled = false
  try {
    await historyTransaction(async state => {
      enabled = ensureMonitor(state).enabled
    })
  } catch {
    return
  }
  if (enabled) {
    if (!monitorTimer && typeof setInterval === 'function') {
      monitorTimer = setInterval(() => { monitorTick().catch(() => {}) }, MONITOR_TICK_MS)
      if (typeof monitorTimer.unref === 'function') monitorTimer.unref()
    }
  } else if (monitorTimer && typeof clearInterval === 'function') {
    clearInterval(monitorTimer)
    monitorTimer = null
  }
}

async function bootMonitor() {
  try {
    await historyTransaction(async (state, save) => {
      const mon = ensureMonitor(state)
      let dirty = false
      for (const r of mon.runs) {
        if (r.status === 'running') {
          r.status = 'interrupted'
          r.finished_at = new Date().toISOString()
          dirty = true
        }
      }
      if (mon.watchdog.status === 'running') {
        mon.watchdog.status = 'idle'
        dirty = true
      }
      if (dirty) await save()
    })
    await reportRoutineStatus('listening')
    await reconcileMonitorScheduler()
    await checkWatchdog()
  } catch { /* Boot recovery must never break interactive tool calls. */ }
}

function renderMonitorStatusCard(statusObj, lang) {
  const zh = lang === 'zh'
  const enabled = Boolean(statusObj.enabled)
  const wdStatus = statusObj.watchdog?.status || 'idle'
  const badgeText = statusObj.active_run
    ? (zh ? '巡检运行中' : 'Running')
    : (wdStatus === 'stalled'
      ? (zh ? '停更告警' : 'Stalled')
      : (enabled ? (zh ? '已开启' : 'Enabled') : (zh ? '未开启' : 'Paused')))
  const badgeTone = statusObj.active_run ? 'info' : wdStatus === 'stalled' ? 'err' : enabled ? 'ok' : 'muted'

  const meta = [
    'cron ' + statusObj.cron,
    statusObj.timezone,
    (zh ? '停更阈值 ' : 'watchdog ') + (statusObj.stale_window_minutes > 0 ? statusObj.stale_window_minutes + 'm' : (zh ? '关闭' : 'off')),
    (zh ? '连续确认 ' : 'confirm ') + (statusObj.rules?.confirmRounds ?? 2) + (zh ? ' 轮' : 'x')
  ].join(' · ')

  const targets = Array.isArray(statusObj.targets) ? statusObj.targets : []
  const rows = targets.slice(0, 8).map(t => {
    const v = t.state?.last_verdict
    const tone = v === 'anomaly' ? 'err' : v === 'grey_zone' ? 'warn' : v === 'ok' ? 'ok' : 'muted'
    const vLabel = v === 'anomaly' ? (zh ? '异常' : 'Anomaly')
      : v === 'grey_zone' ? (zh ? '观察' : 'Watch')
      : v === 'ok' ? (zh ? '正常' : 'OK')
      : v === 'untracked' ? (zh ? '未入库' : 'Untracked')
      : (zh ? '待采样' : 'Pending')
    const probText = typeof t.state?.last_declared_prob === 'number'
      ? fmtPct(t.state.last_declared_prob) + (typeof t.state.baseline_prob === 'number' ? ' / ' + fmtPct(t.state.baseline_prob) : '')
      : '—'
    return '<tr>' +
      '<td style="padding:4px 6px 4px 0;font-size:12px;font-weight:500;">' + esc(t.label) +
        (!t.enabled ? ' <span style="font-size:10px;color:var(--text-secondary,#6b7280);">(' + (zh ? '暂停' : 'off') + ')</span>' : '') + '</td>' +
      '<td style="padding:4px 6px;font-size:11px;color:var(--text-secondary,#6b7280);white-space:nowrap;">' + esc(t.harness + ' · ' + t.model) + '</td>' +
      '<td style="padding:4px 6px;text-align:right;font-variant-numeric:tabular-nums;font-size:11.5px;white-space:nowrap;">' + esc(probText) + '</td>' +
      '<td style="padding:4px 0 4px 6px;text-align:right;white-space:nowrap;">' + badge(vLabel, tone) + '</td>' +
    '</tr>'
  }).join('')

  const body =
    '<header style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">' +
      '<strong style="font-size:13.5px;">' + (zh ? '听弦 Timbre · 多目标巡检' : 'Timbre · Multi-Target Monitor') + '</strong>' +
      badge(badgeText, badgeTone) +
    '</header>' +
    '<div style="font-size:11.5px;color:var(--text-secondary,#6b7280);margin-bottom:8px;">' + esc(meta) + '</div>' +
    (rows
      ? '<table style="width:100%;border-collapse:collapse;margin-bottom:6px;"><tbody>' + rows + '</tbody></table>'
      : '<div style="padding:6px 0;font-size:12px;color:var(--text-secondary,#6b7280);">' +
          (zh ? '尚未配置监测目标。可在插件设置页或通过 timbre_monitor 添加目标。' : 'No monitor targets configured yet. Add targets in plugin settings or via timbre_monitor.') +
        '</div>') +
    '<footer style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border-default,#e5e7eb);font-size:11px;color:var(--text-secondary,#6b7280);">' +
      (zh
        ? '只读观测，不修改路由配置 · 异常/停更事件可接入 Cindy 自动化。'
        : 'Read-only observation · Subscribe to Timbre plugin events in Cindy Automations.') +
    '</footer>'

  return { html: cardWrap(body), height: Math.min(540, 140 + Math.min(targets.length, 8) * 32) }
}

async function buildMonitorStatus(state, callId = null) {
  const mon = ensureMonitor(state)
  const sanitizedTargets = []
  for (const t of mon.targets) {
    const rawProv = t.kind === 'provider_group'
      ? JSON.stringify(['group', t.group.providerId, t.group.device ?? null])
      : JSON.stringify([t.route.providerId, t.route.agentDeviceId ?? null, t.route.agentDeviceId ?? null])
    let alias = null
    try { alias = await computeProviderAlias(state, rawProv, callId) } catch {}
    sanitizedTargets.push(sanitizeTargetForView(t, mon.targetState, alias))
  }
  return {
    status: 'monitor_status',
    enabled: mon.enabled,
    enabled_at: mon.enabledAt,
    cron: mon.cron,
    timezone: mon.timezone,
    concurrency: mon.concurrency,
    target_timeout_ms: mon.targetTimeoutMs,
    round_timeout_ms: mon.roundTimeoutMs,
    stale_window_minutes: mon.staleWindowMinutes,
    notify_desktop: mon.notifyDesktop,
    emit_events: mon.emitEvents,
    rules: mon.rules,
    targets: sanitizedTargets,
    active_run: activeMonitorRun
      ? {
          run_id: activeMonitorRun.id,
          trigger: activeMonitorRun.trigger,
          started_at: activeMonitorRun.startedAt,
          completed_targets: activeMonitorRun.completedTargets,
          total_targets: activeMonitorRun.totalTargets
        }
      : null,
    watchdog: {
      status: mon.watchdog.status,
      last_completed_at: mon.watchdog.lastCompletedAt,
      last_run_started_at: mon.watchdog.lastRunStartedAt,
      last_stalled_alert_at: mon.watchdog.lastStalledAlertAt
    },
    recent_runs: mon.runs.slice(-5).reverse()
  }
}

async function handleMonitorTool(args, session, callId) {
  const action = args?.action || 'status'
  if (action === 'status') {
    let out
    await historyTransaction(async (state, save) => {
      const saltBefore = state.salt
      out = await buildMonitorStatus(state, callId)
      if (state.salt !== saltBefore) await save()
    })
    const lang = await getLocale()
    const card = renderMonitorStatusCard(out, lang)
    await sendCard(callId, card.html, card.height)
    return out
  }

  if (action === 'configure') {
    if (args.cron !== undefined && !parseCron(args.cron)) throw Error('INVALID_REQUEST')
    if (args.timezone !== undefined && !validateTimezone(args.timezone)) throw Error('INVALID_REQUEST')
    let out
    await historyTransaction(async (state, save) => {
      const mon = ensureMonitor(state)
      if (typeof args.enabled === 'boolean') {
        if (args.enabled && !mon.enabled) mon.enabledAt = new Date().toISOString()
        if (!args.enabled) mon.watchdog.status = activeMonitorRun ? 'running' : 'idle'
        mon.enabled = args.enabled
      }
      if (typeof args.cron === 'string') mon.cron = args.cron.trim()
      if (typeof args.timezone === 'string') mon.timezone = args.timezone.trim()
      if (args.concurrency !== undefined) mon.concurrency = clampInt(args.concurrency, 1, 2, mon.concurrency)
      if (args.target_timeout_ms !== undefined) mon.targetTimeoutMs = clampInt(args.target_timeout_ms, 1000, 30 * 60 * 1000, mon.targetTimeoutMs)
      if (args.round_timeout_ms !== undefined) mon.roundTimeoutMs = clampInt(args.round_timeout_ms, 2000, 120 * 60 * 1000, mon.roundTimeoutMs)
      if (args.stale_window_minutes !== undefined) mon.staleWindowMinutes = clampInt(args.stale_window_minutes, 0, 1440, mon.staleWindowMinutes)
      if (typeof args.notify_desktop === 'boolean') mon.notifyDesktop = args.notify_desktop
      if (typeof args.emit_events === 'boolean') mon.emitEvents = args.emit_events
      if (args.rules && typeof args.rules === 'object') {
        mon.rules = normalizeMonitorRules(args.rules, mon.rules)
      }
      await save()
      out = await buildMonitorStatus(state, callId)
    })
    await reconcileMonitorScheduler()
    broadcastMonitor({ type: 'monitor-config-updated' })
    return out
  }

  if (action === 'upsert_target') {
    let rawTarget = args.target && typeof args.target === 'object' ? { ...args.target } : {}
    if (args.from_current_session === true) {
      const response = await cindy.host.call('cindy_helper', 'get_session_runtime', { session_id: session })
      if (response?.isError) throw Error('RUNTIME_ACCESS_FAILED')
      const runtime = payload(response)
      const p = runtime?.effective
      if (!runtime?.ok || runtime.session_id !== session || !runtime.active || !p?.model || !p.provider_id) {
        throw Error('NO_EFFECTIVE_ROUTE')
      }
      rawTarget = {
        ...rawTarget,
        kind: 'route',
        route: {
          agentKind: normKind(p.harness),
          providerId: p.provider_id,
          model: p.model,
          effort: p.effort ?? '',
          fastMode: Boolean(p.fast),
          ...(p.provider_device_id && p.provider_device_id !== 'local' ? { agentDeviceId: p.provider_device_id } : {})
        }
      }
    }
    const normalized = normalizeMonitorTarget(rawTarget)
    if (!normalized) throw Error('INVALID_REQUEST')
    let out
    await historyTransaction(async (state, save) => {
      const mon = ensureMonitor(state)
      const idx = mon.targets.findIndex(t => t.id === normalized.id)
      if (idx >= 0) mon.targets[idx] = normalized
      else {
        if (mon.targets.length >= MAX_MONITOR_TARGETS) throw Error('INVALID_REQUEST')
        mon.targets.push(normalized)
      }
      await save()
      out = await buildMonitorStatus(state, callId)
    })
    broadcastMonitor({ type: 'monitor-config-updated' })
    return { status: 'target_saved', target_id: normalized.id, monitor: out }
  }

  if (action === 'remove_target') {
    const id = String(args.target_id || '').trim()
    if (!id) throw Error('INVALID_REQUEST')
    let removed = false
    let out
    await historyTransaction(async (state, save) => {
      const mon = ensureMonitor(state)
      const before = mon.targets.length
      mon.targets = mon.targets.filter(t => t.id !== id)
      removed = mon.targets.length !== before
      delete mon.targetState[id]
      if (removed) await save()
      out = await buildMonitorStatus(state, callId)
    })
    broadcastMonitor({ type: 'monitor-config-updated' })
    return { status: removed ? 'target_removed' : 'not_found', target_id: id, monitor: out }
  }

  if (action === 'run_now') {
    const started = await startMonitorRound({
      trigger: 'manual',
      targetIds: Array.isArray(args.target_ids) ? args.target_ids : null
    })
    if (args.wait === true && started.status === 'started' && activeMonitorRun?.promise) {
      return await activeMonitorRun.promise
    }
    return started
  }

  if (action === 'cancel_run') {
    if (!activeMonitorRun) return { status: 'no_active_run' }
    activeMonitorRun.cancelled = true
    return { status: 'cancelling', run_id: activeMonitorRun.id }
  }

  if (action === 'history') {
    const limit = clampInt(args.limit, 1, MAX_MONITOR_RUNS, 10)
    let runs = []
    await historyTransaction(async state => {
      runs = ensureMonitor(state).runs.slice(-limit).reverse()
    })
    return { status: 'monitor_history', runs }
  }

  if (action === 'reset_watchdog') {
    await historyTransaction(async (state, save) => {
      const mon = ensureMonitor(state)
      mon.watchdog.status = activeMonitorRun ? 'running' : 'idle'
      mon.watchdog.lastStalledAlertAt = null
      if (args.target_id && mon.targetState[args.target_id]) {
        mon.targetState[args.target_id].consecutiveFailures = 0
        mon.targetState[args.target_id].activeAlert = false
      }
      await save()
    })
    broadcastMonitor({ type: 'monitor-status-changed', status: 'idle' })
    return { status: 'watchdog_reset' }
  }

  throw Error('INVALID_REQUEST')
}

if (typeof BroadcastChannel === 'function') {
  try {
    monitorChannel = new BroadcastChannel('timbre')
    monitorChannel.onmessage = async evt => {
      const msg = evt?.data
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'monitor-config-changed') {
        await reconcileMonitorScheduler()
        broadcastMonitor({ type: 'monitor-ack', running: Boolean(activeMonitorRun) })
      } else if (msg.type === 'monitor-run-now') {
        const res = await startMonitorRound({ trigger: 'manual' })
        broadcastMonitor({ type: 'monitor-run-reply', result: res })
      } else if (msg.type === 'monitor-cancel-run') {
        if (activeMonitorRun) activeMonitorRun.cancelled = true
        broadcastMonitor({ type: 'monitor-ack', running: Boolean(activeMonitorRun) })
      } else if (msg.type === 'monitor-get-status') {
        broadcastMonitor({
          type: 'monitor-live-state',
          running: Boolean(activeMonitorRun),
          activeRun: activeMonitorRun
            ? {
                runId: activeMonitorRun.id,
                completedTargets: activeMonitorRun.completedTargets,
                totalTargets: activeMonitorRun.totalTargets
              }
            : null
        })
      }
    }
  } catch { /* BroadcastChannel optional in minimal runtimes. */ }
}

if (typeof globalThis !== 'undefined' && globalThis.__TIMBRE_EXPORT_INTERNALS__ === true) {
  globalThis.__TIMBRE_INTERNALS__ = {
    parseCron, validateTimezone, getZonedParts, cronMatches,
    expandMonitorTargets, monitorTick, checkWatchdog, startMonitorRound,
    getActiveMonitorRun: () => activeMonitorRun
  }
}

// The caller cannot select a different session. Cindy injects session_context.
async function handle({ tool, args, callId }) {
  const started = Date.now()
  const session = args?.session_context?.session_id
  if (!session || typeof session !== 'string') throw Error('NO_SESSION_CONTEXT')
  if (tool === 'timbre_history') return history(args)
  if (tool === 'timbre_monitor') return handleMonitorTool(args, session, callId)
  const context = { session }
  const request = async (method, extra = {}) => {
    const reply = await cindy.node.request({
      method, callId, cancelWithCall: true, timeoutMs: 30000,
      params: { ...context, ...extra }
    })
    if (!reply?.ok) throw Error('SCORER_UNAVAILABLE')
    return reply.result
  }
  if (tool === 'timbre_tokenizer') return request(tool, { counts: args.counts })
  if (!['timbre_route', 'timbre_start', 'timbre_submit', 'timbre_batch', 'timbre_schedule'].includes(tool))
    throw Error('UNKNOWN_TOOL')
  const response = await cindy.host.call('cindy_helper', 'get_session_runtime', { session_id: session })
  if (response?.isError) throw Error('RUNTIME_ACCESS_FAILED')
  const runtime = payload(response)
  const profile = runtime?.effective
  const source = runtime?.route_source
  if (!runtime?.ok || runtime.session_id !== session || !runtime.active ||
      !profile?.model || !profile.provider_id || !source?.kind ||
      !Number.isInteger(runtime.turn_generation)) throw Error('NO_EFFECTIVE_ROUTE')
  const snap = snapshotRuntime(runtime)
  if (tool === 'timbre_route') {
    const lang = await getLocale()
    const card = renderRouteCard(snap.route, lang)
    await sendCard(callId, card.html, card.height)
    return { route: snap.route, evidence: 'Cindy runtime metadata only' }
  }
  if (tool === 'timbre_schedule') return schedule(args, session, profile.harness)
  Object.assign(context, { route: snap.route, sourceKey: snap.sourceKey, identity: snap.identity })
  if (tool === 'timbre_batch') return isolated(args.action, session, callId, request, runtime, snap)
  const result = await request(tool, { started, challenge_id: args.challenge_id, answer: args.answer })
  if (result.samples) {
    try { result.history = await record(result, request, snap.provider) }
    catch { result.history = { saved: false, reason: 'HISTORY_UNAVAILABLE' } }
  }
  await notify(result)
  if (result.samples || result.status === 'route_or_turn_changed' || result.status === 'duplicate_sample') {
    const lang = await getLocale()
    const card = renderResultCard(result, lang)
    await sendCard(callId, card.html, card.height)
  }
  return result
}

cindy.onHostMessage(async msg => {
  if (msg.type === 'host-context-changed') {
    broadcastMonitor({ type: 'locale-changed', context: msg.context })
    return
  }
  if (msg.type !== 'tool-call') return
  let response
  try {
    response = { ok: true, result: await handle(msg) }
  } catch (err) {
    const code = ['NO_SESSION_CONTEXT', 'NO_EFFECTIVE_ROUTE', 'UNKNOWN_TOOL', 'INVALID_REQUEST',
      'HISTORY_UNAVAILABLE', 'RUNTIME_ACCESS_FAILED', 'SCORER_UNAVAILABLE'].includes(err.message)
      ? err.message : 'HOST_CALL_FAILED'
    response = { ok: false, errorCode: code, message: code + ' — Check Cindy permissions and the active chat.' }
  }
  await cindy.send({ type: 'tool-result', callId: msg.callId, ...response })
})

if (typeof globalThis === 'undefined' || globalThis.__TIMBRE_SKIP_BOOT__ !== true) {
  bootMonitor()
}
