['${LOG_DATASET}']
| where ['service.name'] == 'chalk-sfu' and ['attributes.event'] == 'sfu.admission.refused' and _time > ago(2m)
| extend participant=tostring(column_ifexists('attributes.participant_id', ''))
| where tostring(column_ifexists('attributes.reason', '')) == 'node_full' and isnotempty(participant) and not(participant startswith 'capture:')
| summarize value=count()
| where value > 0
| extend alert_message=strcat('\n\nsfu-node-full\nA Chalk SFU node turned people away from a running class\nA node had no packet budget left for a Participant joining a class already placed on it, so that person could not join. Placement sizes each class by its booking and holds that size on the node, so this means a class outgrew its booking or a node took more than the plan gave it.\nAn engineer must check the node packet budget and the window controller now.\nFor engineers: sfu-node-full; search the API log dataset for sfu.admission.refused with reason node_full, then follow the Node full steps in the Chalk SFU runbook.\n')
| project alert_message, value
