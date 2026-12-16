import type { EngineInterface } from 'claude-code'
import { isWindowsPath } from './paths'

// Pass names as data. Check both entries again after each sharing delay.
const CLEAN_WINDOWS = `
$ErrorActionPreference = 'Stop'
$failed = $false
foreach ($file in $env:KITE_PRUNE.Split([char]10)) {
  for ($attempt = 0; $attempt -le 3; $attempt++) {
    try {
      $parent = [IO.Path]::GetDirectoryName($file)
      $folder = [IO.File]::GetAttributes($parent)
      $attrs = [IO.File]::GetAttributes($file)
      if ((($folder -bor $attrs) -band [IO.FileAttributes]::ReparsePoint) -or ($attrs -band [IO.FileAttributes]::ReadOnly)) {
        $failed = $true
        break
      }
      [IO.File]::Delete($file)
      break
    } catch {
      $code = $_.Exception.GetBaseException().HResult -band 65535
      if ($code -in 2,3) { break }
      if ($code -notin 5,32 -or $attempt -eq 3) {
        $failed = $true
        break
      }
      Start-Sleep -Milliseconds (40 -shl $attempt)
    }
  }
}
if ($failed) { exit 1 }`

export async function removeWindows($: Pick<EngineInterface, 'process' | 'env'>, paths: string[]): Promise<void> {
  const system = await $.env.get('SystemRoot')
  if (!system || !isWindowsPath(system) || paths.some(p => !isWindowsPath(p) || /[\r\n]/.test(p))) throw new Error('unknown Windows path')
  const powershell = `${system}/System32/WindowsPowerShell/v1.0/powershell.exe`
  let failed = false
  for (let at = 0; at < paths.length; at += 20) {
    const env = { KITE_PRUNE: paths.slice(at, at + 20).join('\n') }
    try {
      const ran = await $.process.run([powershell, '-NoProfile', '-NonInteractive', '-Command', CLEAN_WINDOWS], { env, timeoutMs: 10_000 })
      if (ran.exitCode !== 0) failed = true
    } catch {
      failed = true
    }
  }
  if (failed) throw new Error('Console cleanup failed')
}
