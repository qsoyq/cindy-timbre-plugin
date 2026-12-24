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
      const saved = await fetch('/kv', {method:'PUT', body:JSON.stringify(state)})
      if (!saved.ok) throw Error('HISTORY_UNAVAILABLE')
    }
    return action(state,save)
  })
  writes = next.catch(() => {})
  return next
}

function summarize(records) {
  const groups = new Map()
  for (const row of records) {
    const {provider, source, group, model, mode, effort, fast, harness, bank} = row
    const key = JSON.stringify([provider, source, group, model, mode, effort, fast, harness, bank])
    if (!groups.has(key)) groups.set(key, {provider, source, group, model, mode, effort, fast,
      harness, bank, runs:0, comparable:0, matches:0, calibrated:0, top1:{}, top5:{}, sum:0, ms:0})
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
      row.candidates.forEach((id,i) => {
        if (!i) g.top1[id] = (g.top1[id] || 0) + 1
        g.top5[id] = (g.top5[id] || 0) + 1
      })
    }
  }
  return [...groups.values()].map(({sum, ms, ...g}) => ({...g,
    mean_elapsed_ms: Math.round(ms/g.runs),
    mean_probability: g.calibrated ? sum/g.calibrated : null,
    match_rate: g.comparable ? g.matches/g.comparable : null}))
}

function history(args) {
  return historyTransaction(async (state,save) => {
    if (args.action === 'clear') {
      state.records = []
      delete state.salt
      await save()
      return {status:'cleared'}
    }
    const records = state.records.slice(-Math.max(1,Math.min(100,args.limit ?? 20)))
    return {status:'history', retained:state.records.length, trend:records, groups:summarize(records),
      guidance:'Oldest first. Only calibrated runs contribute candidate counts. Match rate excludes unknown IDs and incomplete samples. Compare equal settings and bank versions. Provider aliases are local.'}
  })
}

async function record(result, request, provider) {
  return historyTransaction(async (state,save) => {
    const {salt,alias} = await request('provider',{salt:state.salt,provider})
    state.salt = salt
    const {source,group,model,harness,effort,fast} = result.route
    const row = {at:result.finished_at, mode:result.mode, provider:alias, source, group, model,
      harness, effort, fast, bank:result.bank.built_at, elapsed_ms:result.elapsed_ms,
      sample_ms:result.samples.map(s => s.elapsed_ms), status:result.status,
      candidates:result.candidates.map(c => c.id), probability:result.probability,
      match:result.matches_declared, alerts:result.alerts}
    state.records.push(row)
    state.records = state.records.slice(-100)
    await save()
    return {saved:state.records.includes(row),provider:alias}
  })
}

const starting = new Set()
async function isolated(action, session, callId, request, runtime) {
  if (action === 'status') return request('batch_status')
  if (action !== 'start') throw Error('INVALID_REQUEST')
  if (starting.has(session)) return {status:'already_running'}
  starting.add(session)
  const tasks = []
  let batch
  try {
    const previous = await request('batch_status')
    if (previous.status === 'running') return previous
    const caps = await cindy.tasks?.capabilities()
    if (!caps?.sourceCallContext) return {status:'isolated_unsupported'}
    const p = runtime.effective
    const route = {agentKind:p.harness === 'claude-code' ? 'cc' : p.harness,
      model:p.model, providerId:p.provider_id, effort:p.effort ?? '', fastMode:p.fast ?? false}
    if (p.provider_device_id && p.provider_device_id !== 'local') {
      if (!caps.remoteRoutes) return {status:'remote_route_unsupported'}
      route.agentDeviceId = p.provider_device_id
    }
    if (runtime.route_source.model_group?.id) route.modelGroup = runtime.route_source.model_group.id
    for (let i=1; i<=3; i++) {
      tasks.push(await cindy.tasks.create({route, callId, requestKey:'timbre-'+callId+'-create-'+i,
        title:'Timbre · '+i+'/3'}))
    }
    batch = await request('batch_begin',{children:tasks.map(t => t.taskId)})
    if (batch.status !== 'ready') return batch
    for (const [i,task] of tasks.entries()) {
      const run = await cindy.tasks.send({taskId:task.taskId, expectedRevision:task.revision,
        requestKey:'timbre-'+callId+'-send-'+i,
        text:'$timbre Use timbre_sample once for this independent sample. Answer the challenge directly yourself via timbre_submit. No code, random sources or delegation. If there is no challenge, stop. Never start a round or show the numbers.'})
      if (!run?.runId) throw Error('DISPATCH_UNKNOWN')
    }
    return {status:'started', total:3,
      next:'Check timbre_batch with action=status in this parent chat for the combined result. Do not start again. Expires in 15 minutes.'}
  } catch {
    if (batch?.id) await request('batch_abort',{id:batch.id})
    return {status:'dispatch_failed', created:tasks.length,
      guidance:'Check the visible tasks. A task may already be running. No automatic retry.'}
  } finally {
    starting.delete(session)
  }
}

function payload(response) {
  return JSON.parse(response?.content?.find(item => item.type === 'text')?.text || 'null')
}

async function schedule(args, session, harness) {
  if (typeof args.cron !== 'string' || args.cron.trim().split(/\s+/).length !== 5 ||
      typeof args.timezone !== 'string' || !args.timezone) throw Error('INVALID_REQUEST')
  const agentKind = harness === 'cc' ? 'claude-code' : harness
  if (!['claude-code','codex','pi','acp'].includes(agentKind)) return {status:'unsupported_harness'}
  try {
    const response = await cindy.host.call('cindy_scheduler','schedule_create',{
      name:'Timbre', cronExpr:args.cron, timezone:args.timezone, recurring:true,
      agentKind, targetSessionId:session, silentWhenIdle:true,
      prompt:'$timbre Run one current-chat fingerprint check with timbre_start and timbre_submit. Never create schedules. If alerts are nonempty, the route changes or sampling fails, report the anomaly and limitations via schedule_notify_current_run. Otherwise remain quiet. Never include raw answers.'})
    if (response?.isError) return {status:'schedule_rejected'}
    const data = payload(response)
    const id = data?.data?.id
    if (data?.ok && id && data.data.targetSessionId === session && data.data.recurring === true) return {status:'scheduled', schedule_id:id, cron:args.cron, timezone:args.timezone}
  } catch { /* A lost acknowledgement is not permission to create again. */ }
  return {status:'schedule_unconfirmed', guidance:'Inspect Cindy Automations before retrying.'}
}

async function notify(result) {
  const key = result.alerts?.[0] || result.status
  const messages = {
    route_or_turn_changed:'采样期间路由或配置发生变化，本轮已丢弃。',
    duplicate_sample:'检测到重复回答，本轮已丢弃。',
    top_candidate_differs:'第一候选与声明模型不同，请结合历史复核。统计结果无法证明模型被替换。',
    insufficient_evidence:'本次检测没有得到可校准的结果，请检查样本。'
  }
  if (!messages[key]) return
  const english = {
    route_or_turn_changed:'The route or settings changed. Samples discarded.',
    duplicate_sample:'Duplicate answer. Samples discarded.',
    top_candidate_differs:'Top match differs from the declared model. Review history. This is not proof of substitution.',
    insufficient_evidence:'No calibrated result. Check sample quality.'
  }
  let message = english[key]
  try {
    const {context} = await cindy.request({kind:'app-context'})
    if ((context.uiLocale ?? context.locale).startsWith('zh')) message = messages[key]
  } catch { /* English fallback */ }
  try {
    result.notified = !!(await cindy.send({type:'notify',tone:'warning',text:message}))?.ok
  } catch { result.notified = false }
}

// The caller cannot select a different session. Cindy injects session_context.
async function handle({ tool, args, callId }) {
  const started = Date.now()
  const session = args?.session_context?.session_id
  if (!session || typeof session !== 'string') throw Error('NO_SESSION_CONTEXT')
  if (tool === 'timbre_history') return history(args)
  const context = {session}
  const request = async (method,extra={}) => {
    const reply = await cindy.node.request({method,callId,cancelWithCall:true,timeoutMs:30000,
      params:{...context,...extra}})
    if (!reply?.ok) throw Error('SCORER_UNAVAILABLE')
    return reply.result
  }
  if (tool === 'timbre_tokenizer') return request(tool,{counts:args.counts})
  if (!['timbre_route','timbre_start','timbre_submit','timbre_batch','timbre_sample','timbre_schedule'].includes(tool))
    throw Error('UNKNOWN_TOOL')
  const response = await cindy.host.call('cindy_helper','get_session_runtime',{session_id:session})
  if (response?.isError) throw Error('RUNTIME_ACCESS_FAILED')
  const runtime = payload(response)
  const profile = runtime?.effective
  const source = runtime?.route_source
  if (!runtime?.ok || runtime.session_id !== session || !runtime.active ||
      !profile?.model || !profile.provider_id || !source?.kind ||
      !Number.isInteger(runtime.turn_generation)) throw Error('NO_EFFECTIVE_ROUTE')
  const route = {
    model:profile.model, harness:profile.harness, effort:profile.effort, fast:profile.fast,
    source:source.kind, group:source.model_group?.name ?? null,
    managed_by:source.managed_by ?? null, fallback_enabled:runtime.fallback_enabled,
    pending_change:!!runtime.pending
  }
  if (tool === 'timbre_route') return {route,evidence:'Cindy runtime metadata only'}
  if (tool === 'timbre_schedule') return schedule(args,session,profile.harness)
  const provider = JSON.stringify([profile.provider_id,profile.provider_device_id,source.provider_device_id])
  const sourceKey = JSON.stringify([provider,profile.harness,profile.model,profile.effort,profile.fast,
    source.kind,source.account_id,source.managed_by,source.model_group?.id])
  const identity = JSON.stringify([sourceKey,runtime.turn_generation,runtime.generation,runtime.last_route_change])
  Object.assign(context,{route,sourceKey,identity})
  if (tool === 'timbre_batch') return isolated(args.action,session,callId,request,runtime)
  const result = await request(tool,{started,challenge_id:args.challenge_id,answer:args.answer})
  if (result.samples) {
    try { result.history = await record(result,request,provider) }
    catch { result.history = {saved:false,reason:'HISTORY_UNAVAILABLE'} }
  }
  await notify(result)
  return result
}

cindy.onHostMessage(async msg => {
  if (msg.type !== 'tool-call') return
  let response
  try {
    response = {ok:true,result:await handle(msg)}
  } catch (err) {
    const code = ['NO_SESSION_CONTEXT','NO_EFFECTIVE_ROUTE','UNKNOWN_TOOL','INVALID_REQUEST',
      'HISTORY_UNAVAILABLE','RUNTIME_ACCESS_FAILED','SCORER_UNAVAILABLE'].includes(err.message) ? err.message : 'HOST_CALL_FAILED'
    response = {ok:false,errorCode:code,message:code+' — Check Cindy permissions and the active chat.'}
  }
  await cindy.send({type:'tool-result',callId:msg.callId,...response})
})
