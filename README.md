# DFX Wallet

Self-custodial mobile wallet for the DFX ecosystem. Multi-chain, with hardware-wallet integration in progress, built with React Native and the Tether Wallet Development Kit (WDK).

> **Status:** Early development (`v0.1.0`). APIs, flows and UI are still moving.

## Features

This matrix lists every user-facing function the app exposes, the technical
components that implement it, whether it ships on by default, and the
current test coverage. It is the source of truth for "what does this wallet
actually do" — keep it in sync when adding or removing a flow.

**MVP scope.** The MVP is intentionally narrow: _create a wallet, receive
tokens, send tokens._ Everything else is `deferred` behind a build-time
`EXPO_PUBLIC_ENABLE_*` flag (off by default) and only ships when it has
dedicated test coverage. A function being marked `deferred` is a
**triage decision**, not a statement about code quality — most of these
flows already exist and work; they are simply held back until their
tests are written.

**Code isolation.** Most deferred features live in `src/features/<feature>/`
and are loaded through a conditional `require()` against a `FEATURES.X`
constant from `src/config/features.ts`. There are two static-import
exceptions: the OpenCryptoPay route and the authenticated layout's DFX
services bootstrap, described below.
Expo's `babel-preset-expo` inlines `process.env.EXPO_PUBLIC_*` at build
time, so each `FEATURES.X` resolves to a boolean literal inside
`features.ts` itself.

At the call site (`const Screen = FEATURES.X ? require('A') : require('B')`)
Metro keeps both `require()` calls — the boolean is read at runtime
from a separate module, so the bundler cannot fold the ternary
across module boundaries. `app/(auth)/pay/opencryptopay.tsx` imports
`@/services/opencryptopay` statically and only redirects when Pay is
disabled, so a disabled build can still evaluate that service module's
top-level code. `app/(auth)/_layout.tsx` also imports the
`@/features/dfx-backend/services` barrel statically and registers
`dfxApi.setOnUnauthorized` regardless of `FEATURES.DFX_BACKEND`. The effect
for modules reached only through conditional loading:

- A build with the flag off **never evaluates that conditionally loaded
  deferred module's** top-level code (for example, no
  `new BitboxProvider()`), because the `require()` for the real implementation
  is unreachable. This guarantee does not cover the two static-import
  exceptions above; in particular, a disabled DFX backend build still
  evaluates the DFX services barrel and its service-singleton bootstrap.
  This scoped crash- and exfiltration-isolation property is what the matrix
  relies on.
- The deferred module's source **does** still ship in the JavaScript
  bundle as an unevaluated factory. Surface-isolation (symbol absent
  from the binary) is a stronger property and is a known limitation;
  closing it requires a babel-plugin that folds `FEATURES.X` across
  modules. Tracked separately.

**Status legend**

- `always` — MVP function, wired up on every build, no flag to turn off
- `deferred (EXPO_PUBLIC_ENABLE_X)` — off by default, opt-in via the
  named build-time flag; required to be 100% test-covered before the
  flag flips on by default
- `env` — configuration variable (URL / API key / RPC override), not a
  feature switch; defaults are baked into `src/config/`

**Test legend**

- `full` — unit + integration tests cover the happy path and at least one
  failure mode
- `partial` — only a helper, sub-service, or screen baseline is covered;
  the end-to-end flow has no dedicated test
- `none` — no automated test references the code path

`deferred` rows are not required to be `full` today — the flag stays off
until they are. `always` rows must reach `full` for the MVP to ship.

### Onboarding & Authentication

| Function                                 | Technical components                                                                                                   | Status                                                          | Tests                                                                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Welcome / entry screen                   | `app/(onboarding)/welcome.tsx`, `isPasskeySupported()` gate                                                            | always                                                          | full (`test/components/WelcomeScreen.test.tsx`, Detox visual baseline, Maestro `.maestro/01-welcome.yaml`)                                                                                      |
| Create wallet from generated seed        | `(onboarding)/create-wallet.tsx`, `services/wallet/seed.ts`, WDK `useWalletManager.restoreWallet`                      | always                                                          | full (`test/services/seed.test.ts`, Detox `e2e/visual/onboarding.test.ts`, Maestro `.maestro/10-onboarding-create.yaml`)                                 |
| Restore wallet from 12 / 24-word seed    | `(onboarding)/restore-wallet.tsx`, `validateSeedPhrase`, WDK                                                           | deferred (`EXPO_PUBLIC_ENABLE_RESTORE`)                         | full (seed unit tests, `test/components/RestoreWalletScreen.test.tsx`, Detox + Maestro `.maestro/12-onboarding-restore.yaml`)                                                   |
| Verify seed phrase (post-create quiz)    | `(onboarding)/verify-seed.tsx`                                                                                         | deferred (`EXPO_PUBLIC_ENABLE_RESTORE`)                         | none                                                                                                                                                     |
| Create wallet via Passkey (WebAuthn PRF) | `(onboarding)/create-passkey.tsx`, `features/passkey/services/passkey-service.ts`, `key-derivation.ts` (HKDF → BIP-39) | deferred (`EXPO_PUBLIC_ENABLE_PASSKEY`) — iOS 18+ / Android 14+ | partial (`test/services/passkey-service.test.ts`, `test/services/passkey-key-derivation.test.ts` cover the PRF → HKDF → BIP-39 services; no screen test) |
| Restore wallet via Passkey               | `(onboarding)/restore-passkey.tsx`, `features/passkey/services/setup-wallet.ts`                                        | deferred (`EXPO_PUBLIC_ENABLE_PASSKEY`)                         | partial (`test/services/passkey-setup-wallet.test.ts` covers `setup-wallet.ts`; no screen test)                                                          |
| Legal disclaimer acceptance              | `(onboarding)/legal-disclaimer.tsx`                                                                                    | deferred (`EXPO_PUBLIC_ENABLE_LEGAL`)                           | partial (`test/components/LegalDisclaimerScreen.test.tsx` happy path + Detox baseline; failure paths untested)                                                                                                                            |
| PIN setup                                | `(onboarding)/setup-pin.tsx`, `services/pin.ts`, `useAuthStore.setPin`                                                 | deferred (`EXPO_PUBLIC_ENABLE_PIN`)                             | full (`test/store/auth.test.ts`, Detox `setup-pin`/`setup-pin-confirm` baselines)                                                                        |

### Lock / Unlock

| Function                                            | Technical components                                                                                                          | Status                                    | Tests                                                                                          |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| PIN unlock (cold start, deep link, JS reload)       | `app/(pin)/verify.tsx`, `src/store/auth.ts` (`FIRST_LOCKOUT_ATTEMPT = 5`, `pinLockoutMs`), WDK unlock                           | deferred (`EXPO_PUBLIC_ENABLE_PIN`)       | full (`test/store/auth.test.ts` + Detox `verify-pin*` + Maestro `.maestro/13-pin-unlock.yaml`) |
| Biometric unlock (Face ID / Touch ID / fingerprint) | `features/biometric/biometric.ts`, `expo-local-authentication`, `useAuthStore.authenticateBiometric`, `biometricEnabled` flag | deferred (`EXPO_PUBLIC_ENABLE_BIOMETRIC`) | full (`test/services/biometric.test.ts`, `test/store/auth.test.ts`)                            |
| Auth gate around every `(auth)/*` route             | `app/(auth)/_layout.tsx`, hard redirect to `/(pin)/verify` when `isAuthenticated` is false                                    | deferred (`EXPO_PUBLIC_ENABLE_PIN`)       | partial (`test/components/AuthLayout.test.tsx` covers the unauthenticated redirect and the authenticated handler wiring; PIN-unlock E2E)                                                |


### Wallet actions

| Function                                                 | Technical components                                                                                                                                                                                                                                                                                                                                             | Status                                                                                                                                                               | Tests                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard total balance                                  | `app/(auth)/(tabs)/dashboard.tsx`, `useTotalPortfolioFiat`, `services/balances/`, `pricing-service.ts`                                                                                                                                                                                                                                                           | always                                                                                                                                                               | full (`test/components/DashboardScreen.test.tsx`, `test/components/useTotalPortfolioFiatLocal.test.tsx`, `test/components/useTotalPortfolioFiatFull.test.tsx`)                                                                                                                                                                                           |
| Hide balance (eye toggle)                                | `dashboard.tsx` local state                                                                                                                                                                                                                                                                                                                                      | always                                                                                                                                                               | full (`test/components/DashboardScreen.test.tsx`)                                                                                                                                                                                                                                                                                                        |
| Receive BTC on-chain / EVM assets                        | `(auth)/receive/index.tsx`, `features/transfer/useReceivePresentation.ts`, `features/transfer/receiveAssets.ts`, `AssetCoinSelector`, `NetworkBar`, `BuyCard`, WDK `useAccount`                                                                                                                                                                                  | always                                                                                                                                                               | full (`test/components/ReceiveScreen.test.tsx`, `test/components/receiveAssets.test.tsx`)                                                                                                                                                                                                                                                                |
| Receive Taproot / Lightning                              | same receive screen, `useLdsWallet`, `buildReceiveAssets` (flag-gated chains)                                                                                                                                                                                                                                                                                    | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`)                                                                                                                          | full (`test/components/ReceiveScreen.test.tsx`)                                                                                                                                                                                                                                                                                                          |
| Send native + ERC-20                                     | `(auth)/send/index.tsx`, `features/transfer/SendOverview.tsx`, `SendAmountStep.tsx`, `SendConfirmStep.tsx`, `SendSuccessStep.tsx`, `features/scan/ScannerView`, `useSendFlow`, WDK `send` / `estimateFee`. BTC on-chain addresses route through the Bitcoin account; Spark addresses through Spark. EVM sends reject a bad EIP-55 checksum and the zero address. | always                                                                                                                                                               | full (`test/components/use-send-flow.test.tsx`, `test/components/SendScreen.test.tsx`, `test/components/AmountKeypad.test.tsx`, `test/store/address-book.test.ts`, Maestro `.maestro/21-send.yaml`)                                                                                                                                                      |
| Bank accounts                                            | `(auth)/bank-accounts/index.tsx`, `(auth)/bank-accounts/add.tsx`, `features/bank-accounts/`, `features/transfer/useBankAccounts.ts`                                                                                                                                                                                                                              | deferred (`EXPO_PUBLIC_ENABLE_BUY_SELL`)                                                                                                                             | full (`test/components/BankAccountsScreen.test.tsx`, `test/components/AddBankAccountScreen.test.tsx`, `test/components/useBankAccounts.test.tsx`)                                                                                                                                                                                                        |
| Buy (DFX fiat on-ramp, SEPA)                             | `(auth)/buy/index.tsx`, `features/buy-sell/TradeScreen.tsx`, `BuyTradeAdapter.tsx`, `useBuyFlow`, `features/dfx-backend/services/payment-service.ts`, `DfxAuthGate`                                                                                                                                                                                              | deferred (`EXPO_PUBLIC_ENABLE_BUY_SELL`)                                                                                                                             | partial (`test/components/useBuyFlow.test.tsx`, `test/components/BuyTradeAdapter.test.tsx`, `test/components/BuyTradeAdapterSteps.test.tsx`, `test/components/TradeScreen.test.tsx`, `test/services/dfx-payment-service.test.ts`)                                                                                                                        |
| Sell (DFX off-ramp to IBAN)                              | `(auth)/sell/index.tsx`, `features/buy-sell/TradeScreen.tsx`, `SellTradeAdapter.tsx`, `useSellFlow`, `features/dfx-backend/services/payment-service.ts`, `DfxAuthGate`                                                                                                                                                                                           | deferred (`EXPO_PUBLIC_ENABLE_BUY_SELL`)                                                                                                                             | partial (`test/components/useSellFlow.test.tsx`, `test/components/SellTradeAdapter.test.tsx`, `test/components/SellTradeAdapterSteps.test.tsx`, `test/components/TradeScreen.test.tsx`, `test/services/dfx-payment-service.test.ts`)                                                                                                                     |
| Swap (wallet-to-wallet exchange, coming soon)            | `(auth)/swap/index.tsx`, `features/buy-sell/TradeScreen.tsx`, `SwapTradeAdapter.tsx`, `TradeModeTabs.tsx`                                                                                                                                                                                                                                                        | deferred (`EXPO_PUBLIC_ENABLE_BUY_SELL`)                                                                                                                             | partial (`test/components/SwapTradeAdapter.test.tsx`, `test/components/TradeModeTabs.test.tsx`, `test/components/TradeScreen.test.tsx`; no backend flow)                                                                                                                                                                                                 |
| Portfolio (local + DFX-linked wallets)                   | `(auth)/portfolio/index.tsx`, `services/balances/useBalances.ts`, `useEvmBalances`, `useWdkBalances`, `useLinkedWalletDiscovery`, `useLinkedWalletSelection`, `useLinkedWalletNames`. Incomplete or unpriced balances stay a dash.                                                                                                                               | deferred (`EXPO_PUBLIC_ENABLE_PORTFOLIO`)                                                                                                                            | partial (`test/components/PortfolioScreenImpl.test.tsx`, `test/components/useBalances.test.tsx`, `test/components/useEvmBalances.test.tsx`, `test/components/useWdkBalances.test.tsx`, `test/components/useTotalPortfolioFiatLocal.test.tsx`, `test/components/useTotalPortfolioFiatFull.test.tsx`, `test/components/useLinkedWalletDiscovery.test.tsx`) |
| Asset detail screen                                      | `(auth)/portfolio/[symbol].tsx`, `PortfolioAssetDetailScreenImpl`, `WalletActions`                                                                                                                                                                                                                                                                               | deferred (`EXPO_PUBLIC_ENABLE_PORTFOLIO`)                                                                                                                            | full (`test/components/PortfolioAssetDetailScreenImpl.test.tsx`)                                                                                                                                                                                                                                                                                         |
| Chain enable / disable                                   | `(auth)/portfolio/manage.tsx`, `useEnabledChains` (MMKV-backed)                                                                                                                                                                                                                                                                                                  | deferred (`EXPO_PUBLIC_ENABLE_PORTFOLIO`)                                                                                                                            | full (`test/components/PortfolioManageScreenImpl.test.tsx`, `test/components/useEnabledChains.test.tsx`)                                                                                                                                                                                                                                                 |
| Linked wallet detail (per-address holdings + tx history) | `(auth)/linked-wallet/[address].tsx`, `useLinkedWalletDiscovery`, `useWalletTransactions`, `useLinkedWalletNames`, Blockscout + Etherscan + mempool.space                                                                                                                                                                                                        | deferred (`EXPO_PUBLIC_ENABLE_LINKED_WALLETS`)                                                                                                                       | partial (`test/components/useLinkedWalletDiscovery.test.tsx` covers discovery/pricing; detail screen and transaction/name hooks are untested)                                                                                                                                                                                                            |
| Transaction history (local wallet, DFX-side)             | `(auth)/transaction-history/index.tsx`, `(auth)/transaction-history/[id].tsx`, `features/dfx-backend/services/transaction-service.ts`                                                                                                                                                                                                                            | deferred (`EXPO_PUBLIC_ENABLE_TX_HISTORY`)                                                                                                                           | partial (`test/services/dfx-transaction-service.test.ts` covers the service; list/detail screens are untested)                                                                                                                                                                                                                                           |
| Pay (QR scan)                                            | `(auth)/pay/index.tsx`, `features/scan/ScannerView`, `useScanHandler`, `(auth)/pay/opencryptopay.tsx`, `services/opencryptopay/`                                                                                                                                                                                                                                 | deferred (`EXPO_PUBLIC_ENABLE_PAY`) — OpenCryptoPay QRs replace into the quote view (payment signing is not implemented); other QR types open the unknown-code sheet | partial (`test/components/PayScreenImpl.test.tsx` still expects the removed coming-soon alert, `test/components/OpenCryptoPayScreen.test.tsx`, `test/services/opencryptopay-lnurl.test.ts`, `test/services/opencryptopay-service.test.ts`)                                                                                                               |

### DFX backend integration

| Function                                                                                | Technical components                                                                                                                                         | Status                                      | Tests                                                                                                                                                    |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DFX silent sign-in (wallet → JWT)                                                       | `useDfxAuth`, `features/dfx-backend/services/auth-service.ts`, `features/dfx-backend/services/jwt.ts`, `features/dfx-backend/services/api.ts` 401-retry hook | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`) | full (`test/services/dfx-auth-service.test.ts`, `test/services/dfx-jwt.test.ts`, `test/services/dfx-api.test.ts`, `test/services/dfx-auth-gate.test.ts`) |
| DFX e-mail login / account merge                                                        | `(auth)/dfx-login/index.tsx`, `dfxAuthService`, `/v1/auth/mail`, JWT `account` claim diff                                                                    | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`) | partial (auth-service tested; merge flow not)                                                                                                            |
| Auto-link BTC / EVM / Lightning to DFX account                                          | `useDfxAutoLink`, `DFX_LINKED_CHAINS` cache in secure store, `useLdsWallet`                                                                                  | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`) | partial (`test/hooks/useDfxAutoLink.test.tsx`; session-ending in-flight path covered, remaining flows untested)                                          |
| DFX-linked wallets management (list / rename / hide / link extra address)               | `(auth)/wallets/index.tsx`, `features/dfx-backend/services/user-service.ts`, `useLinkedWalletNames`, `useLinkedWalletSelection`, `useLinkedWalletReauth`     | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`) | partial (`test/hooks/useLinkedWalletReauth.test.tsx`; screens and remaining hooks untested)                                                              |
| KYC multi-step wizard (Email → Personal → Nationality → Financial → 2FA → Sumsub/IDnow) | `(auth)/kyc/index.tsx`, `useKycFlow`, `features/dfx-backend/services/kyc-service.ts`, `(auth)/webview.tsx`, `services/security/safe-url.ts`                  | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`) | partial (only `test/services/dfx-kyc-service.test.ts` → `registerEmail`; wizard untested)                                                                |
| User data summary (email, phone)                                                        | `(auth)/email/index.tsx`, `features/dfx-backend/services/user-service.ts` `/v2/user`                                                                         | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`) | partial (`test/components/EmailScreenImpl.test.tsx`, `test/services/dfx-user-service.test.ts`; merged/error UI paths are untested)                       |
| Support tickets (list / create / chat)                                                  | `(auth)/support/index.tsx`, `features/dfx-backend/services/support-service.ts`                                                                               | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`) | partial (`test/services/dfx-support-service.test.ts` covers list and create; `test/components/SupportScreenImpl.test.tsx` covers status colours only) |
| Contact channels (mailto, tel, web, in-app support)                                     | `(auth)/contact/index.tsx`, `Linking`, `services/security/safe-url.ts`                                                                                       | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`) | none                                                                                                                                                     |
| Tax report CSV export (CoinTracking et al.)                                             | `(auth)/tax-report/index.tsx`, `features/dfx-backend/services/transaction-service.ts` (`createCsvExport`), `expo-file-system`, `expo-sharing` (soft import)  | deferred (`EXPO_PUBLIC_ENABLE_TAX_REPORT`)  | partial (`test/services/dfx-transaction-service.test.ts` covers CSV creation; report screen and sharing are untested)                                    |
| Legal documents launcher (T&C, Privacy, Disclaimer)                                     | `(auth)/legal/index.tsx`, OS browser hand-off via `Linking`, `safe-url` allow-list                                                                           | deferred (`EXPO_PUBLIC_ENABLE_LEGAL`)       | none                                                                                                                                                     |

### Settings & preferences

| Function                                                                      | Technical components                                                                                                                                                                                       | Status                                                                              | Tests                                                                                                                                          |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Language switcher (DE ↔ EN)                                                   | `(auth)/(tabs)/settings.tsx`, `i18next`, `dfxUserService.updateUser` sync                                                                                                                                  | deferred (`EXPO_PUBLIC_ENABLE_SETTINGS`)                                            | full (`test/components/SettingsScreenImpl.test.tsx`, `test/services/i18n-language.test.ts`)                                                    |
| Display currency (CHF / EUR / USD)                                            | `settings.tsx`, `useWalletStore.setSelectedCurrency`, persisted in secure store, `dfxUserService.updateUser` sync                                                                                          | deferred (`EXPO_PUBLIC_ENABLE_SETTINGS`)                                            | full (`test/store/wallet.test.ts`)                                                                                                             |
| Biometric unlock toggle                                                       | `settings.tsx`, `useAuthStore.setBiometricEnabled`                                                                                                                                                         | deferred (`EXPO_PUBLIC_ENABLE_BIOMETRIC`)                                           | full (covered under "Biometric unlock" above)                                                                                                  |
| Seed phrase export                                                            | `(auth)/seed-export.tsx`, WDK `useWalletManager`, re-authentication for all wallet origins (`useReauthenticate`), `expo-screen-capture` (soft import)                                                                          | deferred (`EXPO_PUBLIC_ENABLE_SETTINGS`)                                            | full (`test/services/seed.test.ts`, `test/components/SeedExportScreenImpl.test.tsx`)                                                                         |
| Hardware wallet pairing (BitBox02, work in progress; signing not implemented) | `(auth)/hardware-connect/index.tsx`, `features/hardware-wallet/services/bitbox.ts`, `transport-usb.ts` (Android only), `transport-ble.ts`, `BitboxWasmWebView.tsx`, `wasm-bridge.ts`, `bitbox-protocol.ts` | deferred (`EXPO_PUBLIC_ENABLE_HARDWARE_WALLET`)                                     | partial (`test/services/hardware-wallet/wasm-bridge.test.ts`, `bitbox-provider.test.ts`, `transport-usb.test.ts`, `transport-ble.test.ts`, `bitbox-wasm-html.test.ts`, `.github/workflows/bitbox-simulator.yml`; pairing is incomplete and no transaction signing path is wired)                                      |
| Multi-sig local plan (cosigner list)                                          | `(auth)/multi-sig/index.tsx`, `(auth)/multi-sig/setup.tsx`, `useMultiSigStore`                                                                                                                             | deferred (`EXPO_PUBLIC_ENABLE_MULTISIG`) — local cosigner list in the Zustand store only, no on-chain signing yet | full (`test/components/MultiSigManageScreenImpl.test.tsx`, `test/components/MultiSigSetupScreenImpl.test.tsx`, `test/store/multi-sig.test.ts`) |
| Delete wallet                                                                 | `settings.tsx`, WDK `deleteWallet`, `useAuthStore.reset`, secure-store wipe                                                                                                                                | deferred (`EXPO_PUBLIC_ENABLE_SETTINGS`)                                            | partial (`test/services/delete-wallet.test.ts`, `test/store/auth.test.ts` covers `reset`; `test/components/SettingsScreenImpl.test.tsx` covers the `deleteWallet` call and the navigation, not the store reset)                                                                       |

### Security & platform

| Function                                                                  | Technical components                                                                                                                        | Status                                      | Tests                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Persistent PIN backoff (timed lockout after 5 attempts, no wipe)          | `app/(pin)/verify.tsx`, `src/store/auth.ts` (`FIRST_LOCKOUT_ATTEMPT = 5`, `pinLockoutMs`)                                                   | deferred (`EXPO_PUBLIC_ENABLE_PIN`)         | full (`test/store/auth.test.ts`, `test/components/VerifyPinScreen.test.tsx`, Detox `verify-pin-error` baseline)                                                                                                                                                            |
| Authenticated auto-lock after 60 seconds or more in the background        | `app/_layout.tsx`, `src/hooks/useAutoLock.ts`                                                                                               | deferred (`EXPO_PUBLIC_ENABLE_PIN`)         | full (`test/hooks/useAutoLock.test.tsx`, `test/components/RootLayout.test.tsx`)                                                                                                                                                                                            |
| App-switcher privacy shield                                               | `app/_layout.tsx`, `src/components/PrivacyShield.tsx`                                                                                       | always                                      | full (`test/components/PrivacyShield.test.tsx`)                                                                                                                                                                                                                            |
| Seed screen-capture protection during wallet creation                     | `(onboarding)/create-wallet.tsx`, `src/hooks/useScreenCaptureProtection.ts`                                                                 | always                                      | partial — exception to the `always` requirement: device verification pending (`test/hooks/useScreenCaptureProtection.test.tsx`)                                                                                                                                                                                    |
| Seed screen-capture protection during export                              | `(auth)/seed-export.tsx`, `src/hooks/useScreenCaptureProtection.ts`                                                                         | deferred (`EXPO_PUBLIC_ENABLE_SETTINGS`)    | partial (`test/hooks/useScreenCaptureProtection.test.tsx`, `test/components/SeedExportScreenImpl.test.tsx` releases protection on unmount, `test/components/SeedExportScreenCaptureGuard.test.tsx` covers a missing native module; device verification pending)            |
| Seed screen-capture protection during restore entry                       | `(onboarding)/restore-wallet.tsx`, `src/hooks/useScreenCaptureProtection.ts`                                                                | deferred (`EXPO_PUBLIC_ENABLE_RESTORE`)     | partial (`test/components/RestoreWalletScreen.test.tsx`; device verification pending)                                                                                                                                                                                      |
| Deep-link payment URL handling (`dfxwallet://buy`, `sell`, `send?to=...`) | `useDeepLink`, `expo-linking`, `app/+native-intent.tsx`, `src/config/deep-links.ts` (`resolveIncomingPath`)                                 | deferred (`EXPO_PUBLIC_ENABLE_DEEPLINKS`)   | full (`test/hooks/useDeepLink.test.tsx`, `test/services/deep-links.test.ts`, `test/services/native-intent.test.ts`)                                                                                                                                                         |
| WebView host allow-list (KYC, legal, payment hand-off)                    | `(auth)/webview.tsx`, `services/security/safe-url.ts` (`isAllowedDfxHost`, `isDfxTokenHost`, `isSafeHttpsUrl`)                              | deferred (`EXPO_PUBLIC_ENABLE_WEBVIEW`)     | full (`test/services/security-safe-url.test.ts`, `test/components/WebViewScreenImpl.test.tsx`)                                                                                                                                                                              |
| Offline banner                                                            | `components/OfflineBanner.tsx`, `@react-native-community/netinfo`                                                                           | always                                      | full (`test/components/OfflineBanner.test.tsx`)                                                                                                                                                                                                                            |
| Global error boundary                                                     | `components/ErrorBoundary.tsx`, mounted in `app/_layout.tsx`                                                                                | always                                      | full (`test/components/ErrorBoundary.test.tsx`)                                                                                                                                                                                                                            |
| DFX session 401 silent retry                                              | `features/dfx-backend/services/api.ts` `setOnUnauthorized`, `useDfxAuth.authenticateSilent`                                                 | deferred (`EXPO_PUBLIC_ENABLE_DFX_BACKEND`) | full (`test/services/dfx-api.test.ts`, `test/services/dfx-auth-service.test.ts`)                                                                                                                                                                                            |


### Feature flags (`EXPO_PUBLIC_ENABLE_*`)

Every `deferred` row in the matrix above is gated by one of these
build-time flags. They are **off by default**. A flag flips to "on by
default" only once every function it gates is `full` in the test
matrix. Except for the two static-import cases above (the OpenCryptoPay
route and the authenticated layout's DFX services barrel), each flag
isolates the code path so that a build with the flag off does not execute
the deferred module. Its source remains in the JavaScript bundle as an
unevaluated factory, as described above; the runtime gate provides
crash-safety, not source removal.

| Flag                                 | Gated functions                                                                                                                            | Default |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `EXPO_PUBLIC_ENABLE_RESTORE`         | Restore wallet from seed, Verify seed phrase                                                                                               | off     |
| `EXPO_PUBLIC_ENABLE_PASSKEY`         | Create + Restore wallet via Passkey                                                                                                        | off     |
| `EXPO_PUBLIC_ENABLE_LEGAL`           | Legal disclaimer acceptance, Legal documents launcher                                                                                      | off     |
| `EXPO_PUBLIC_ENABLE_PIN`             | PIN setup, PIN unlock, Auth gate around `(auth)/*`, persistent PIN backoff, authenticated auto-lock                                                                   | off     |
| `EXPO_PUBLIC_ENABLE_BIOMETRIC`       | Biometric unlock, Biometric toggle in Settings                                                                                             | off     |
| `EXPO_PUBLIC_ENABLE_PORTFOLIO`       | Portfolio screen, Asset detail, Chain enable/disable                                                                                       | off     |
| `EXPO_PUBLIC_ENABLE_BUY_SELL`        | Buy (fiat on-ramp), Sell (off-ramp), bank accounts                                                                                                        | off     |
| `EXPO_PUBLIC_ENABLE_LINKED_WALLETS`  | Linked wallet detail screen                                                                                                                | off     |
| `EXPO_PUBLIC_ENABLE_TX_HISTORY`      | Transaction history                                                                                                                        | off     |
| `EXPO_PUBLIC_ENABLE_PAY`             | Pay (OpenCryptoPay quote view; other QR types show the unknown-code sheet)                                                                    | off     |
| `EXPO_PUBLIC_ENABLE_DFX_BACKEND`     | Receive Taproot / Lightning, DFX silent sign-in, e-mail login, auto-link, linked wallets, KYC, user data, support, contact, 401 retry                             | off     |
| `EXPO_PUBLIC_ENABLE_TAX_REPORT`      | Tax report CSV export                                                                                                                      | off     |
| `EXPO_PUBLIC_ENABLE_SETTINGS`        | Settings screen and the entries it owns: language switcher, display currency, seed phrase export, delete wallet, seed-export screen-capture protection | off     |
| `EXPO_PUBLIC_ENABLE_HARDWARE_WALLET` | BitBox02 pairing (USB + BLE + WASM bridge)                                                                                                 | off     |
| `EXPO_PUBLIC_ENABLE_MULTISIG`        | Multi-sig local plan (cosigner list)                                                                                                       | off     |
| `EXPO_PUBLIC_ENABLE_DEEPLINKS`       | Deep-link payment URL handler                                                                                                              | off     |
| `EXPO_PUBLIC_ENABLE_WEBVIEW`         | In-app WebView (KYC iframe, payment hand-off) and the `safe-url` allow-list                                                                | off     |

Security note: do not enable `EXPO_PUBLIC_ENABLE_SETTINGS` without
`EXPO_PUBLIC_ENABLE_PIN`. When biometric re-authentication is not active and no PIN is available
(`EXPO_PUBLIC_ENABLE_PIN` off or no PIN set), `useReauthenticate` resolves `true` without a prompt, so re-authentication before seed phrase export
and wallet deletion is a no-op.

### Build-time configuration (`EXPO_PUBLIC_*`)

Except for the reserved WDK indexer names noted below, these variables are
configuration, not feature switches: they override URLs, RPC providers, or
API keys. Defaults are baked into `src/config/chains.ts` / `src/config/env.ts`
so the app runs with none of them set.

| Variable                                                          | Effect                                                                                                                | Default                                   | Tests                                                         |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------- |
| `EXPO_PUBLIC_DFX_API_URL`                                         | DFX backend base URL (auth, buy/sell, KYC, support, tx history)                                                       | `https://api.dfx.swiss`                   | full (covered by every `dfx-*` service test)                  |
| `EXPO_PUBLIC_LDS_URL`                                             | Lightning Data Service base URL (LN address resolution)                                                               | `https://lightning.space/v1`              | none                                                          |
| `EXPO_PUBLIC_ETHERSCAN_API_KEY`                                   | Enables Etherscan V2 transaction feed for linked-wallet history; without it falls back to Blockscout / curated tokens | empty                                     | full (`test/services/etherscan.test.ts` exercises both paths) |
| `EXPO_PUBLIC_ETH_RPC_URL`                                         | Custom Ethereum RPC (Alchemy / Infura / keyed provider)                                                               | `https://ethereum-rpc.publicnode.com`     | none                                                          |
| `EXPO_PUBLIC_ARBITRUM_RPC_URL`                                    | Custom Arbitrum RPC                                                                                                   | `https://arbitrum-one-rpc.publicnode.com` | none                                                          |
| `EXPO_PUBLIC_POLYGON_RPC_URL`                                     | Custom Polygon RPC                                                                                                    | `https://polygon-bor-rpc.publicnode.com`  | none                                                          |
| `EXPO_PUBLIC_BASE_RPC_URL`                                        | Custom Base RPC                                                                                                       | `https://base-rpc.publicnode.com`         | none                                                          |
| `EXPO_PUBLIC_PLASMA_RPC_URL`                                      | Custom Plasma RPC                                                                                                     | `https://rpc.plasma.to`                   | none                                                          |
| `EXPO_PUBLIC_SEPOLIA_RPC_URL`                                     | Custom Sepolia (testnet) RPC                                                                                          | `https://sepolia.gateway.tenderly.co`     | none                                                          |
| `EXPO_PUBLIC_BTC_ELECTRUM_HOST` / `EXPO_PUBLIC_BTC_ELECTRUM_PORT` | Custom Electrum server for the BTC WDK provider (`protocol: 'tls'`)                                                  | `electrum.blockstream.info:50002` (TLS)   | partial (`test/services/chains.test.ts` asserts port 50002)   |
| `EXPO_PUBLIC_WDK_INDEXER_URL` / `EXPO_PUBLIC_WDK_INDEXER_API_KEY` | Reserved for future WDK indexer integration; not read by the app                                                      | unused                                    | none                                                          |

### Supported chains (via WDK bundle)

Production: Bitcoin on-chain, Spark / Lightning, Ethereum, Arbitrum,
Polygon, Base, Plasma. Testnet: Sepolia. Each EVM chain ships with an
ERC-4337 paymaster (Candide) so users can pay gas in USDT / USDC where
available. The active set lives in `wdk.config.js`; the worklet bundle
is regenerated by `npm run bundle:wdk` (also runs in `postinstall`).

## Tech Stack

| Area            | Choice                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------- |
| Framework       | React Native (Expo `~54`, New Architecture)                                                        |
| Routing         | Expo Router (file-based)                                                                           |
| Language        | TypeScript (strict)                                                                                |
| Wallet SDK      | [`@tetherto/wdk-react-native-core`](https://www.npmjs.com/package/@tetherto/wdk-react-native-core) |
| Hardware wallet | [`bitbox-api`](https://www.npmjs.com/package/bitbox-api) (WASM) + `react-native-ble-plx`           |
| State           | Zustand                                                                                            |
| Storage         | `react-native-mmkv` (fast KV), `expo-secure-store` (secrets)                                       |
| i18n            | `i18next` + `react-i18next`                                                                        |

## Requirements

- Node.js 22
- npm 10+
- Xcode 16 with the iOS 18 SDK (for iOS builds; deployment target iOS 18)
- Android Studio with Android API 36 installed (minimum SDK 34)
- CocoaPods (installed automatically by Expo prebuild)

## Quick Start

```bash
# install dependencies (patches and WDK worklet bundling run automatically)
npm ci --legacy-peer-deps

# run on iOS simulator
npm run ios

# run on Android emulator / device
npm run android

# Metro dev server only
npm start
```

The first iOS / Android run regenerates the native projects via `expo prebuild` if needed:

```bash
npm run prebuild
```

## Scripts

| Script                                  | Description                                            |
| --------------------------------------- | ------------------------------------------------------ |
| `npm run ios` / `npm run android`       | Build and launch on a simulator / emulator.            |
| `npm start`                             | Start the Expo dev server.                             |
| `npm run prebuild`                      | Regenerate `ios/` and `android/` from the Expo config. |
| `npm run typecheck`                     | TypeScript (`tsc --noEmit`).                           |
| `npm run lint` / `npm run lint:fix`     | ESLint.                                                |
| `npm run format` / `npm run format:fix` | Prettier.                                              |
| `npm run test`                          | Jest.                                                  |
| `npm run check`                         | `typecheck` + `lint` + `format` (run before pushing).  |
| `npm run bundle:bitbox`                 | Rebuild the bundled BitBox WASM module.                |

### Test coverage gates

Coverage is scoped to the logic surface (`collectCoverageFrom` in
`jest.config.js`: services, stores, feature services, hooks) — forcing line
coverage on JSX produces render tests, not safety. Screens and UI flows are
covered behaviourally instead (component tests, visual regression, Maestro).

Two gates run in CI on top of that scope (job `coverage-floor`):

- **Aggregate floor** — `.coverage-floor-lines` is the minimum overall scoped
  line coverage (ratchet: raise it in the same commit when coverage climbs;
  lowering needs the `coverage:lower-floor` label).
- **Per-file Tier-A floors** — `.coverage-floors.json` pins each
  security-critical file (key derivation, seed/wallet setup, signing, auth,
  secure storage, biometric, hardware-wallet bridge) to its own minimum (100).
  The aggregate floor alone would let one such file rot to zero behind a high
  mean; this catches that. Enforced by `scripts/check-coverage-file-floors.mjs`.

## Project Structure

```
app/                               # Expo Router screens (file-based routing)
  (onboarding)/                    # Welcome, create / restore, verify seed, PIN setup
  (pin)/                           # PIN unlock
  (auth)/                          # Authenticated area
    (tabs)/                        # Bottom tabs: Dashboard, Settings
    buy/ sell/ send/ receive/      # Wallet action flows
    hardware-connect/              # BitBox02 pairing (USB / BLE)
    kyc/                           # Multi-step KYC verification
    support/                       # Ticket system
    transaction-history/
src/
  components/                      # Shared UI components
  config/                          # Chain configs, environment
  hooks/                           # Custom React hooks
  i18n/                            # Localization (de, en)
  services/                        # Shared wallet, pricing, balance, and utility services
  features/
    dfx-backend/                   # DFX backend client + DTOs
    hardware-wallet/               # BitBox02 transport + provider
    passkey/                       # WebAuthn PRF wallet creation
  store/                           # Zustand stores
  theme/                           # Colors, typography
modules/                           # Native modules (Android USB-HID, etc.)
plugins/                           # Expo config plugins
patches/                           # patch-package patches
```

## Hardware Wallet (BitBox02)

The in-progress integration uses [`bitbox-api`](https://github.com/BitBoxSwiss/bitbox-api-rs) (WASM) for the protocol stack. Pairing and transport work is not complete, and transaction signing is not implemented in the app.

- **USB HID** — Android only (Apple does not allow third-party apps to talk to USB-HID devices).
- **BLE** — Android + iOS, for the BitBox02 Nova.

The intended model is view-only after pairing, with no hardware-wallet seed stored on the phone. Until pairing and signing are wired end to end, the feature remains disabled by default and must not be treated as transaction protection.

## Branch Workflow

- Every change goes on a **feature branch** with a **pull request against `develop`**. Do not push directly to `develop` or `main`.
- Always start from the latest `develop`:

  ```bash
  git checkout develop && git pull origin develop
  git checkout -b feat/your-feature   # or fix/..., docs/..., chore/...
  ```

- `develop` → `main` is handled by an automated release PR.

Before pushing, run:

```bash
npm run check
```

## Contributing

Issues and pull requests are welcome. Please:

1. Open an issue first for non-trivial changes.
2. Keep PRs focused — one feature / fix per PR.
3. Run `npm run check` and make sure tests pass.
4. Update `de.json` and `en.json` together when touching i18n.

## Security

Found a vulnerability? Please follow [`SECURITY.md`](./SECURITY.md) — do
not open a public issue. The threat model and security roadmap live under
[`docs/security/`](./docs/security/).

## License

[MIT](./LICENSE)
