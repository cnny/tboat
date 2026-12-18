export function getApiBase(pathname = location.pathname): string {
  const prefix = pathname.replace(/\/admin(?:\/.*)?$/, '').replace(/\/+$/, '')
  return `${prefix}/api/v1`
}

export const apiBase = getApiBase()
