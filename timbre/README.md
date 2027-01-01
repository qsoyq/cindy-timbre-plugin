Send **$timbre run an isolated check** (recommended, closest to Dubias) to launch three background tasks in isolated workspaces pinned to the current concrete route—without re-running model-group load balancing. Each task receives a clean plain-text challenge with no tool wrapper, and Timbre automatically collects answers, verifies routes, renders a chat card and archives the background tasks.

Send **$timbre show monitor status** or open plugin settings to configure **native multi-target background monitoring**:
- Maintain explicit concrete route targets (engine, provider, model, effort, fast mode, remote device) via Cindy's model picker or `timbre_monitor`, or expand active members of a provider group with concrete-route deduplication.
- Run scheduled multi-target checks in the plugin's built-in background cron state machine without tying runs to an ever-growing chat session.
- Apply two-stage configurable anomaly rules: deterministic thresholds, sibling tolerance groups, rolling baseline drift and foreign runner-up surge detection, optional grey-zone confirmation re-probe, consecutive-round confirmation and alert cooldowns.
- Receive alerts via desktop notifications and decoupled Cindy plugin events (`timbre.anomaly`, `timbre.recovered`, `timbre.stalled`, `timbre.run_completed`), plus built-in timeout cleanup and stale-window watchdog checks.

You can also run **$timbre check this model’s fingerprint** in the current chat, **$timbre show the route only**, **$timbre compare providers and routes over my last 20 checks**, or **$timbre check the tokenizer**.

Timbre is read-only and never modifies routes or account settings. Upgrading from versions earlier than 1.3.0 requests resident background execution (`launch: resident`), read-only provider-group inspection (`agent.hostTools: usage`) and plugin event publishing (`routineEvents`). Monitoring is disabled by default; installing starts no checks.
