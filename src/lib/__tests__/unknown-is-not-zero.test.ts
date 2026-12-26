import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as getComplete } from '@/app/api/vault/v2/[address]/complete/route';
import { GET as getPositions } from '@/app/api/user/morpho-positions/route';
import { clearMorphoRestCache } from '@/lib/morpho-rest';

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const VAULT = '0x89712980Cb434eF5aE4AB29349419eb976B0b496';
const EXTERNAL = '0x1111111111111111111111111111111111111111';
const USER = '0x2222222222222222222222222222222222222222';
const vault = (address: string) => ({
  address,
  name: 'V',
  symbol: 'v',
  asset: { address: USDC, decimals: 6, symbol: 'USDC', name: 'USD Coin' },
});

/** Serves `route(path)`; undefined is a 404. */
function serve(route: (path: string) => unknown) {
  vi.stubGlobal('fetch', async (input: string) => {
    const data = route(new URL(input).pathname);
    return new Response(JSON.stringify({ data }), { status: data === undefined ? 404 : 200 });
  });
}

describe('a failed or missing read never shows as 0', () => {
  beforeEach(() => clearMorphoRestCache());
  afterEach(() => vi.unstubAllGlobals());

  it('vault liquidity: fails when a funded market cannot be read', async () => {
    serve((path) => {
      if (path.endsWith('/allocations')) {
        return {
          allocations: [
            { adapter_address: '0xa', adapter_kind: 'morpho_market_v1_v2', caps: [{ cap_type: 'market_v1', market_id: '0xm', absolute_cap: '9', allocated_assets: '5', expected_supply_assets: '5' }] },
          ],
          unscoped_caps: [],
        };
      }
      if (path.includes('/blue/')) return undefined;
      if (path.endsWith('/state')) return { total_assets: '5', total_supply: '5', withdrawable_assets: '1', idle_assets: '0', share_price_ray: '1' };
      if (path.endsWith('/price')) return { price: 1 };
      if (path.endsWith('/sentinels') || path.endsWith('/allocators')) return [];
      if (path.includes('/apy')) return { apy: 0.04 };
      return vault(VAULT);
    });
    const res = await getComplete(new NextRequest(`http://x/api?chainId=8453`), { params: Promise.resolve({ address: VAULT }) });
    expect(res.status).toBe(503);
  });

  it("external position: uses the row's amount when the vault state has no supply yet", async () => {
    serve((path) => {
      if (path.includes('/users/') && path.endsWith('/positions')) {
        return [{ vault_address: EXTERNAL, shares: '1000000000000000000', assets: '7000000' }];
      }
      if (path.endsWith('/state')) return { total_assets: '0', total_supply: '0' };
      if (path.endsWith('/price')) return { price: 1 };
      if (path.endsWith('/performance')) return undefined;
      return vault(EXTERNAL);
    });
    const res = await getPositions(new NextRequest(`http://x/api?address=${USER}&chainId=8453`));
    const { positions } = await res.json();
    expect(positions[0].assets).toBe('7000000');
  });
});
