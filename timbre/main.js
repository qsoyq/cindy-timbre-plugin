// The caller cannot select a different session. Cindy injects session_context.
async function handle({ tool, args, callId }) {
  const session = args?.session_context?.session_id
  if (!session || typeof session !== 'string') throw Error('NO_SESSION_CONTEXT')
  if (!['timbre_route', 'timbre_start', 'timbre_submit'].includes(tool)) throw Error('UNKNOWN_TOOL')
  const response = await cindy.host.call('cindy_helper', 'get_session_runtime', {session_id: session})
  if (response?.isError) throw Error('RUNTIME_ACCESS_FAILED')
  const payload = response?.content?.find(item => item.type === 'text')?.text
  const runtime = JSON.parse(payload || 'null')
  const profile = runtime?.effective
  const source = runtime?.route_source
  if (!runtime?.ok || runtime.session_id !== session || !runtime.active ||
      !profile?.model || !profile.provider_id || !source?.kind ||
      !Number.isInteger(runtime.turn_generation)) throw Error('NO_EFFECTIVE_ROUTE')

  const route = {
    model: profile.model, harness: profile.harness, effort: profile.effort, fast: profile.fast,
    source: source.kind, group: source.model_group?.name ?? null,
    managed_by: source.managed_by ?? null, fallback_enabled: runtime.fallback_enabled,
    pending_change: !!runtime.pending
  }
  if (tool === 'timbre_route') return {route, evidence: 'Cindy runtime metadata only'}
  // Compare private identifiers in memory. Do not expose them in the result.
  const identity = JSON.stringify([
    runtime.turn_generation, runtime.generation, profile.harness, profile.model,
    profile.provider_id, profile.provider_device_id, profile.effort, profile.fast,
    source.kind, source.provider_device_id, source.account_id, source.managed_by,
    source.model_group?.id, runtime.last_route_change
  ])
  const reply = await cindy.node.request({
    method: tool, callId, cancelWithCall: true, timeoutMs: 30000,
    params: {session, route, identity, challenge_id: args.challenge_id, answer: args.answer}
  })
  if (!reply?.ok) throw Error('SCORER_UNAVAILABLE')
  return reply.result
}

cindy.onHostMessage(async msg => {
  if (msg.type !== 'tool-call') return
  let response
  try {
    response = {ok: true, result: await handle(msg)}
  } catch (err) {
    const code = ['NO_SESSION_CONTEXT', 'NO_EFFECTIVE_ROUTE', 'UNKNOWN_TOOL',
      'RUNTIME_ACCESS_FAILED', 'SCORER_UNAVAILABLE'].includes(err.message) ? err.message : 'HOST_CALL_FAILED'
    response = {ok: false, errorCode: code, message: code + ' — No fingerprint inferred. Check Cindy permissions and the active chat.'}
  }
  await cindy.send({type: 'tool-result', callId: msg.callId, ...response})
})
