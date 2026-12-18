/** Absolute drive and UNC names can use either separator. */
export const WINDOWS_ROOT = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/

export function isWindowsPath(path: string): boolean {
  return WINDOWS_ROOT.test(path)
}

export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || isWindowsPath(path)
}

export function isWindowsExecutable(path: string): boolean {
  return isWindowsPath(path) && /\.exe$/i.test(path)
}
