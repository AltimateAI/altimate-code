#!/usr/bin/env bash
# TEMPORARY (debug PR, do not merge): runs `bun test "$@"` and, whenever its output
# stops for 45s, prints what the test process is doing.
set -u
OUT=/tmp/debug-test.txt
echo "== host: $(nproc) cpus"; free -m | head -2; uptime
echo "== /etc/hosts"; cat /etc/hosts
echo "== localhost resolves to"; getent ahosts localhost | head -4
echo "== proxy env"; env | grep -i -E '^(https?|no|all)_proxy=' || echo "(none)"
echo "== date"; date -u; echo "TZ=${TZ:-unset}"

npm_cache_report() {
  echo "-- npm cache: $(du -sh ~/.npm/_cacache 2>/dev/null | cut -f1), $(find ~/.npm/_cacache/index-v5 -type f 2>/dev/null | wc -l) index files"
  echo "-- node_modules dirs under /tmp: $(find /tmp -maxdepth 5 -name node_modules -type d 2>/dev/null | wc -l)"
  echo "-- registry requests by package (count):"
  grep -rhoa '"key":"[^"]*"' ~/.npm/_cacache/index-v5 2>/dev/null | sed -E 's#"key":"make-fetch-happen:request-cache:##; s#"$##; s#https://registry.npmjs.org/##; s#/-/.*-([0-9][^/]*)\.tgz#  TARBALL \1#' | sort | uniq -c | sort -rn | head -n "${1:-40}"
}

OPENCODE_SKIP_SUBPROCESS=1 bun test --timeout 90000 "$@" > "$OUT" 2>&1 &
PID=$!
dumps=0
while kill -0 "$PID" 2>/dev/null; do
  sleep 15
  kill -0 "$PID" 2>/dev/null || break
  idle=$(( $(date +%s) - $(stat -c %Y "$OUT") ))
  [ "$idle" -lt 45 ] && continue
  dumps=$((dumps + 1))
  echo "::group::STALL dump $dumps: no test output for ${idle}s at $(date -u +%T)"
  echo "-- last test output"; tail -n 12 "$OUT"
  echo "-- load / memory"; uptime; free -m | head -2
  echo "-- process tree"; ps -eo pid,ppid,stat,etime,pcpu,pmem,args --forest | grep -v -E 'ps -eo|kworker|\[' | tail -n 40
  npm_cache_report 25
  echo "-- bun process"; grep -E 'State|Threads|VmRSS|voluntary' "/proc/$PID/status"
  echo "-- sockets"; sudo ss -tunap 2>/dev/null | grep -v -E 'systemd|chronyd|sshd' | head -n 40
  echo "-- open files (non-regular)"; sudo ls -l "/proc/$PID/fd" 2>/dev/null | grep -E 'socket|pipe|anon_inode|/tmp|\.db|\.lock' | tail -n 40
  echo "-- syscalls for 8s"; sudo timeout 8 strace -f -p "$PID" -s 100 -e trace=network,openat,flock,fcntl,poll,epoll_wait,futex,wait4,nanosleep,clock_nanosleep 2>&1 | grep -v -E 'EAGAIN|resumed' | tail -n 60
  echo "-- syscall summary for 5s"; sudo timeout 5 strace -f -c -p "$PID" 2>&1 | tail -n 25
  echo "::endgroup::"
  if [ "$dumps" -ge 4 ]; then echo "== stopping the run after 4 stall dumps"; kill "$PID"; sleep 3; kill -9 "$PID" 2>/dev/null; break; fi
  sleep 30
done
wait "$PID"; code=$?
echo "== bun exit code $code"
echo "== tests over 10s, failures, summary"
grep -E '^\(fail\)|\[[0-9]{5,}\.[0-9]+ms\]|^ *[0-9]+ (pass|fail)$|^Ran ' "$OUT" | tail -n 40
echo "== npm cache at the end"; npm_cache_report 120
echo "== total distinct packages requested: $(grep -rhoa '"key":"[^"]*"' ~/.npm/_cacache/index-v5 2>/dev/null | sort -u | wc -l)"
echo "== kernel log tail"; sudo dmesg 2>/dev/null | tail -n 25
exit 0
