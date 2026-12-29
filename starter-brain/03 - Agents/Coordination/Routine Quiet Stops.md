# Routine Quiet Stops

A routine that skips its heartbeat when nothing changed may declare a longer, finite silence bound (1 hour to 14 days). Past that bound it still flags. A malformed bound is ignored.

| Agent | Job | Silence bound | Reason |
| --- | --- | --- | --- |
