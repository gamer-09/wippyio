# capture-window.ps1
#
# Waits for a Windows process to open a main window, then saves the window's
# client area as a JPEG. Used by sync-projects.js for native Python GUI apps.
#
# Usage:
#   powershell -File scripts/capture-window.ps1 -ProcessId 1234 -Out shot.jpg

param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$TimeoutMs = 25000,
  [int]$SettleMs = 2000
)

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinCapture {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)]
  public struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);
  [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
}
"@

# Without this, GetClientRect returns logical pixels while CopyFromScreen uses
# physical pixels, and the capture is clipped on scaled displays.
[WinCapture]::SetProcessDPIAware() | Out-Null

$proc = Get-Process -Id $ProcessId -ErrorAction Stop
$deadline = (Get-Date).AddMilliseconds($TimeoutMs)
$h = [IntPtr]::Zero

while ((Get-Date) -lt $deadline) {
  if ($proc.HasExited) { Write-Error "Process exited before a window appeared"; exit 5 }
  $proc.Refresh()
  if ($proc.MainWindowHandle.ToInt64() -ne 0) { $h = $proc.MainWindowHandle; break }
  Start-Sleep -Milliseconds 400
}

if ($h -eq [IntPtr]::Zero) { Write-Error "Timed out waiting for a window"; exit 6 }

[WinCapture]::ShowWindow($h, 9) | Out-Null   # SW_RESTORE
[WinCapture]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds $SettleMs

$rect = New-Object WinCapture+RECT
if (-not [WinCapture]::GetClientRect($h, [ref]$rect)) { Write-Error "GetClientRect failed"; exit 3 }
$w = $rect.Right - $rect.Left
$hgt = $rect.Bottom - $rect.Top
if ($w -le 0 -or $hgt -le 0) { Write-Error "Bad window size"; exit 4 }

$origin = New-Object WinCapture+POINT
$origin.X = 0
$origin.Y = 0
[WinCapture]::ClientToScreen($h, [ref]$origin) | Out-Null

# If the window extends past the usable desktop (e.g. it is taller than the
# space above the taskbar), CopyFromScreen would capture the taskbar/other
# windows. Clamp the crop to the work area of the monitor holding the window.
$mi = New-Object WinCapture+MONITORINFO
$mi.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($mi)
$monitor = [WinCapture]::MonitorFromWindow($h, 2)   # MONITOR_DEFAULTTONEAREST
if ($monitor -ne [IntPtr]::Zero -and [WinCapture]::GetMonitorInfo($monitor, [ref]$mi)) {
  $x1 = [Math]::Max($origin.X, $mi.rcWork.Left)
  $y1 = [Math]::Max($origin.Y, $mi.rcWork.Top)
  $x2 = [Math]::Min($origin.X + $w, $mi.rcWork.Right)
  $y2 = [Math]::Min($origin.Y + $hgt, $mi.rcWork.Bottom)
  if ($x2 -le $x1 -or $y2 -le $y1) { Write-Error "Window is outside the usable desktop"; exit 7 }
  $w = $x2 - $x1
  $hgt = $y2 - $y1
  $origin.X = $x1
  $origin.Y = $y1
}

$bmp = New-Object System.Drawing.Bitmap -ArgumentList $w, $hgt
$g = [System.Drawing.Graphics]::FromImage($bmp)

# PrintWindow renders the window directly, so an occluded window is still
# captured correctly. Fall back to a screen grab if it fails or is blank.
$printed = $false
$hdc = $g.GetHdc()
try {
  $printed = [WinCapture]::PrintWindow($h, $hdc, 3)   # PW_CLIENTONLY | PW_RENDERFULLCONTENT
} catch {
  $printed = $false
} finally {
  $g.ReleaseHdc($hdc)
}

$usePrint = $false
if ($printed) {
  $samplePts = @(
    @(5, 5), @(($w - 6), 5), @(5, ($hgt - 6)), @(($w - 6), ($hgt - 6)),
    @([int]($w / 2), [int]($hgt / 2))
  )
  $first = $bmp.GetPixel($samplePts[0][0], $samplePts[0][1])
  $blank = $true
  foreach ($pt in $samplePts) {
    $c = $bmp.GetPixel($pt[0], $pt[1])
    if ($c.R -ne $first.R -or $c.G -ne $first.G -or $c.B -ne $first.B) { $blank = $false; break }
  }
  $usePrint = -not $blank
}

if (-not $usePrint) {
  # Fall back to a screen grab. Bring the window forward first.
  [WinCapture]::ShowWindow($h, 9) | Out-Null
  [WinCapture]::SetForegroundWindow($h) | Out-Null
  Start-Sleep -Milliseconds 600
  $g.CopyFromScreen($origin.X, $origin.Y, 0, 0, $bmp.Size)
}

$dir = Split-Path -Parent $Out
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$params = New-Object System.Drawing.Imaging.EncoderParameters -ArgumentList 1
$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter -ArgumentList ([System.Drawing.Imaging.Encoder]::Quality), ([long]82)
$bmp.Save($Out, $codec, $params)

$g.Dispose()
$bmp.Dispose()
Write-Output "OK ${w}x${hgt}"
