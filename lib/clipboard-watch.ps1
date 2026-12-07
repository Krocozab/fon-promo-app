Add-Type -AssemblyName System.Windows.Forms
$last = ''
while ($true) {
  $t = ''
  try { $t = [System.Windows.Forms.Clipboard]::GetText() } catch { $t = '' }
  if ($t -and $t -ne $last) {
    $last = $t
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t))
    [Console]::Out.WriteLine('CLIP:' + $b64)
    [Console]::Out.Flush()
  }
  Start-Sleep -Milliseconds 700
}
