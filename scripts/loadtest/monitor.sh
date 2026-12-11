#!/usr/bin/env bash
# Monitor resource Thermis di server Linux (Docker Compose + Nginx) selama load test.
# Padanan monitor.ps1 untuk staging. Jalankan DI SERVER Thermis (bukan di mesin k6):
#
#   bash scripts/loadtest/monitor.sh                     # tiap ±5 detik, CSV ke results/
#   INTERVAL=2 OUT=/tmp/mon.csv bash scripts/loadtest/monitor.sh
#   PROJECT=thermis                                      # nama project compose (default: thermis)
#
# Ctrl+C untuk berhenti. Butuh akses Docker (user di grup docker, atau sudo), ss (iproute2), awk.
#
# Kolom CSV:
#   sys_cpu_pct              CPU seluruh server, 0-100 (semua core)
#   <service>_cpu_pct        CPU container seperti `docker stats`: 100 = 1 core penuh, bisa > 100.
#                            Replika (api-1, api-2, ...) dijumlahkan. Node.js (gateway/api/auth/portal)
#                            per proses mentok di ±100; Hydra bisa memakai banyak core.
#   <service>_mem_mb         RAM container (MB)
#   nginx_cpu_pct            CPU semua proses nginx di host, 100 = 1 core
#   tcp_estab / tcp_timewait Koneksi TCP di server (semua port)
#   nginx_client_estab       Koneksi ESTABLISHED dari client ke nginx (:80/:443)
#
# Postgres tidak ikut dipantau bila berjalan di server lain (POSTGRES_HOST): lihat metrik servernya.
set -u

PROJECT="${PROJECT:-thermis}"
INTERVAL="${INTERVAL:-5}"
SERVICES=(gateway hydra api auth portal saml-bridge valkey postgres)
dir="$(cd "$(dirname "$0")" && pwd)/results"
mkdir -p "$dir"
OUT="${OUT:-$dir/monitor-linux-$(date +%Y%m%d-%H%M%S).csv}"
HZ=$(getconf CLK_TCK)

if ! docker info >/dev/null 2>&1; then
  echo "Tidak bisa mengakses Docker. Jalankan dengan sudo atau dari user di grup docker." >&2
  exit 1
fi

# Total dan idle jiffies seluruh CPU (user..steal; guest sudah termasuk di user).
read_sys() { awk '/^cpu /{ t=0; for (i=2; i<=9; i++) t+=$i; print t, $5+$6 }' /proc/stat; }

# utime+stime (jiffies) semua proses nginx. Field setelah "(comm) " dimulai dari field 3 (state),
# jadi utime (14) dan stime (15) ada di posisi 12 dan 13.
nginx_ticks() {
  local t=0 p f
  for p in $(pgrep -x nginx); do
    f=$(cat "/proc/$p/stat" 2>/dev/null) || continue
    # shellcheck disable=SC2086
    set -- ${f##*) }
    t=$((t + ${12} + ${13}))
  done
  echo "$t"
}

header="time,sys_cpu_pct"
for s in "${SERVICES[@]}"; do header+=",${s}_cpu_pct,${s}_mem_mb"; done
header+=",nginx_cpu_pct,tcp_estab,tcp_timewait,nginx_client_estab"
echo "$header" > "$OUT"
echo "Memantau project compose '$PROJECT' ($(nproc) core) -> $OUT  (Ctrl+C untuk berhenti)"

read -r prev_tot prev_idle < <(read_sys)
prev_ng=$(nginx_ticks)
prev_ns=$(date +%s%N)

while true; do
  sleep "$INTERVAL"

  unset cpu mem
  declare -A cpu=() mem=()
  ids=$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT")
  if [ -n "$ids" ]; then
    # Nama container compose: <project>-<service>-<nomor>. `docker stats --no-stream` mengukur ±2 detik.
    # shellcheck disable=SC2086
    while IFS=';' read -r name c m; do
      svc=${name#"$PROJECT"-}; svc=${svc%-[0-9]*}
      mb=$(awk -v v="${m%% *}" 'BEGIN {
        n = v + 0; u = v; sub(/^[0-9.]+/, "", u)
        f = (u == "GiB") ? 1024 : (u == "MiB") ? 1 : (u == "KiB") ? 1/1024 : (u == "B") ? 1/1048576 \
          : (u == "GB") ? 1000 : (u == "MB") ? 1 : (u == "kB") ? 0.001 : 1
        printf "%.0f", n * f }')
      cpu[$svc]=$(awk -v a="${cpu[$svc]:-0}" -v b="${c%\%}" 'BEGIN { printf "%.1f", a + b }')
      mem[$svc]=$(( ${mem[$svc]:-0} + mb ))
    done < <(docker stats --no-stream --format '{{.Name}};{{.CPUPerc}};{{.MemUsage}}' $ids 2>/dev/null)
  fi

  read -r tot idle < <(read_sys)
  # Parentheses required: in awk, `printf ..., t > 0 ? ...` is an output redirection to a file named "0".
  sys=$(awk -v t=$((tot - prev_tot)) -v i=$((idle - prev_idle)) 'BEGIN { printf "%.0f", (t > 0 ? (t - i) * 100 / t : 0) }')
  prev_tot=$tot; prev_idle=$idle

  now_ns=$(date +%s%N); ng=$(nginx_ticks)
  ngpct=$(awk -v d=$((ng - prev_ng)) -v ms=$(( (now_ns - prev_ns) / 1000000 )) -v hz="$HZ" \
    'BEGIN { v = ms > 0 ? d / hz * 100000 / ms : 0; if (v < 0) v = 0; printf "%.1f", v }')  # <0: nginx reload
  prev_ng=$ng; prev_ns=$now_ns

  est=$(ss -Htn state established | wc -l)
  tw=$(ss -Htn state time-wait | wc -l)
  ngest=$(ss -Htn state established '( sport = :443 or sport = :80 )' | wc -l)

  t=$(date +%H:%M:%S)
  row="$t,$sys"; line="$t sys ${sys}%"
  for s in "${SERVICES[@]}"; do
    row+=",${cpu[$s]:-},${mem[$s]:-}"
    [ -n "${cpu[$s]:-}" ] && line+=" | $s ${cpu[$s]}% ${mem[$s]}MB"
  done
  row+=",$ngpct,$est,$tw,$ngest"
  line+=" | nginx ${ngpct}% | tcp est $est tw $tw | client $ngest"

  echo "$row" >> "$OUT"
  echo "$line"
done
