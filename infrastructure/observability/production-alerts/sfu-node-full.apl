['${LOG_DATASET}']
| where ['service.name'] == 'chalk-sfu' and ['attributes.event'] == 'sfu.admission.refused' and _time > ago(2m)
| extend participant=tostring(column_ifexists('attributes.participant_id', ''))
| where tostring(column_ifexists('attributes.reason', '')) in ('node_full', 'sessions') and isnotempty(participant) and not(participant startswith 'capture:')
| summarize value=count()
| where value > 0
| extend alert_message=strcat('\n\nsfu-node-full\nA Chalk SFU node turned people away from a running class\nA node had no packet budget or no session left for a Participant joining a class already placed on it, so that person could not join. A running class cannot move to another node.\nAn engineer must check the node load and the window controller now.\nFor engineers: sfu-node-full; search the API log dataset for sfu.admission.refused with reason node_full or sessions, then follow the Node full steps in the Chalk SFU runbook.\n')
| project alert_message, value
