# 截取指定标题的窗口（P001 验收用：截安装向导 / 应用主窗口）
# 用法: powershell -File scripts/shot-window.ps1 -Title "星空画布" -Out "shots/app.png" [-WaitSeconds 30]
param(
  [Parameter(Mandatory = $true)][string]$Title,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$WaitSeconds = 30
)

Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinCap {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
}
"@

$deadline = (Get-Date).AddSeconds($WaitSeconds)
$hwnd = [IntPtr]::Zero
while ((Get-Date) -lt $deadline) {
  $hwnd = [WinCap]::FindWindow($null, $Title)
  if ($hwnd -ne [IntPtr]::Zero -and [WinCap]::IsWindowVisible($hwnd)) { break }
  Start-Sleep -Milliseconds 400
}

if ($hwnd -eq [IntPtr]::Zero) {
  Write-Output "NOT_FOUND: 窗口「$Title」在 ${WaitSeconds}s 内未出现"
  exit 1
}

# 置前并给渲染一帧时间
[WinCap]::ShowWindow($hwnd, 9) | Out-Null   # SW_RESTORE
[WinCap]::SetForegroundWindow($hwnd) | Out-Null
Start-Sleep -Milliseconds 900

$rect = New-Object WinCap+RECT
if (-not [WinCap]::GetWindowRect($hwnd, [ref]$rect)) {
  Write-Output "FAILED: 取不到窗口矩形"
  exit 1
}
$w = $rect.Right - $rect.Left
$h = $rect.Bottom - $rect.Top
if ($w -le 0 -or $h -le 0) {
  Write-Output "FAILED: 窗口尺寸异常 ${w}x${h}"
  exit 1
}

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
$dir = Split-Path -Parent $Out
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()

Write-Output ("OK: {0}  {1}x{2}  {3} KB" -f $Out, $w, $h, [math]::Round((Get-Item $Out).Length / 1KB))
