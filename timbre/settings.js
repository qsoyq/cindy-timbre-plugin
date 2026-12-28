(function () {
  const $ = id => document.getElementById(id)
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('timbre') : null

  const STRINGS = {
    zh: {
      monitorTitle: '多目标路由巡检',
      enableMonitor: '开启内置后台定时巡检',
      notifyDesktop: '异常时桌面提醒',
      emitEvents: '发布插件事件（供自动化订阅）',
      cronLabel: 'Cron（5 段）',
      tzLabel: '时区（IANA）',
      staleLabel: '停更自检窗口（分钟，0 关闭）',
      concurrencyLabel: '目标并发数（1–2）',
      save: '保存配置',
      runNow: '立即巡检一次',
      cancelRun: '中止当前巡检',
      targetsTitle: '监测目标清单',
      addRoute: '选择模型路由',
      addGroupSummary: '添加供应组展开目标（高级）',
      groupLabel: '显示名称',
      groupProvider: '供应组 providerId',
      groupEngine: '引擎',
      groupModel: '模型 ID',
      groupEffort: '推理强度（可选）',
      groupDevice: '设备 ID（可选）',
      addGroupBtn: '添加供应组目标',
      rulesTitle: '两段式异常判定规则',
      minProb: '声明模型概率下限（0–1）',
      baselineDrop: '基线跌幅阈值（0.05–1）',
      foreignSurge: '异系次选抬头阈值（0.05–1）',
      confirmRounds: '连续确认轮次（1–5）',
      cooldownMin: '告警冷却（分钟）',
      baselineWindow: '基线窗口（轮次）',
      reprobeGrey: '命中灰区时自动追加一次独立复采确认',
      siblingGroupsLabel: '同系近亲容忍组（每行一组，逗号分隔模型 ID）',
      runsTitle: '最近巡检记录',
      noTargets: '暂无监测目标。点击“选择模型路由”添加，或在对话中用 $timbre 将当前会话路由加入巡检。',
      noRuns: '尚无巡检记录。',
      saved: '已保存配置。',
      runStarted: '已触发后台巡检。',
      runBusy: '当前已有巡检在运行中。',
      noEnabledTargets: '请先添加至少一个启用的监测目标。',
      invalidCron: 'Cron 必须为合法的 5 段表达式（例如 0 * * * *）。',
      invalidTz: '请输入合法的 IANA 时区（例如 Asia/Shanghai 或 UTC）。',
      pickerUnavailable: '当前客户端版本暂不支持模型选择器，可在对话中使用 timbre_monitor 添加目标。',
      running: '运行中',
      stalled: '停更告警',
      enabled: '已开启',
      paused: '未开启',
      remove: '移除',
      disable: '暂停',
      enable: '启用',
      lastCompleted: '上次完成：'
    },
    en: {
      monitorTitle: 'Multi-Target Route Monitor',
      enableMonitor: 'Enable built-in scheduled monitoring',
      notifyDesktop: 'Desktop alert on anomaly',
      emitEvents: 'Emit plugin events (for Automations)',
      cronLabel: 'Cron (5 fields)',
      tzLabel: 'Timezone (IANA)',
      staleLabel: 'Watchdog stale window (min, 0=off)',
      concurrencyLabel: 'Concurrency (1–2)',
      save: 'Save settings',
      runNow: 'Run monitor now',
      cancelRun: 'Cancel run',
      targetsTitle: 'Monitored Targets',
      addRoute: 'Pick model route',
      addGroupSummary: 'Add provider-group target (advanced)',
      groupLabel: 'Display label',
      groupProvider: 'Provider group ID',
      groupEngine: 'Engine',
      groupModel: 'Model ID',
      groupEffort: 'Effort (optional)',
      groupDevice: 'Device ID (optional)',
      addGroupBtn: 'Add group target',
      rulesTitle: 'Two-Stage Anomaly Rules',
      minProb: 'Min declared probability (0–1)',
      baselineDrop: 'Baseline drop threshold (0.05–1)',
      foreignSurge: 'Foreign runner-up threshold (0.05–1)',
      confirmRounds: 'Consecutive confirm rounds (1–5)',
      cooldownMin: 'Alert cooldown (minutes)',
      baselineWindow: 'Baseline window (runs)',
      reprobeGrey: 'Run one confirmation re-probe on grey-zone verdict',
      siblingGroupsLabel: 'Sibling tolerance groups (one group per line, comma-separated model IDs)',
      runsTitle: 'Recent Monitor Runs',
      noTargets: 'No targets configured. Click "Pick model route" or add the active chat route via $timbre.',
      noRuns: 'No monitor runs yet.',
      saved: 'Settings saved.',
      runStarted: 'Background monitor run started.',
      runBusy: 'A monitor run is already in progress.',
      noEnabledTargets: 'Add at least one enabled target first.',
      invalidCron: 'Cron must be a valid 5-field expression (e.g. 0 * * * *).',
      invalidTz: 'Enter a valid IANA timezone (e.g. Asia/Shanghai or UTC).',
      pickerUnavailable: 'Model picker is unavailable on this host. Add targets via timbre_monitor in chat.',
      running: 'Running',
      stalled: 'Stalled',
      enabled: 'Enabled',
      paused: 'Paused',
      remove: 'Remove',
      disable: 'Pause',
      enable: 'Enable',
      lastCompleted: 'Last completed: '
    }
  }

  let lang = 'zh'
  let fullState = {}
  let liveRunning = false

  function t(key) {
    return (STRINGS[lang] || STRINGS.en)[key] || key
  }

  function applyI18n() {
    document.querySelectorAll('[data-i18n]').forEach(el => {
      el.textContent = t(el.getAttribute('data-i18n'))
    })
  }

  async function loadLocale() {
    try {
      const r = await (await fetch('/app-context')).json()
      const loc = r?.context?.uiLocale ?? r?.context?.locale ?? ''
      lang = String(loc).startsWith('zh') ? 'zh' : 'en'
    } catch {
      lang = 'en'
    }
    applyI18n()
  }

  function defaultMonitor() {
    return {
      enabled: false,
      enabledAt: null,
      cron: '0 * * * *',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      concurrency: 1,
      targetTimeoutMs: 600000,
      roundTimeoutMs: 1800000,
      staleWindowMinutes: 90,
      notifyDesktop: true,
      emitEvents: true,
      rules: {
        minDeclaredProbability: 0.5,
        baselineWindow: 7,
        baselineDropThreshold: 0.25,
        foreignRunnerUpThreshold: 0.2,
        confirmRounds: 2,
        cooldownMinutes: 120,
        reprobeOnGreyZone: false,
        siblingGroups: []
      },
      targets: [],
      targetState: {},
      runs: [],
      watchdog: { status: 'idle', lastCompletedAt: null }
    }
  }

  function getMonitor() {
    const def = defaultMonitor()
    const m = fullState.monitor && typeof fullState.monitor === 'object' ? fullState.monitor : {}
    return {
      ...def,
      ...m,
      rules: { ...def.rules, ...(m.rules || {}) },
      targets: Array.isArray(m.targets) ? m.targets : [],
      targetState: m.targetState && typeof m.targetState === 'object' ? m.targetState : {},
      runs: Array.isArray(m.runs) ? m.runs : [],
      watchdog: { ...def.watchdog, ...(m.watchdog || {}) }
    }
  }

  function setStatus(msg, tone = '') {
    const el = $('statusMsg')
    el.textContent = msg || ''
    el.className = 'status-msg ' + (tone || 'muted')
  }

  function validTz(tz) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true } catch { return false }
  }

  function render() {
    const mon = getMonitor()
    $('enabled').checked = Boolean(mon.enabled)
    $('notifyDesktop').checked = mon.notifyDesktop !== false
    $('emitEvents').checked = mon.emitEvents !== false
    $('cron').value = mon.cron || '0 * * * *'
    $('timezone').value = mon.timezone || 'UTC'
    $('staleWindow').value = String(mon.staleWindowMinutes ?? 90)
    $('concurrency').value = String(mon.concurrency === 2 ? 2 : 1)

    $('minDeclaredProb').value = String(mon.rules.minDeclaredProbability ?? 0.5)
    $('baselineDrop').value = String(mon.rules.baselineDropThreshold ?? 0.25)
    $('foreignSurge').value = String(mon.rules.foreignRunnerUpThreshold ?? 0.2)
    $('confirmRounds').value = String(mon.rules.confirmRounds ?? 2)
    $('cooldownMin').value = String(mon.rules.cooldownMinutes ?? 120)
    $('baselineWindow').value = String(mon.rules.baselineWindow ?? 7)
    $('reprobeGrey').checked = Boolean(mon.rules.reprobeOnGreyZone)
    $('siblingGroups').value = (mon.rules.siblingGroups || []).map(g => g.join(', ')).join('\n')

    const badge = $('statusBadge')
    const isRunning = liveRunning || mon.watchdog?.status === 'running'
    if (isRunning) { badge.textContent = t('running'); badge.className = 'badge info' }
    else if (mon.watchdog?.status === 'stalled') { badge.textContent = t('stalled'); badge.className = 'badge err' }
    else if (mon.enabled) { badge.textContent = t('enabled'); badge.className = 'badge ok' }
    else { badge.textContent = t('paused'); badge.className = 'badge' }

    $('cancelBtn').style.display = isRunning ? '' : 'none'
    $('runNowBtn').disabled = isRunning
    $('watchdogMeta').textContent = mon.watchdog?.lastCompletedAt
      ? t('lastCompleted') + new Date(mon.watchdog.lastCompletedAt).toLocaleString()
      : ''

    const list = $('targetsList')
    list.textContent = ''
    if (mon.targets.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = t('noTargets')
      list.appendChild(empty)
    } else {
      for (const target of mon.targets) {
        const row = document.createElement('div')
        row.className = 'target-item'

        const left = document.createElement('div')
        const title = document.createElement('div')
        title.style.fontWeight = '600'
        title.textContent = target.label || target.id
        const meta = document.createElement('div')
        meta.className = 'target-meta'
        const src = target.kind === 'provider_group' ? target.group : target.route
        const st = mon.targetState?.[target.id]
        const bits = [
          target.kind === 'provider_group' ? 'group' : 'route',
          src?.agentKind,
          src?.model,
          src?.effort ? 'effort ' + src.effort : null,
          src?.fastMode ? 'fast' : null,
          (src?.agentDeviceId || src?.device) ? 'remote' : 'local',
          st?.lastVerdict ? 'last: ' + st.lastVerdict : null
        ].filter(Boolean)
        meta.textContent = bits.join(' · ')
        left.appendChild(title)
        left.appendChild(meta)

        const actions = document.createElement('div')
        actions.className = 'row'
        const toggleBtn = document.createElement('button')
        toggleBtn.type = 'button'
        toggleBtn.textContent = target.enabled === false ? t('enable') : t('disable')
        toggleBtn.addEventListener('click', () => {
          target.enabled = target.enabled === false
          persistMonitor(mon)
        })
        const delBtn = document.createElement('button')
        delBtn.type = 'button'
        delBtn.className = 'danger'
        delBtn.textContent = t('remove')
        delBtn.addEventListener('click', () => {
          mon.targets = mon.targets.filter(x => x.id !== target.id)
          delete mon.targetState[target.id]
          persistMonitor(mon)
        })
        actions.appendChild(toggleBtn)
        actions.appendChild(delBtn)

        row.appendChild(left)
        row.appendChild(actions)
        list.appendChild(row)
      }
    }

    const runsEl = $('runsList')
    runsEl.textContent = ''
    const recent = (mon.runs || []).slice(-5).reverse()
    if (recent.length === 0) {
      runsEl.textContent = t('noRuns')
    } else {
      for (const r of recent) {
        const line = document.createElement('div')
        line.style.marginBottom = '4px'
        const when = r.started_at ? new Date(r.started_at).toLocaleString() : ''
        line.textContent = `${when} · ${r.status} · ok=${r.ok_count ?? 0} watch=${r.warning_count ?? 0} anomaly=${r.anomaly_count ?? 0}`
        runsEl.appendChild(line)
      }
    }
  }

  async function reloadKv() {
    try {
      const res = await fetch('/kv')
      if (res.ok) fullState = await res.json()
    } catch {}
    render()
  }

  async function wakeBrain() {
    try { await fetch('/wake', { method: 'POST' }) } catch {}
  }

  async function persistMonitor(mon) {
    try {
      const latest = await fetch('/kv')
      if (latest.ok) fullState = await latest.json()
    } catch {}
    fullState.monitor = mon
    const put = await fetch('/kv', { method: 'PUT', body: JSON.stringify(fullState) })
    if (!put.ok) {
      setStatus('KV save failed (' + put.status + ')', 'err')
      return false
    }
    await wakeBrain()
    channel?.postMessage({ type: 'monitor-config-changed' })
    setStatus(t('saved'), 'ok')
    render()
    return true
  }

  $('saveBtn').addEventListener('click', async () => {
    const cron = $('cron').value.trim()
    const timezone = $('timezone').value.trim()
    if (cron.split(/\s+/).length !== 5) { setStatus(t('invalidCron'), 'err'); return }
    if (!validTz(timezone)) { setStatus(t('invalidTz'), 'err'); return }
    const mon = getMonitor()
    const nextEnabled = $('enabled').checked
    if (nextEnabled && !mon.enabled) mon.enabledAt = new Date().toISOString()
    mon.enabled = nextEnabled
    mon.notifyDesktop = $('notifyDesktop').checked
    mon.emitEvents = $('emitEvents').checked
    mon.cron = cron
    mon.timezone = timezone
    mon.staleWindowMinutes = Math.max(0, Math.min(1440, parseInt($('staleWindow').value, 10) || 0))
    mon.concurrency = $('concurrency').value === '2' ? 2 : 1
    mon.rules = {
      minDeclaredProbability: Math.max(0, Math.min(1, parseFloat($('minDeclaredProb').value) || 0.5)),
      baselineDropThreshold: Math.max(0.05, Math.min(1, parseFloat($('baselineDrop').value) || 0.25)),
      foreignRunnerUpThreshold: Math.max(0.05, Math.min(1, parseFloat($('foreignSurge').value) || 0.2)),
      confirmRounds: Math.max(1, Math.min(5, parseInt($('confirmRounds').value, 10) || 2)),
      cooldownMinutes: Math.max(0, Math.min(1440, parseInt($('cooldownMin').value, 10) || 0)),
      baselineWindow: Math.max(3, Math.min(30, parseInt($('baselineWindow').value, 10) || 7)),
      reprobeOnGreyZone: $('reprobeGrey').checked,
      siblingGroups: $('siblingGroups').value
        .split(/\r?\n/)
        .map(line => line.split(',').map(s => s.trim()).filter(Boolean))
        .filter(g => g.length >= 2)
    }
    await persistMonitor(mon)
  })

  $('addRouteBtn').addEventListener('click', async () => {
    let selected = null
    try {
      if (typeof window.cindyUI?.pickModel === 'function') {
        const rect = $('addRouteBtn').getBoundingClientRect()
        selected = await window.cindyUI.pickModel({
          anchor: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          allowRemote: true
        })
      } else {
        const resp = await fetch('/model-picker', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ allowRemote: true })
        })
        if (resp.ok) selected = await resp.json()
      }
    } catch {}
    if (!selected) { setStatus(t('pickerUnavailable'), 'err'); return }
    if (!selected.ok || !selected.route) return
    const r = selected.route
    const mon = getMonitor()
    const id = String(r.model || 'route').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 32) +
      '-' + Math.random().toString(36).slice(2, 6)
    mon.targets.push({
      id,
      label: [r.model, r.effort || null, r.fastMode ? 'fast' : null, r.agentDeviceId ? 'remote' : null].filter(Boolean).join(' · ').slice(0, 80),
      enabled: true,
      kind: 'route',
      route: {
        agentKind: r.agentKind === 'claude-code' ? 'cc' : r.agentKind,
        providerId: r.providerId,
        model: r.model,
        effort: r.effort || '',
        fastMode: Boolean(r.fastMode),
        ...(r.agentDeviceId ? { agentDeviceId: r.agentDeviceId } : {})
      }
    })
    await persistMonitor(mon)
  })

  $('addGroupBtn').addEventListener('click', async () => {
    const providerId = $('gProvider').value.trim()
    const model = $('gModel').value.trim()
    if (!providerId || !model) return
    const mon = getMonitor()
    const id = 'group-' + model.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 24) + '-' + Math.random().toString(36).slice(2, 6)
    const dev = $('gDevice').value.trim()
    mon.targets.push({
      id,
      label: ($('gLabel').value.trim() || (model + ' · group')).slice(0, 80),
      enabled: true,
      kind: 'provider_group',
      group: {
        providerId,
        agentKind: $('gHarness').value,
        model,
        effort: $('gEffort').value.trim(),
        fastMode: $('gFast').checked,
        includePaused: false,
        ...(dev && dev !== 'local' ? { device: dev } : {})
      }
    })
    $('gLabel').value = ''
    $('gProvider').value = ''
    $('gModel').value = ''
    $('gEffort').value = ''
    $('gDevice').value = ''
    $('gFast').checked = false
    await persistMonitor(mon)
  })

  $('runNowBtn').addEventListener('click', async () => {
    const mon = getMonitor()
    if (!mon.targets.some(x => x.enabled !== false)) {
      setStatus(t('noEnabledTargets'), 'err')
      return
    }
    await wakeBrain()
    channel?.postMessage({ type: 'monitor-run-now' })
    setStatus(t('runStarted'), 'ok')
  })

  $('cancelBtn').addEventListener('click', async () => {
    await wakeBrain()
    channel?.postMessage({ type: 'monitor-cancel-run' })
  })

  if (channel) {
    channel.onmessage = evt => {
      const msg = evt?.data
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'locale-changed') {
        const loc = msg.context?.uiLocale ?? msg.context?.locale ?? ''
        lang = String(loc).startsWith('zh') ? 'zh' : 'en'
        applyI18n()
        render()
      } else if (msg.type === 'monitor-status-changed' || msg.type === 'monitor-config-updated') {
        liveRunning = msg.status === 'running'
        reloadKv()
      } else if (msg.type === 'monitor-live-state') {
        liveRunning = Boolean(msg.running)
        render()
      } else if (msg.type === 'monitor-run-reply') {
        if (msg.result?.status === 'already_running') setStatus(t('runBusy'), 'err')
        else if (msg.result?.status === 'no_targets') setStatus(t('noEnabledTargets'), 'err')
        reloadKv()
      }
    }
  }

  Promise.all([loadLocale(), reloadKv()]).then(() => {
    channel?.postMessage({ type: 'monitor-get-status' })
  })
})()
