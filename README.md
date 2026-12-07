# Cinder Wallet

A quick, disposable crypto wallet for Chrome. Create or restore a wallet in seconds, use it, close the browser, and it is gone.

![Popup](docs/screenshots/popup.png)

## What it is

Cinder is built for one job: a wallet you can make in a moment and throw away.

- Create or restore from a BIP39 phrase, 12 or 24 words.
- Addresses for BTC, ETH, Base, SOL, LTC and BNB from one phrase.
- Receive, send, and see on-chain history.
- Nothing that can unlock a wallet is written to disk. The phrase lives in memory for the session and is wiped when the browser closes.
- That means: write the phrase down. There is no recovery without it.



## Screenshots

![First run](docs/screenshots/first-run.png)
![Portfolio](docs/screenshots/portfolio.png)
![Side panel](docs/screenshots/side-panel.png)

## Requirements

- **Chrome only.** Built and tested on Chrome 121 and later. It is not supported on Firefox or Safari.
- **Works best in a clean browser profile with no other crypto wallet extensions.** Several wallets fight over `window.ethereum` and `window.solana`; other extensions will win, hide Cinder, or answer requests in its place.
- Side panel needs Chrome 116 or later.
- Chrome refuses to run an unsigned extension permanently. Load `dist` as an unpacked extension, or install a signed build.

## DeFi and swap sites tested

Cinder connects to third-party web3 apps. That works, but it is not what the wallet is optimised for, and support depends on how each site detects wallets.

| Site | Chain | How to connect |
| --- | --- | --- |
| deBridge | EVM and Solana | Browser wallet, on both chains |
| PancakeSwap | EVM | MetaMask, then EVM. Solana is not supported there |
| Uniswap | EVM and Solana | Detected automatically on both chains |
| 1inch | EVM and Solana | Detected automatically on both chains |
| defi.krystal | EVM | Select MetaMask|
| Curve | EVM | Detected automatically |
| THORChain | Solana and EVM | Select Phantom, then Solana, and deselect Bitcoin and Ethereum. For EVM, select MetaMask |
| SuperSwap | EVM | Detected automatically |
| Avant Protocol | EVM | Detected automatically |
| YieldBasis | EVM | Detected automatically |
| StakeStone | EVM | Select MetaMask|
| concrete.xyz | EVM and BNB Chain | Detected automatically |

Notes from testing those sites:

- Sites that only list MetaMask for Solana are using MetaMask's Solana Snap. That request never reaches Cinder, so there is nothing to connect.
- Sites that only offer WalletConnect for a chain cannot use an injected wallet at all.
- Detection is per chain. Connecting MetaMask for the EVM side says nothing about the Solana side.

## Build

```sh
npm install
npm run build
```

Then load `dist` in `chrome://extensions` with Developer mode on, via **Load unpacked**.

The build emits a single Chrome tree. There is no Firefox build.

## Security model

- The recovery phrase is never written to disk. Vaults, the device key and the wallet list live in `chrome.storage.session`, which is memory only.
- Closing the last browser window wipes every wallet. This is deliberate.
- Only the fiat currency preference is saved.
- The phrase is the only way back in. Anyone who has it owns the funds.

## Licence

See LICENSE in the repository root.