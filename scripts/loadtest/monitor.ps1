<#
  Monitor resource per service Thermis selama load test (Windows PowerShell 5.1+).
  Mencatat setiap -Interval detik: CPU% (dari total semua core), RAM, thread per service,
  CPU total sistem, dan jumlah koneksi TCP (ESTABLISHED / TIME_WAIT) ke port Thermis.

  Service dikenali dari port yang di-listen (node gateway/auth/api/portal, hydra.exe),
  Postgres dan k6 dari nama proses. Hasil ke CSV untuk dibandingkan dengan step k6.

  Pakai:  powershell -ExecutionPolicy Bypass -File scripts\loadtest\monitor.ps1
          (Ctrl+C untuk berhenti)

  Script ini dirancang tetap hidup saat CPU 100%:
  - Error di satu sampel hanya dicatat sebagai peringatan, lalu sampel berikutnya tetap diambil.
  - Sampel mahal dihindari: CPU sistem dibaca dari PerformanceCounter, koneksi TCP lewat .NET,
    dan PID per port lewat GetExtendedTcpTable (bukan Get-NetTCPConnection/CIM yang butuh
    detik-an dan bisa tertahan puluhan detik saat ribuan koneksi dan CPU 100%).
  - Proses milik akun lain (Postgres sebagai Windows service) tidak bisa dibaca CPU-nya lewat
    Get-Process tanpa admin; untuk proses itu CPU/RAM dibaca lewat CIM Win32_Process.
#>
param(
  [int]$Interval = 2,
  [string]$OutFile = ""
)

# Jangan "Stop": satu error sementara saat sistem jenuh dulu menghentikan seluruh monitor.
$ErrorActionPreference = "Continue"
# Locale Indonesia menulis desimal dengan koma (1,5) dan merusak kolom CSV: paksa format invariant.
[Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::InvariantCulture
if (-not $OutFile) {
  $dir = Join-Path $PSScriptRoot "results"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $OutFile = Join-Path $dir ("monitor-{0}.csv" -f (Get-Date -Format "yyyyMMdd-HHmmss"))
}

$ports = [ordered]@{ gateway = 4444; auth = 3001; api = 4000; portal = 3000; hydra = 4445 }
$names = @("gateway", "auth", "api", "portal", "hydra", "postgres", "k6")
$portSet = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($p in $ports.Values) { [void]$portSet.Add($p) }
[void]$portSet.Add(5432)
$cores = [Environment]::ProcessorCount
$remapEvery = [TimeSpan]::FromSeconds(30)

# PID pemilik port yang di-listen, langsung dari tabel TCP Windows (GetExtendedTcpTable, hanya
# listener). Get-NetTCPConnection lewat CIM bisa tertahan puluhan detik saat CPU 100%.
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class ThermisTcp {
  [DllImport("iphlpapi.dll")]
  static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int af, int tableClass, uint reserved);
  // IPv4 (2) dan IPv6 (23), TCP_TABLE_OWNER_PID_LISTENER = 3.
  public static Dictionary<int, int> ListenerPids() {
    var result = new Dictionary<int, int>();
    foreach (int af in new[] { 2, 23 }) {
      int size = 0;
      GetExtendedTcpTable(IntPtr.Zero, ref size, false, af, 3, 0);
      IntPtr buf = Marshal.AllocHGlobal(size);
      try {
        if (GetExtendedTcpTable(buf, ref size, false, af, 3, 0) != 0) continue;
        int rows = Marshal.ReadInt32(buf);
        int rowSize = af == 2 ? 24 : 56;          // MIB_TCPROW_OWNER_PID / MIB_TCP6ROW_OWNER_PID
        int portOffset = af == 2 ? 8 : 20;        // dwLocalPort
        int pidOffset = af == 2 ? 20 : 52;        // dwOwningPid
        for (int i = 0; i < rows; i++) {
          IntPtr row = IntPtr.Add(buf, 4 + i * rowSize);
          int raw = Marshal.ReadInt32(row, portOffset);
          int port = ((raw & 0xFF) << 8) | ((raw >> 8) & 0xFF);  // network byte order
          if (!result.ContainsKey(port)) result[port] = Marshal.ReadInt32(row, pidOffset);
        }
      } finally { Marshal.FreeHGlobal(buf); }
    }
    return result;
  }
}
"@

function Resolve-Services {
  $map = [ordered]@{}
  $listen = [ThermisTcp]::ListenerPids()
  # Worker processes (e.g. the gateway with GATEWAY_WORKERS > 1) are children of the process that
  # owns the port; their CPU belongs to the same service.
  $children = @{}
  foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -Property ProcessId, ParentProcessId -OperationTimeoutSec 3 -ErrorAction SilentlyContinue)) {
    $key = [int]$p.ParentProcessId
    if (-not $children.ContainsKey($key)) { $children[$key] = @() }
    $children[$key] += [int]$p.ProcessId
  }
  foreach ($name in $ports.Keys) {
    if ($listen.ContainsKey($ports[$name])) {
      $owner = [int]$listen[$ports[$name]]
      $map[$name] = @($owner) + @($children[$owner] | Where-Object { $_ })
    }
  }
  $pg = @(Get-Process postgres -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  if ($pg.Count) { $map["postgres"] = $pg }
  $k6 = @(Get-Process k6 -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  if ($k6.Count) { $map["k6"] = $k6 }
  return $map
}

# CPU (ms), RAM (byte) dan thread untuk sekumpulan PID. Get-Process cepat tetapi TotalProcessorTime
# kosong untuk proses akun lain; untuk itu pakai CIM (lebih lambat, jadi hanya bila perlu).
function Get-Usage($ids) {
  $cpu = 0.0; $ram = 0; $thr = 0; $denied = @()
  foreach ($p in @(Get-Process -Id $ids -ErrorAction SilentlyContinue)) {
    $ram += $p.WorkingSet64; $thr += $p.Threads.Count
    $t = $p.TotalProcessorTime
    if ($null -eq $t) { $denied += $p.Id } else { $cpu += $t.TotalMilliseconds }
  }
  if ($denied.Count) {
    $filter = ($denied | ForEach-Object { "ProcessId=$_" }) -join " OR "
    foreach ($w in @(Get-CimInstance Win32_Process -Filter $filter -Property ProcessId, KernelModeTime, UserModeTime -OperationTimeoutSec 3 -ErrorAction SilentlyContinue)) {
      $cpu += ([double]$w.KernelModeTime + [double]$w.UserModeTime) / 10000  # satuan 100 ns -> ms
    }
  }
  return @{ cpu = $cpu; ram = $ram; threads = $thr }
}

$sysCounter = New-Object Diagnostics.PerformanceCounter("Processor", "% Processor Time", "_Total")
[void]$sysCounter.NextValue()  # nilai pertama selalu 0

$services = Resolve-Services
$lastRemap = Get-Date
if ($services.Count -eq 0) { Write-Warning "Tidak ada service Thermis yang terdeteksi." }
Write-Host ("Memantau: {0}  ->  {1}" -f (($services.Keys) -join ", "), $OutFile)

$header = @("time", "sys_cpu_pct")
foreach ($n in $names) { $header += "${n}_cpu_pct", "${n}_ram_mb", "${n}_threads" }
$header += "tcp_established", "tcp_time_wait"
($header -join ",") | Out-File -FilePath $OutFile -Encoding utf8

$prevCpu = @{}; foreach ($n in $services.Keys) { $prevCpu[$n] = (Get-Usage $services[$n]).cpu }
$prevTime = Get-Date
$errors = 0

while ($true) {
  # Jaga irama: tidur hanya sisa interval setelah waktu kerja sampel sebelumnya.
  $wait = $Interval * 1000 - ((Get-Date) - $prevTime).TotalMilliseconds
  if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]$wait) }
  try {
    if (((Get-Date) - $lastRemap) -ge $remapEvery) {
      # Proses bisa restart (tsx watch, k6 baru mulai): perbarui pemetaan secara berkala.
      $services = Resolve-Services
      $lastRemap = Get-Date
      foreach ($n in @($prevCpu.Keys)) { if (-not $services.Contains($n)) { $prevCpu.Remove($n) } }
    }
    $now = Get-Date
    $elapsedMs = ($now - $prevTime).TotalMilliseconds
    $prevTime = $now

    $sys = [math]::Round($sysCounter.NextValue(), 0)
    $row = [ordered]@{ time = $now.ToString("HH:mm:ss"); sys_cpu_pct = $sys }
    $line = @("{0} sys {1,3}%" -f $row.time, $sys)

    foreach ($n in $names) {
      $row["${n}_cpu_pct"] = ""; $row["${n}_ram_mb"] = ""; $row["${n}_threads"] = ""
      if (-not $services.Contains($n)) { continue }
      $u = Get-Usage $services[$n]
      if ($prevCpu.ContainsKey($n)) {
        $pct = [math]::Round((($u.cpu - $prevCpu[$n]) / ($elapsedMs * $cores)) * 100, 1)
        if ($pct -lt 0) { $pct = 0 }  # PID berganti (restart): selisih negatif
        $row["${n}_cpu_pct"] = $pct
      }
      $prevCpu[$n] = $u.cpu
      $row["${n}_ram_mb"] = [math]::Round($u.ram / 1MB, 0); $row["${n}_threads"] = $u.threads
      $line += ("{0} {1,5}% {2,5}MB" -f $n, $row["${n}_cpu_pct"], $row["${n}_ram_mb"])
    }

    $est = 0; $tw = 0
    foreach ($c in [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpConnections()) {
      if (-not ($portSet.Contains($c.LocalEndPoint.Port) -or $portSet.Contains($c.RemoteEndPoint.Port))) { continue }
      if ($c.State -eq "Established") { $est++ } elseif ($c.State -eq "TimeWait") { $tw++ }
    }
    $row["tcp_established"] = $est; $row["tcp_time_wait"] = $tw
    $line += ("tcp est {0} tw {1}" -f $est, $tw)

    ($row.Values -join ",") | Out-File -FilePath $OutFile -Append -Encoding utf8
    Write-Host ($line -join " | ")
  } catch {
    $errors++
    Write-Warning ("{0} sampel dilewati ({1}x): {2}" -f (Get-Date -Format "HH:mm:ss"), $errors, $_.Exception.Message)
    $prevTime = Get-Date
  }
}
