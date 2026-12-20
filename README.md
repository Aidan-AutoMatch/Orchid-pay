# Orchid

A test version of a payment app: send dollars to a person or by link, with Face ID, a fingerprint or a screen lock, and no gas to buy.

**It uses play money on a test network (Base Sepolia). The money has no real value, nothing here is for sale, and no coin or investment is offered. The code has not been audited. Do not use it with real money.**

Live test app: https://orchidpay.app

## What is inside

- `contracts/`: passkey wallets (ERC-4337), gas sponsorship, payment links, shop checkout and a test dollar.
- `frontend/`: the web app (Next.js).
- `test/`, `scripts/`: tests and deploy scripts.

The repository also holds code from an earlier experiment with its own token (staking, governance, rewards). The live app does not use it.

## Run it locally

```bash
npm install
npm test
```

Then, in one terminal:

```bash
npm run node
```

In a second terminal:

```bash
npm run deploy:local
cd frontend
npm install
npm run dev
```

Open http://localhost:3000.

## Stress test

Run each of these, the first and fourth in their own terminals:

```bash
npx hardhat node --port 8546
LOCAL_NODE_URL=http://127.0.0.1:8546 npx hardhat run scripts/deploy-local.ts --network localhost
npm run build --prefix frontend
TRUSTED_PROXY_COUNT=1 npm start --prefix frontend
node scripts/stress.js 100 5
```

## License

No license is granted. All rights reserved.
