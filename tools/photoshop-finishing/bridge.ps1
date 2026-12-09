$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$program = [Console]::In.ReadToEnd()
$photoshop = New-Object -ComObject Photoshop.Application
try {
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    while ($true) {
        try {
            [Console]::Write($photoshop.DoJavaScript($program))
            break
        } catch {
            $failure = $_.Exception.GetBaseException()
            # Photoshop can temporarily reject dispatches during startup or when a dialog is open.
            if ($failure.HResult -notin -2147417846, -2147418111 -or [DateTime]::UtcNow -ge $deadline) { throw }
            Start-Sleep -Milliseconds 600
        }
    }
} finally {
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($photoshop)
}
