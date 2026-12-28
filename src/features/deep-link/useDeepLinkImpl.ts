import { useEffect } from 'react';
import { useNavigationContainerRef, useRouter } from 'expo-router';
import * as Linking from 'expo-linking';

/**
 * The app root whose launch link was handled.
 *
 * The system keeps returning the link that started the app, and the auto-lock
 * unmounts the layout that uses this hook but not the root. One link per root
 * keeps unlocking from opening it again. It is not one per process: when Android
 * has destroyed the activity, a link starts a new one with a new root in the same
 * JavaScript context and arrives only as its initial URL, never as an event.
 */
let launchLinkHandledFor: object | null = null;

/**
 * Handle deep links: dfxwallet://buy, dfxwallet://receive, etc.
 *
 * Supported paths:
 *   dfxwallet://buy         → Buy screen
 *   dfxwallet://sell        → Sell screen
 *   dfxwallet://send        → Send screen
 *   dfxwallet://receive     → Receive screen
 *   dfxwallet://kyc         → KYC screen
 *   dfxwallet://settings    → Settings
 */
export function useDeepLink() {
  const router = useRouter();
  const root = useNavigationContainerRef();

  useEffect(() => {
    const handleUrl = (event: { url: string }) => {
      const parsed = Linking.parse(event.url);
      const path = parsed.hostname ?? parsed.path;

      switch (path) {
        case 'buy':
          router.push('/(auth)/buy');
          break;
        case 'sell':
          router.push('/(auth)/sell');
          break;
        case 'send':
          router.push('/(auth)/send');
          break;
        case 'receive':
          router.push('/(auth)/receive');
          break;
        case 'kyc':
          router.push('/(auth)/kyc');
          break;
        case 'settings':
          router.push('/(auth)/(tabs)/settings');
          break;
      }
    };

    const subscription = Linking.addEventListener('url', handleUrl);

    // Handle initial URL (app opened via deep link).
    // .catch keeps a rejection from getInitialURL out of the unhandled queue.
    if (launchLinkHandledFor !== root) {
      Linking.getInitialURL()
        .then((url) => {
          if (launchLinkHandledFor === root) return;
          launchLinkHandledFor = root;
          if (url) handleUrl({ url });
        })
        .catch((err: unknown) => {
          console.warn('useDeepLink: getInitialURL failed', err);
        });
    }

    return () => subscription.remove();
  }, [root, router]);
}
