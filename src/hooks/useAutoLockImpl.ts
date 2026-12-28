import { useLayoutEffect } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { AUTO_LOCK_AFTER_MS } from '@/hooks/useAutoLockConstants';
import { useAuthStore } from '@/store/auth';

let mountedRoots = 0;

function startAwayTime(): void {
  if (useAuthStore.getState().awaySince === null) {
    useAuthStore.setState({ awaySince: Date.now() });
  }
}

function handleAppState(appState: AppStateStatus): void {
  if (appState === 'background' || appState === 'inactive') {
    startAwayTime();
    return;
  }
  if (appState !== 'active') return;

  const { awaySince, lockSession } = useAuthStore.getState();
  if (awaySince === null) return;
  if (Date.now() - awaySince >= AUTO_LOCK_AFTER_MS) lockSession();
  useAuthStore.setState({ awaySince: null });
}

/**
 * Android can replace the activity while the JavaScript process and its session
 * live on. The new activity gets a new app root, so the time the user left is
 * kept in the auth store next to the session, never in the root itself.
 */
export function useAutoLock(): void {
  // A layout effect locks an expired session before the new root is painted.
  useLayoutEffect(() => {
    mountedRoots += 1;
    const subscription = AppState.addEventListener('change', handleAppState);
    handleAppState(AppState.currentState);

    return () => {
      subscription.remove();
      mountedRoots -= 1;
      // Without a root nothing hears the app leave, so the time starts here.
      // A new root may mount before the old one is gone; it is then in charge.
      if (mountedRoots === 0) startAwayTime();
    };
  }, []);
}
