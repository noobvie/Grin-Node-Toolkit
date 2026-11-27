"""gstats: the store and helpers behind the Global Grin Health pages (Script 06).

Stdlib only. Everything mutable (listing overrides, local entries, community nodes,
check results, audit) lives in stats.db; the shipped JSON sidecars stay the
read-only upstream default.

The entry points in the package root (public_server, admin_server, cli,
deploy_tools) put their own directory on sys.path, so they run under
`python3 -I`. The cron
checker lives outside the package (/usr/local/bin/grin-ecosystem-checker, beside
the shipped sidecars) and puts the package root on sys.path before importing it:
$GRIN_STATS_LIB if set, else the `06_stats_app` folder beside it (repo
checkout), else /usr/local/lib/grin-stats (deployed).
"""
