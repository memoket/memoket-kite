/** Absolute drive and UNC names can use either separator. */
export const WINDOWS_ROOT = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/

export function isWindowsPath(path: string): boolean {
  return WINDOWS_ROOT.test(path)
}

export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || isWindowsPath(path)
}

export function isWindowsExecutable(path: string, uncPrefix: 'native' | 'either'): boolean {
  if (!isWindowsPath(path) || !/\.exe$/i.test(path)) return false
  return uncPrefix === 'either' || path[1] === ':' || path.startsWith('\\\\')
}

/** Keep the volume outside the stack so .. cannot cross a drive or share root. */
export function normalizePath(p: string, windows = true): string {
  const volume = windows ? WINDOWS_ROOT.exec(p)?.[0] : undefined
  const root = volume ? volume.replace(/\\/g, '/') : p.startsWith('/') ? '/' : ''
  if (volume) p = p.slice(volume.length).replace(/\\/g, '/')
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 0) parts.pop()
      continue
    }
    parts.push(seg)
  }
  if (root && !root.endsWith('/') && parts.length) return root + '/' + parts.join('/')
  return root + parts.join('/') || '.'
}

/** Resolves `~`, `$HOME` and relative paths against cwd. */
export function resolvePath(p: string, cwd: string, home: string): string {
  let s = p.trim()
  const windows = isWindowsPath(cwd) || isWindowsPath(home)
  if (windows) s = s.replace(/\\/g, '/')
  if (s === '~') s = home
  else if (s.startsWith('~/')) s = home + s.slice(1)
  else if (s === '$HOME' || s === '${HOME}') s = home
  else if (s.startsWith('$HOME/')) s = home + s.slice(5)
  else if (s.startsWith('${HOME}/')) s = home + s.slice(7)
  if (s.startsWith('file://')) {
    s = s.slice(7)
    if (windows) {
      if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1)
      else if (!isWindowsPath(s) && !s.startsWith('/')) s = '//' + s
    }
  }
  if (!s.startsWith('/') && !(windows && isWindowsPath(s))) s = (cwd.endsWith('/') ? cwd : cwd + '/') + s
  return normalizePath(s, windows)
}

/** Shows home as `~`. */
export function displayPath(abs: string, home: string): string {
  if (!home || home === '/') return abs
  if (isWindowsPath(home)) {
    home = normalizePath(home).replace(/\/$/, '')
    abs = normalizePath(abs)
    if (isUnder(abs, home)) return '~' + abs.slice(home.length)
  }
  if (abs === home) return '~'
  if (abs.startsWith(home + '/')) return '~' + abs.slice(home.length)
  return abs
}

/** True when `p` is `dir` or inside it. */
export function isUnder(p: string, dir: string): boolean {
  if (!dir) return false
  if (isWindowsPath(dir)) {
    if (!isWindowsPath(p)) return false
    p = normalizePath(p).toLowerCase()
    dir = normalizePath(dir).toLowerCase()
  }
  if (dir === '/') return p.startsWith('/')
  return p === dir || p.startsWith(dir.endsWith('/') ? dir : dir + '/')
}
