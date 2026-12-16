// Windows can add a drive prefix to Linux fixture paths.
export function fixturePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/home\/tester(?:\/|$))/, '')
}
