['${LOG_DATASET}']
| where ['service.name'] == 'chalk-sfu' and _time > ago(10m)
| summarize builds=dcount(tostring(['service.version'])) by skew_minute=bin(_time, 1m)
| where builds > 1
| summarize value=count()
| where value >= ${SFU_REVISION_SKEW_MINUTES_IN_10M}
| extend alert_message=strcat('\n\nsfu-window-revision\nChalk SFU nodes run different builds\nIn most minutes of the last ten, the Chalk SFU nodes writing logs reported more than one build. A window node boots from a snapshot built at one commit, so when the standing fleet moves to a new release the window nodes keep the old build, and calls placed on them miss every media fix since.\nAn engineer must rebuild the window snapshot at the release commit and update the controller settings.\nFor engineers: sfu-window-revision; group chalk-sfu rows by service.version and service.instance.id, then follow the Window build skew steps in the Chalk SFU runbook.\n')
| project alert_message, value
