import React from 'react';
import { act, render, waitFor } from '@testing-library/react-native';

jest.mock('expo-router', () => {
  const push = jest.fn();
  let root = {};
  return {
    useNavigationContainerRef: () => root,
    useRouter: () => ({ push }),
    __spies: {
      push,
      startNewRoot: () => {
        root = {};
      },
    },
  };
});

jest.mock('expo-linking', () => {
  let handler: ((event: { url: string }) => void) | undefined;
  const remove = jest.fn();
  const parse = jest.fn();
  const getInitialURL = jest.fn().mockResolvedValue(null);
  const addEventListener = jest.fn(
    (_event: string, nextHandler: (event: { url: string }) => void) => {
      handler = nextHandler;
      return { remove };
    },
  );
  return {
    addEventListener,
    getInitialURL,
    parse,
    __spies: {
      emit: (url: string) => handler?.({ url }),
      getInitialURL,
      parse,
      remove,
    },
  };
});

// eslint-disable-next-line import/first
import { useDeepLink } from '@/features/deep-link/useDeepLinkImpl';

const routerSpies = (
  jest.requireMock('expo-router') as {
    __spies: { push: jest.Mock; startNewRoot: () => void };
  }
).__spies;
const linkingSpies = (
  jest.requireMock('expo-linking') as {
    __spies: {
      emit: (url: string) => void;
      getInitialURL: jest.Mock;
      parse: jest.Mock;
      remove: jest.Mock;
    };
  }
).__spies;

function DeepLinkHarness() {
  useDeepLink();
  return null;
}

describe('useDeepLink', () => {
  beforeEach(() => {
    routerSpies.push.mockReset();
    linkingSpies.getInitialURL.mockReset();
    linkingSpies.getInitialURL.mockResolvedValue(null);
    linkingSpies.parse.mockReset();
    linkingSpies.remove.mockReset();
    routerSpies.startNewRoot();
  });

  it('uses the parsed hostname for dfxwallet://buy links', () => {
    linkingSpies.parse.mockReturnValue({ hostname: 'buy', path: null, queryParams: null });
    render(<DeepLinkHarness />);

    act(() => linkingSpies.emit('dfxwallet://buy'));

    expect(routerSpies.push).toHaveBeenCalledWith('/(auth)/buy');
  });

  it('falls back to the parsed path when no hostname is present', () => {
    linkingSpies.parse.mockReturnValue({ hostname: null, path: 'receive', queryParams: null });
    render(<DeepLinkHarness />);

    act(() => linkingSpies.emit('dfxwallet:///receive'));

    expect(routerSpies.push).toHaveBeenCalledWith('/(auth)/receive');
  });

  it('does not forward query parameters to the send screen', () => {
    linkingSpies.parse.mockReturnValue({
      hostname: 'send',
      path: null,
      queryParams: { amount: '100', to: 'attacker' },
    });
    render(<DeepLinkHarness />);

    act(() => linkingSpies.emit('dfxwallet://send?to=attacker&amount=100'));

    expect(routerSpies.push).toHaveBeenCalledWith('/(auth)/send');
  });

  it('processes the original initial URL returned by Linking', async () => {
    linkingSpies.getInitialURL.mockResolvedValueOnce('dfxwallet://settings');
    linkingSpies.parse.mockReturnValue({ hostname: 'settings', path: null, queryParams: null });

    render(<DeepLinkHarness />);

    await waitFor(() => expect(routerSpies.push).toHaveBeenCalledWith('/(auth)/(tabs)/settings'));
  });

  it('does not replay the launch link when the layout mounts again after an auto-lock', async () => {
    linkingSpies.getInitialURL.mockResolvedValue('dfxwallet://send');
    linkingSpies.parse.mockReturnValue({ hostname: 'send', path: null, queryParams: null });
    const first = render(<DeepLinkHarness />);
    await waitFor(() => expect(routerSpies.push).toHaveBeenCalledTimes(1));

    first.unmount();
    render(<DeepLinkHarness />);
    await act(async () => {});
    expect(routerSpies.push).toHaveBeenCalledTimes(1);

    // The same link opened again by the user still works.
    act(() => linkingSpies.emit('dfxwallet://send'));
    expect(routerSpies.push).toHaveBeenCalledTimes(2);
  });

  it('opens the link that starts a new Android activity in the same JavaScript context', async () => {
    linkingSpies.getInitialURL.mockResolvedValue('dfxwallet://send');
    linkingSpies.parse.mockReturnValue({ hostname: 'send', path: null, queryParams: null });
    const first = render(<DeepLinkHarness />);
    await waitFor(() => expect(routerSpies.push).toHaveBeenCalledTimes(1));
    first.unmount();

    // The same link again: only the new root tells it apart from a replay.
    routerSpies.startNewRoot();
    render(<DeepLinkHarness />);
    await waitFor(() => expect(routerSpies.push).toHaveBeenCalledTimes(2));
  });

  it('tries the launch link again when reading it failed', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    linkingSpies.getInitialURL.mockRejectedValueOnce(new Error('not ready'));
    const first = render(<DeepLinkHarness />);
    await waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(routerSpies.push).not.toHaveBeenCalled();
    first.unmount();

    linkingSpies.getInitialURL.mockResolvedValue('dfxwallet://buy');
    linkingSpies.parse.mockReturnValue({ hostname: 'buy', path: null, queryParams: null });
    render(<DeepLinkHarness />);
    await waitFor(() => expect(routerSpies.push).toHaveBeenCalledWith('/(auth)/buy'));
    warn.mockRestore();
  });

  it('removes the URL listener on unmount', () => {
    const { unmount } = render(<DeepLinkHarness />);
    unmount();
    expect(linkingSpies.remove).toHaveBeenCalledTimes(1);
  });
});
