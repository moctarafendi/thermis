<#
  Monitor resource per service Thermis selama load test (Windows PowerShell 5.1+).
  Mencatat setiap -Interval detik: CPU% (dari total semua core), RAM, thread per service,
  CPU total sistem, dan jumlah koneksi TCP (ESTABLISHED / TIME_WAIT) ke port Thermis.

  Service dikenali dari port yang di-listen (node gateway/auth/api/portal, hydra.exe),
  Postgres dan k6 dari nama proses. Hasil ke CSV untuk dibandingkan dengan step k6.

  Pakai:  powershell -ExecutionPolicy Bypass -File scripts\loadtest\monitor.ps1
          (Ctrl+C untuk berhenti)
#>
param(
  [int]$Interval = 2,
  [string]$OutFile = ""
)

$ErrorActionPreference = "Stop"
# Locale Indonesia menulis desimal dengan koma (1,5) dan merusak kolom CSV: paksa format invariant.
[Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::InvariantCulture
if (-not $OutFile) {
  $dir = Join-Path $PSScriptRoot "results"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $OutFile = Join-Path $dir ("monitor-{0}.csv" -f (Get-Date -Format "yyyyMMdd-HHmmss"))
}

$ports = [ordered]@{ gateway = 4444; auth = 3001; api = 4000; portal = 3000; hydra = 4445 }
$cores = [Environment]::ProcessorCount

function Resolve-Services {
  $map = [ordered]@{}
  foreach ($name in $ports.Keys) {
    $c = Get-NetTCPConnection -LocalPort $ports[$name] -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { $map[$name] = @([int]$c.OwningProcess) }
  }
  $pg = @(Get-Process postgres -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  if ($pg.Count) { $map["postgres"] = $pg }
  $k6 = @(Get-Process k6 -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  if ($k6.Count) { $map["k6"] = $k6 }
  return $map
}

# TotalProcessorTime adalah TimeSpan; Measure-Object tidak bisa menjumlahkannya, jadi hitung manual.
function Get-CpuTime($ids) {
  $t = 0.0
  foreach ($p in @(Get-Process -Id $ids -ErrorAction SilentlyContinue)) { try { $t += $p.TotalProcessorTime.TotalMilliseconds } catch {} }
  return $t
}

$services = Resolve-Services
if ($services.Count -eq 0) { Write-Warning "Tidak ada service Thermis yang terdeteksi."; }
Write-Host ("Memantau: {0}  ->  {1}" -f (($services.Keys) -join ", "), $OutFile)

$header = @("time", "sys_cpu_pct")
foreach ($n in @("gateway", "auth", "api", "portal", "hydra", "postgres", "k6")) { $header += "${n}_cpu_pct", "${n}_ram_mb", "${n}_threads" }
$header += "tcp_established", "tcp_time_wait"
($header -join ",") | Out-File -FilePath $OutFile -Encoding utf8

$prevCpu = @{}; foreach ($n in $services.Keys) { $prevCpu[$n] = Get-CpuTime $services[$n] }
$prevTime = Get-Date
$tick = 0

while ($true) {
  Start-Sleep -Seconds $Interval
  $tick++
  if ($tick % 15 -eq 0) {
    # Proses bisa restart (tsx watch, k6 baru mulai): perbarui pemetaan secara berkala.
    $services = Resolve-Services
    foreach ($n in $services.Keys) { if (-not $prevCpu.ContainsKey($n)) { $prevCpu[$n] = Get-CpuTime $services[$n] } }
  }
  $now = Get-Date
  $elapsedMs = ($now - $prevTime).TotalMilliseconds
  $prevTime = $now

  $sys = [math]::Round((Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average, 0)
  $row = [ordered]@{ time = $now.ToString("HH:mm:ss"); sys_cpu_pct = $sys }
  $line = @("{0} sys {1,3}%" -f $row.time, $sys)

  foreach ($n in @("gateway", "auth", "api", "portal", "hydra", "postgres", "k6")) {
    if (-not $services.Contains($n)) { $row["${n}_cpu_pct"] = ""; $row["${n}_ram_mb"] = ""; $row["${n}_threads"] = ""; continue }
    $procs = @(Get-Process -Id $services[$n] -ErrorAction SilentlyContinue)
    $cpuNow = Get-CpuTime $services[$n]
    $pct = [math]::Round((($cpuNow - $prevCpu[$n]) / ($elapsedMs * $cores)) * 100, 1)
    if ($pct -lt 0) { $pct = 0 }
    $prevCpu[$n] = $cpuNow
    $ram = [math]::Round((($procs | Measure-Object -Property WorkingSet64 -Sum).Sum) / 1MB, 0)
    $thr = ($procs | ForEach-Object { $_.Threads.Count } | Measure-Object -Sum).Sum
    $row["${n}_cpu_pct"] = $pct; $row["${n}_ram_mb"] = $ram; $row["${n}_threads"] = $thr
    $line += ("{0} {1,5}% {2,5}MB" -f $n, $pct, $ram)
  }

  $tcp = @(Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $ports.Values -contains $_.LocalPort -or $ports.Values -contains $_.RemotePort -or $_.LocalPort -eq 5432 })
  $est = @($tcp | Where-Object State -eq "Established").Count
  $tw = @($tcp | Where-Object State -eq "TimeWait").Count
  $row["tcp_established"] = $est; $row["tcp_time_wait"] = $tw
  $line += ("tcp est {0} tw {1}" -f $est, $tw)

  ($row.Values -join ",") | Out-File -FilePath $OutFile -Append -Encoding utf8
  Write-Host ($line -join " | ")
}
