@echo off
REM RoleVeda — Stop background server listening on 127.0.0.1:3847 only.
powershell.exe -NoProfile -Command "$c = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 3847 -State Listen -ErrorAction SilentlyContinue; if ($c) { $pids = $c.OwningProcess | Sort-Object -Unique; foreach ($p in $pids) { Stop-Process -Id $p -Force; Write-Host ('Stopped RoleVeda (PID ' + $p + ')') } } else { Write-Host 'RoleVeda is not running.' }"
timeout /t 2 >nul
