/**
 * Native URLs must enter through the authenticated in-app deep-link handler
 * (`useDeepLink`), so Expo Router never resolves an externally supplied path to
 * a route.
 *
 * - Cold start: the router starts at the root.
 * - Running app: the empty path makes the router ignore the URL. Returning the
 *   root here would send the user back to the dashboard and undo the screen the
 *   in-app handler has just opened for the same URL.
 */
export function resolveIncomingPath(_path: string, initial: boolean): string {
  return initial ? '/' : '';
}
