// /kv is a single 64 KiB object shared by the plugin. Serialize read-modify-write.
let writes = Promise.resolve()
function historyTransaction(action) {
  const next = writes.then(async () => {
    const response = await fetch('/kv')
    if (!response.ok) throw Error('HISTORY_UNAVAILABLE')
    const state = await response.json()
    state.records ??= []
    const save = async () => {
      while (new TextEncoder().encode(JSON.stringify(state)).length > 63000 && state.records.length)
        state.records.shift()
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

// The caller cannot select a different session. Cindy injects session_context.
async function handle({ tool, args, callId }) {
  const started = Date.now()
  const session = args?.session_context?.session_id
  if (!session || typeof session !== 'string') throw Error('NO_SESSION_CONTEXT')
  if (tool === 'timbre_history') return history(args)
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
