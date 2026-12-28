import React from 'react';
import { render } from '@testing-library/react-native';

// jest.mock factories are hoisted above any local const. We create the
// spy fns inside each factory and expose them via a non-API export so the
// test can grab them after import.
const mockAuthenticateSilent = { current: jest.fn() };
jest.mock('@/hooks', () => {
  const { useState } = jest.requireActual('react');
  const useDeepLinkSpy = jest.fn();
  const useDfxAutoLinkSpy = jest.fn();
  return {
    useDeepLink: () => useDeepLinkSpy(),
    useDfxAuth: () => {
      // Like the real hook, every mounted layout keeps a handler of its own.
      const [authenticateSilent] = useState(() => mockAuthenticateSilent.current);
      return {
        authenticate: jest.fn(),
        authenticateSilent,
        reauthenticateAsOwner: jest.fn(),
        logout: jest.fn(),
        isAuthenticating: false,
        error: null,
      };
    },
    useDfxAutoLink: () => useDfxAutoLinkSpy(),
    __spies: { useDeepLinkSpy, useDfxAutoLinkSpy },
  };
});

// The real client, so the tests see which handler is registered in the end.
jest.mock('@/features/dfx-backend/services', () => ({
  dfxApi: jest.requireActual('@/features/dfx-backend/services/api').dfxApi,
}));

const mockUseAutoLock = jest.fn();
jest.mock('@/hooks/useAutoLock', () => ({
  useAutoLock: () => mockUseAutoLock(),
}));

const mockSegments: { current: string[] } = { current: ['(auth)', '(tabs)', 'dashboard'] };
jest.mock('expo-router', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    Redirect: ({ href }: { href: string }) => <Text testID="redirect">{href}</Text>,
    Stack: () => <Text testID="stack-rendered">stack</Text>,
    useSegments: () => mockSegments.current,
  };
});

import AuthLayout from '../../app/(auth)/_layout';
import { dfxApi } from '@/features/dfx-backend/services';
import { useAuthStore } from '@/store';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const hookSpies = (require('@/hooks') as { __spies: Record<string, jest.Mock> }).__spies;

const registeredHandler = (): unknown => Reflect.get(dfxApi, 'onUnauthorized');

describe('AuthLayout', () => {
  beforeEach(() => {
    Object.values(hookSpies).forEach((s) => s.mockReset());
    mockAuthenticateSilent.current = jest.fn();
    dfxApi.setOnUnauthorized(null);
    mockUseAutoLock.mockReset();
    useAuthStore.setState({ isAuthenticated: false });
    mockSegments.current = ['(auth)', '(tabs)', 'dashboard'];
  });

  it('redirects to PIN verify when unauthenticated and the route is under (auth)/*', () => {
    useAuthStore.setState({ isAuthenticated: false });
    const { getByTestId } = render(<AuthLayout />);
    expect(getByTestId('redirect').props.children).toBe('/(pin)/verify');
  });

  it('renders the stack outright when unauthenticated but the route is not under (auth)/*', () => {
    useAuthStore.setState({ isAuthenticated: false });
    mockSegments.current = ['(pin)', 'verify'];
    const { getByTestId, queryByTestId } = render(<AuthLayout />);
    expect(queryByTestId('redirect')).toBeNull();
    expect(getByTestId('stack-rendered')).toBeTruthy();
  });

  it('wires the silent 401 handler and auto-link without auto-lock', () => {
    useAuthStore.setState({ isAuthenticated: true });
    render(<AuthLayout />);
    expect(registeredHandler()).toBe(mockAuthenticateSilent.current);
    expect(hookSpies.useDfxAutoLinkSpy).toHaveBeenCalled();
    expect(mockUseAutoLock).toHaveBeenCalledTimes(0);
  });

  it('unregisters the silent 401 handler when the authenticated layout unmounts', () => {
    useAuthStore.setState({ isAuthenticated: true });
    const view = render(<AuthLayout />);

    view.unmount();

    expect(registeredHandler()).toBeNull();
  });

  it('keeps the handler of a new layout when the old one unmounts after it mounted', () => {
    useAuthStore.setState({ isAuthenticated: true });
    const oldLayout = render(<AuthLayout />);
    const newHandler = jest.fn();
    mockAuthenticateSilent.current = newHandler;
    const newLayout = render(<AuthLayout />);

    oldLayout.unmount();
    expect(registeredHandler()).toBe(newHandler);

    newLayout.unmount();
    expect(registeredHandler()).toBeNull();
  });

  it('invokes useDeepLink on every render (unconditional hook call)', () => {
    useAuthStore.setState({ isAuthenticated: false });
    render(<AuthLayout />);
    expect(hookSpies.useDeepLinkSpy).toHaveBeenCalled();
  });
});
