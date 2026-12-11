import { UpstreamsService } from './upstreams.service';
import type { PrismaService } from '../prisma/prisma.service';

jest.mock('../nodes/node-access', () => ({
  planCountryWhere: jest.fn().mockResolvedValue({}),
}));

function makeTunnelRow(overrides: {
  id: number;
  label: string;
  countryCode: string;
  latencyMs: number | null;
  status?: 'healthy' | 'degraded' | 'pending';
  priority?: number;
}) {
  return {
    id: BigInt(overrides.id),
    label: overrides.label,
    protocol: 'wireguard' as const,
    countryCode: overrides.countryCode,
    status: overrides.status ?? 'healthy',
    priority: overrides.priority ?? 100,
    latencyMs: overrides.latencyMs,
    hostNodeId: null,
    hostNode: null,
  };
}

describe('UpstreamsService — Smart Quality/Speed Routing', () => {
  const prevSecret = process.env.LOCAL_TUNNEL_PROXY_SECRET;
  const prevHost = process.env.LOCAL_TUNNEL_PROXY_HOST;

  beforeAll(() => {
    process.env.LOCAL_TUNNEL_PROXY_SECRET = 'test-secret';
    process.env.LOCAL_TUNNEL_PROXY_HOST = '127.0.0.1';
  });

  afterAll(() => {
    if (prevSecret === undefined) delete process.env.LOCAL_TUNNEL_PROXY_SECRET;
    else process.env.LOCAL_TUNNEL_PROXY_SECRET = prevSecret;
    if (prevHost === undefined) delete process.env.LOCAL_TUNNEL_PROXY_HOST;
    else process.env.LOCAL_TUNNEL_PROXY_HOST = prevHost;
  });

  function createService(rows: ReturnType<typeof makeTunnelRow>[]) {
    const prisma = {
      upstreamTunnel: {
        findMany: jest.fn().mockResolvedValue(rows),
      },
    } as unknown as PrismaService;
    return new UpstreamsService(prisma);
  }

  it('sorts auto candidates by speed and restricts round-robin to the fast tier', async () => {
    const service = createService([
      makeTunnelRow({ id: 1, label: 'NL Slow', countryCode: 'NL', latencyMs: 428 }),
      makeTunnelRow({ id: 4, label: 'DE Fast 1', countryCode: 'DE', latencyMs: 160 }),
      makeTunnelRow({ id: 9, label: 'DE Fast 2', countryCode: 'DE', latencyMs: 185 }),
      makeTunnelRow({ id: 7, label: 'US Very Slow', countryCode: 'US', latencyMs: 958 }),
      makeTunnelRow({ id: 25, label: 'Broken Slow', countryCode: 'TR', latencyMs: 2278 }),
    ]);

    const firstPick = await service.selectCandidatesForUser(BigInt(1), { limit: 5 });
    const secondPick = await service.selectCandidatesForUser(BigInt(1), { limit: 5 });
    const thirdPick = await service.selectCandidatesForUser(BigInt(1), { limit: 5 });

    // Primary picks rotate ONLY between the two fast DE tunnels (160ms & 185ms)
    expect([firstPick[0].tunnelId, secondPick[0].tunnelId]).toEqual([4, 9]);
    expect(thirdPick[0].tunnelId).toBe(4);

    // Slow tunnels remain ordered by speed as failover candidates after the fast tier
    expect(firstPick.slice(2).map((c) => c.tunnelId)).toEqual([1, 7, 25]);
    expect(secondPick.slice(2).map((c) => c.tunnelId)).toEqual([1, 7, 25]);
  });

  it('dynamically demotes a tunnel when live TTFB degrades or failures occur', async () => {
    const service = createService([
      makeTunnelRow({ id: 4, label: 'DE Fast 1', countryCode: 'DE', latencyMs: 160 }),
      makeTunnelRow({ id: 9, label: 'DE Fast 2', countryCode: 'DE', latencyMs: 180 }),
    ]);

    // Tunnel 4 suddenly slows down to 1200ms in live traffic
    service.recordSuccess(4, 1200);
    service.recordSuccess(4, 1200);
    service.recordSuccess(9, 175);

    const pick = await service.selectCandidatesForUser(BigInt(1), { limit: 2 });
    expect(pick[0].tunnelId).toBe(9);
    expect(pick[1].tunnelId).toBe(4);

    // Now tunnel 9 fails — it enters cooldown and tunnel 4 takes over
    service.markFailed(9);
    const failoverPick = await service.selectCandidatesForUser(BigInt(1), { limit: 2 });
    expect(failoverPick[0].tunnelId).toBe(4);
  });
});
