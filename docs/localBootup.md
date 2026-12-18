<!-- API Server -->
set -a; source .env.local; set +a
PORT=3001 pnpm --filter @workspace/api-server run dev
<!-- Frontend -->
set -a; source .env.local; set +a
PORT=5173 BASE_PATH=/ pnpm --filter @workspace/zilka-kotab run dev


<!-- Ai Cost Reporting -->
Report: pnpm report:ai-usage writes four CSVs to reports/ai-usage/, which git ignores. It ran on your local database and found 0 calls, as expected. Dollar columns stay blank until you fill in ai-prices.ts.