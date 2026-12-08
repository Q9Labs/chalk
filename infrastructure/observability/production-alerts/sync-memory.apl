['${TRACE_DATASET}']
| where ['service.name'] == 'chalk-sync' and name == 'sync.runtime.health' and _time > ago(4m)
| extend memory_bytes=toreal(['attributes.custom']['memory_total_bytes']), instance=tostring(['service.instance.id']), probe_minute=bin(_time, 1m)
| summarize arg_max(_time, memory_bytes) by instance, probe_minute
| summarize high_minutes=countif(memory_bytes >= ${SYNC_MEMORY_WARN_BYTES}), arg_max(_time, memory_bytes) by instance
| where _time > ago(90s)
| extend critical=memory_bytes >= ${SYNC_MEMORY_CRITICAL_BYTES}
| where critical or (high_minutes >= 3 and memory_bytes >= ${SYNC_MEMORY_WARN_BYTES})
| extend headline=iff(critical, 'Sync is about to run out of memory', 'Sync memory is high'), summary=iff(critical, 'A Sync node is above 85% of its 2 GiB memory limit. When it reaches the limit the container is killed and every class on it reconnects at once.', 'A Sync node has stayed above 75% of its 2 GiB memory limit for three minutes. Classes are fine for now, but more joins or a runaway whiteboard can push it to the limit.')
| summarize value=count() by headline, summary
| extend alert_message=strcat('\n\nsync-memory\n', headline, '\n', summary, '\nAn engineer must check what is holding memory before the limit is reached; draining the node moves classes off it.\nFor engineers: sync-memory; read memory_total_bytes and process_count on sync.runtime.health spans in the trace dataset, and the node /metrics resources.\n')
| project alert_message, value
