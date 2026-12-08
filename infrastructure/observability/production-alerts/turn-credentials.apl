['${LOG_DATASET}']
| where ['service.name'] == 'chalk-api' and ['attributes.event'] == 'chalk_sfu.turn_credentials_failed' and _time > ago(5m)
| summarize value=count()
| where value >= ${TURN_MINT_FAILURES_IN_5M}
| extend alert_message=strcat('\n\nturn-credentials\nPeople on the strictest networks may not connect media\nThe API could not mint TURN credentials for several joins in five minutes, so those joins got STUN only. UDP-blocked clients still reach the Chalk SFU over ICE-TCP on 50000 and 443, but a client whose network allows neither has no relay to fall back on.\nAn engineer must check the TURN provider and the Chalk SFU relay now.\nFor engineers: search the API log dataset for chalk_sfu.turn_credentials_failed and read the error field.\n')
| project alert_message, value
