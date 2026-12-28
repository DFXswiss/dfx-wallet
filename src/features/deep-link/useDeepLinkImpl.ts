import { useEffect } from 'react';
import { useRouter } from 'expo-router';
import * as Linking from 'expo-linking';

/**
 * The system keeps returning the URL that started the app for as long as the
 * process lives, and the auto-lock unmounts the layout that uses this hook.
 * Handled once per process, so unlocking does not open that link again.
 */
let initialUrlHandled = false;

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
    if (!initialUrlHandled) {
      Linking.getInitialURL()
        .then((url) => {
          if (initialUrlHandled) return;
          initialUrlHandled = true;
          if (url) handleUrl({ url });
        })
        .catch((err: unknown) => {
          console.warn('useDeepLink: getInitialURL failed', err);
        });
    }

    return () => subscription.remove();
  }, [router]);
}
