import { win32 } from 'node:path'

export function directoryKey(path) {
  return /^[a-z]:[\\/]|^\\\\/i.test(path) ? win32.normalize(path).toLowerCase() : path
}
export const sessionKey = (scope, id) =>
  JSON.stringify([scope.workspaceId, directoryKey(scope.directory), scope.harness, scope.runtime || '', id])

// A desktop status event can name a folder both by its worktree ID and by its list identity.
export function statusWorkspaceIds(event) {
  return [...new Set([event?.workspaceListId, event?.workspaceId].filter(id => typeof id === 'string' && id))]
}
