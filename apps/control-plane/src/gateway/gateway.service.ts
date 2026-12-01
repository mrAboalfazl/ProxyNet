import {
  Injectable,
  BadRequestException,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as https from 'https';
import * as http from 'http';
import { URL } from 'url';
import {
  NodeSelectorService,
  SelectedNode,
} from '../routing/node-selector.service';
import { UpstreamsService } from '../upstreams/upstreams.service';
import type { SelectedUpstreamCandidate } from '../upstreams/upstreams.types';

const BLOCKED_HOSTS = [
  /^localhost$/i,
  /^127\./,
  /^0\./,
  /^10\./,
  /^172\.(1[6-9]|2[0-9]|3[01])\./,
  /^192\.168\./,
  /^169\.254\./,
  /^::1$/,
  /^fc[0-9a-f]{2}:/i,
  /^fd[0-9a-f]{2}:/i,
  /^fe80:/i,
];

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_REQUEST_TIMEOUT_MS = 60_000;

export interface GatewayAttempt {
  nodeId?: number;
  tunnelId?: number;
  country?: string;
  ok: boolean;
  ms: number;
  error?: string;
}

export interface FetchResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  isBase64?: boolean;
  bytesIn: number;
  bytesOut: number;
  viaNodeId?: number;
  viaTunnelId?: number;
  viaCountry?: string;
  attempts?: GatewayAttempt[];
  redirectsFollowed?: number;
}

export interface FetchParams {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  isBase64?: boolean;
  responseEncoding?: 'utf8' | 'base64' | 'auto';
  followRedirects?: boolean;
  maxRedirects?: number;
  insecure?: boolean;
  timeoutMs?: number;
  failover?: boolean;
  maxAttempts?: number;
  country?: string | null;
  allowLocalFallback?: boolean;
  useUpstreams?: boolean;
  upstreamTunnelId?: number;
}

function isBinaryContentType(contentType?: string): boolean {
  if (!contentType) return false;
  const ct = contentType.toLowerCase().split(';')[0].trim();
  if (
    ct.startsWith('text/') ||
    ct === 'application/json' ||
    ct === 'application/javascript' ||
    ct === 'application/xml' ||
    ct === 'application/xhtml+xml' ||
    ct === 'application/x-yaml' ||
    ct === 'application/csv' ||
    ct === 'application/x-www-form-urlencoded' ||
    ct.endsWith('+json') ||
    ct.endsWith('+xml')
  ) {
    return false;
  }
  return true;
}

@Injectable()
export class GatewayService {
  private readonly logger = new Logger(GatewayService.name);

  constructor(
    private readonly nodeSelector: NodeSelectorService,
    @Optional() private readonly upstreams?: UpstreamsService,
  ) {}

  private isBlockedHost(hostname: string): boolean {
    return BLOCKED_HOSTS.some((re) => re.test(hostname));
  }

  private readonly failedUntil = new Map<number, number>();
  private readonly failureCooldownMs = 60_000;

  private isCoolingDown(nodeId: number): boolean {
    return (this.failedUntil.get(nodeId) ?? 0) > Date.now();
  }

  private markFailed(nodeId: number): void {
    this.failedUntil.set(nodeId, Date.now() + this.failureCooldownMs);
  }

  async listNodes(userId: bigint, country?: string | null) {
    const nodes = await this.nodeSelector.listAvailableNodes(userId, country);
    return { nodes, generatedAt: new Date().toISOString() };
  }

  async fetch(params: FetchParams & { userId?: bigint }): Promise<FetchResult> {
    if (params.userId === undefined) {
      return this.fetchLocal(params);
    }

    const preference = await this.nodeSelector.getPreference(params.userId);
    const overrideCountry = params.country?.trim().toUpperCase() || null;
    const effectiveMode = overrideCountry ? 'country' : preference.mode;
    const preferredCountry = overrideCountry ?? preference.preferredCountry;

    if (effectiveMode === 'local') {
      const result = await this.fetchLocal(params);
      return { ...result, attempts: [] };
    }

    const maxAttempts = Math.max(1, Math.min(params.maxAttempts ?? 3, 5));
    const failover = params.failover !== false;
    const requested = failover ? Math.min(maxAttempts * 2, 10) : 1;
    const attempts: GatewayAttempt[] = [];

    // Explicit upstream tunnel selection (e.g. a specific WireGuard/AmneziaWG tunnel).
    if (params.upstreamTunnelId && this.upstreams) {
      const explicitCandidates = await this.upstreams.selectCandidatesForUser(
        params.userId,
        {
          tunnelId: BigInt(params.upstreamTunnelId),
          limit: 1,
        },
      );
      if (!explicitCandidates.length) {
        throw new ServiceUnavailableException(
          'The selected upstream tunnel is unavailable or disabled',
        );
      }
      const candidate = explicitCandidates[0];
      const started = Date.now();
      try {
        const result = await this.fetchViaUpstream(candidate, params);
        this.upstreams
          .recordUsage(candidate.tunnelId, result.bytesIn, result.bytesOut)
          .catch(() => {});
        attempts.push({
          tunnelId: candidate.tunnelId,
          country: candidate.countryCode,
          ok: true,
          ms: Date.now() - started,
        });
        return {
          ...result,
          viaTunnelId: candidate.tunnelId,
          viaCountry: candidate.countryCode,
          attempts,
        };
      } catch (err) {
        this.upstreams.markFailed(candidate.tunnelId);
        attempts.push({
          tunnelId: candidate.tunnelId,
          country: candidate.countryCode,
          ok: false,
          ms: Date.now() - started,
          error: (err as Error).message,
        });
        throw new ServiceUnavailableException({
          error: 'upstream_tunnel_failed',
          message: (err as Error).message,
          attempts,
        });
      }
    }

    let nodes = await this.nodeSelector.selectCandidatesForUser(
      params.userId,
      {
        country: effectiveMode === 'country' ? preferredCountry : null,
        limit: requested,
      },
    );

    // Skip nodes that recently failed, but keep them as a last resort if all
    // candidates are cooling down.
    const fresh = nodes.filter((node) => !this.isCoolingDown(node.id));
    if (fresh.length) nodes = fresh;
    // In automatic mode prefer real remote relays over the co-located edge so
    // the panel's own IP is only used as a last resort.
    nodes.sort((a, b) => Number(a.isLocal) - Number(b.isLocal));
    nodes = nodes.slice(0, failover ? maxAttempts : 1);

    for (const node of nodes) {
      const started = Date.now();
      try {
        const result = node.isLocal
          ? await this.fetchLocal(params)
          : await this.fetchViaNode(node, params);
        attempts.push({
          nodeId: node.id,
          country: node.countryCode,
          ok: true,
          ms: Date.now() - started,
        });
        return {
          ...result,
          viaNodeId: node.id,
          viaCountry: node.countryCode,
          attempts,
        };
      } catch (err) {
        attempts.push({
          nodeId: node.id,
          country: node.countryCode,
          ok: false,
          ms: Date.now() - started,
          error: (err as Error).message,
        });
        this.markFailed(node.id);
        this.logger.warn(
          `gateway node ${node.id} (${node.label}) failed: ${(err as Error).message}`,
        );
        if (!failover) break;
      }
    }

    // Fail over to configured WireGuard / AmneziaWG / SOCKS5 upstream tunnels
    // when no healthy relay node is available or all relay nodes failed.
    if (this.upstreams && params.useUpstreams !== false) {
      const upstreamCandidates = await this.upstreams.selectCandidatesForUser(
        params.userId,
        {
          countries:
            effectiveMode === 'country' && preferredCountry
              ? [preferredCountry]
              : null,
          limit: failover ? maxAttempts : 1,
        },
      );
      for (const candidate of upstreamCandidates) {
        const started = Date.now();
        try {
          const result = await this.fetchViaUpstream(candidate, params);
          this.upstreams
            .recordUsage(candidate.tunnelId, result.bytesIn, result.bytesOut)
            .catch(() => {});
          attempts.push({
            tunnelId: candidate.tunnelId,
            country: candidate.countryCode,
            ok: true,
            ms: Date.now() - started,
          });
          return {
            ...result,
            viaTunnelId: candidate.tunnelId,
            viaCountry: candidate.countryCode,
            attempts,
          };
        } catch (err) {
          this.upstreams.markFailed(candidate.tunnelId);
          attempts.push({
            tunnelId: candidate.tunnelId,
            country: candidate.countryCode,
            ok: false,
            ms: Date.now() - started,
            error: (err as Error).message,
          });
          this.logger.warn(
            `gateway upstream tunnel ${candidate.tunnelId} (${candidate.label}) failed: ${(err as Error).message}`,
          );
          if (!failover) break;
        }
      }
    }

    // Explicit country choices must never silently fall back to the panel's IP.
    if (effectiveMode !== 'country' && params.allowLocalFallback) {
      const result = await this.fetchLocal(params);
      return { ...result, attempts };
    }

    if (effectiveMode === 'country') {
      throw new ServiceUnavailableException(
        `The selected ${preferredCountry ?? 'country'} relay is temporarily unavailable`,
      );
    }

    throw new ServiceUnavailableException({
      error: 'all_nodes_failed',
      message: 'No relay node or upstream tunnel could complete the request',
      attempts,
    });
  }

  private async fetchViaUpstream(
    candidate: SelectedUpstreamCandidate,
    params: FetchParams,
  ): Promise<FetchResult> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(params.url);
    } catch {
      throw new BadRequestException('Invalid URL');
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new BadRequestException('Only http:// and https:// URLs are allowed');
    }
    if (this.isBlockedHost(parsedUrl.hostname)) {
      throw new BadRequestException('Requests to private or loopback addresses are blocked');
    }

    const clientTimeout = Math.min(
      Math.max(params.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 1_000),
      MAX_REQUEST_TIMEOUT_MS,
    );
    const hopTimeoutMs = clientTimeout + 5_000;
    const method = (params.method ?? 'GET').toUpperCase();
    const bodyBuf =
      params.body && !['GET', 'HEAD'].includes(method)
        ? Buffer.from(params.body, params.isBase64 ? 'base64' : 'utf8')
        : undefined;
    const bytesOut = bodyBuf?.length ?? 0;

    const useHttps =
      process.env.TUNNEL_PROXY_TLS === 'true' && !candidate.isLocal;
    const lib = useHttps ? https : http;

    const engineHeaders: Record<string, string> = {
      'x-node-secret': candidate.proxySecret,
      'x-proxynet-tunnel-id': String(candidate.tunnelId),
      'x-proxynet-target-url': params.url,
      'x-proxynet-target-method': method,
      'x-proxynet-target-headers': JSON.stringify(params.headers ?? {}),
      'x-proxynet-insecure': params.insecure ? '1' : '0',
    };
    if (bodyBuf && bodyBuf.length > 0) {
      engineHeaders['content-length'] = String(bodyBuf.length);
    }

    return new Promise<FetchResult>((resolve, reject) => {
      const req = lib.request(
        {
          hostname: candidate.proxyHost,
          port: candidate.proxyPort,
          path: '/stream',
          method: 'POST',
          headers: engineHeaders,
          timeout: hopTimeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes <= MAX_RESPONSE_BYTES) {
              chunks.push(chunk);
            }
          });

          res.on('end', () => {
            const rawBuf = Buffer.concat(chunks);
            if (res.headers['x-proxynet-engine-error'] === '1') {
              const detail =
                rawBuf.toString('utf8').slice(0, 250) ||
                `upstream engine HTTP ${res.statusCode}`;
              reject(new Error(detail));
              return;
            }

            const respHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined || k.toLowerCase().startsWith('x-proxynet-engine-')) {
                continue;
              }
              respHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
            }

            const encoding = params.responseEncoding ?? 'auto';
            const asBase64 =
              encoding === 'base64' ||
              (encoding === 'auto' && isBinaryContentType(respHeaders['content-type']));

            resolve({
              status: res.statusCode ?? 502,
              headers: respHeaders,
              body: asBase64 ? rawBuf.toString('base64') : rawBuf.toString('utf8'),
              isBase64: asBase64,
              bytesIn: totalBytes,
              bytesOut,
              redirectsFollowed: 0,
            });
          });

          res.on('error', reject);
        },
      );

      req.on('error', reject);
      req.on('timeout', () =>
        req.destroy(
          new Error(`upstream tunnel timed out after ${hopTimeoutMs}ms`),
        ),
      );
      if (bodyBuf && bodyBuf.length > 0) {
        req.write(bodyBuf);
      }
      req.end();
    });
  }

  private async fetchViaNode(
    node: SelectedNode,
    params: FetchParams,
  ): Promise<FetchResult> {
    const clientTimeout = Math.min(
      Math.max(params.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 1_000),
      MAX_REQUEST_TIMEOUT_MS,
    );
    const hopTimeoutMs = clientTimeout + 5_000;

    const payload = Buffer.from(
      JSON.stringify({
        url: params.url,
        method: params.method,
        headers: params.headers,
        body: params.body,
        isBase64: params.isBase64,
        responseEncoding: params.responseEncoding,
        followRedirects: params.followRedirects,
        maxRedirects: params.maxRedirects,
        insecure: params.insecure,
        timeoutMs: clientTimeout,
      }),
      'utf8',
    );

    return new Promise<FetchResult>((resolve, reject) => {
      const req = http.request(
        {
          hostname: node.host,
          port: node.relayPort,
          path: '/fetch',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(payload.length),
            'X-Node-Secret': node.relaySecret,
          },
          timeout: hopTimeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode !== 200) {
              reject(
                new Error(
                  `node relay returned HTTP ${res.statusCode}: ${raw.slice(0, 200)}`,
                ),
              );
              return;
            }
            try {
              const parsed = JSON.parse(raw) as FetchResult;
              resolve(parsed);
            } catch {
              reject(new Error('node relay returned invalid JSON'));
            }
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.on('timeout', () =>
        req.destroy(
          new Error(`node relay timed out after ${hopTimeoutMs}ms`),
        ),
      );
      req.write(payload);
      req.end();
    });
  }

  private async fetchLocal(params: FetchParams): Promise<FetchResult> {
    const shouldFollowRedirects = params.followRedirects !== false;
    const maxRedirects = Math.min(Math.max(params.maxRedirects ?? 5, 0), 10);
    const effectiveTimeoutMs = Math.min(
      Math.max(params.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 1_000),
      MAX_REQUEST_TIMEOUT_MS,
    );

    let currentUrl = params.url;
    let currentMethod = (params.method ?? 'GET').toUpperCase();
    let currentBodyStr = params.body;
    let currentIsBase64 = params.isBase64;
    let redirectsCount = 0;
    let totalBytesIn = 0;
    let totalBytesOut = 0;

    while (true) {
      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch {
        throw new BadRequestException(`Invalid URL: ${currentUrl}`);
      }

      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new BadRequestException('Only http and https URLs are supported');
      }
      if (this.isBlockedHost(parsed.hostname)) {
        throw new BadRequestException(
          'Requests to private/internal addresses are not allowed',
        );
      }

      let requestBody: Buffer | undefined;
      if (currentBodyStr) {
        requestBody = currentIsBase64
          ? Buffer.from(currentBodyStr, 'base64')
          : Buffer.from(currentBodyStr, 'utf8');
      }
      const bytesOut = requestBody?.length ?? 0;
      totalBytesOut += bytesOut;

      const safeHeaders: Record<string, string> = {
        'User-Agent': 'ProxyNet-Gateway/1.0',
      };

      for (const [k, v] of Object.entries(params.headers ?? {})) {
        const lower = k.toLowerCase();
        // Drop hop-by-hop headers and proxy-authorization.
        // Crucially, KEEP 'authorization' so target upstream APIs succeed!
        if (
          [
            'host',
            'connection',
            'content-length',
            'transfer-encoding',
            'proxy-authorization',
            'keep-alive',
            'upgrade',
          ].includes(lower)
        ) {
          continue;
        }
        safeHeaders[k] = v;
      }
      if (requestBody) {
        safeHeaders['Content-Length'] = String(requestBody.length);
      }

      const singleHopResult = await this.executeSingleHttp({
        parsed,
        method: currentMethod,
        headers: safeHeaders,
        body: requestBody,
        timeoutMs: effectiveTimeoutMs,
        insecure: params.insecure,
        responseEncoding: params.responseEncoding,
      });

      totalBytesIn += singleHopResult.bytesIn;

      // Handle redirect
      const isRedirect = [301, 302, 303, 307, 308].includes(singleHopResult.status);
      const location = singleHopResult.headers['location'];
      if (shouldFollowRedirects && isRedirect && location && redirectsCount < maxRedirects) {
        redirectsCount++;
        currentUrl = new URL(location, currentUrl).toString();

        // 303 See Other: Always switch to GET and drop body
        if (singleHopResult.status === 303) {
          currentMethod = 'GET';
          currentBodyStr = undefined;
          currentIsBase64 = false;
        } else if (
          (singleHopResult.status === 301 || singleHopResult.status === 302) &&
          currentMethod === 'POST'
        ) {
          // Standard browser & curl behavior: 301/302 POST redirects switch to GET
          currentMethod = 'GET';
          currentBodyStr = undefined;
          currentIsBase64 = false;
        }
        continue;
      }

      return {
        ...singleHopResult,
        bytesIn: totalBytesIn,
        bytesOut: totalBytesOut,
        redirectsFollowed: redirectsCount,
      };
    }
  }

  private executeSingleHttp(options: {
    parsed: URL;
    method: string;
    headers: Record<string, string>;
    body?: Buffer;
    timeoutMs: number;
    insecure?: boolean;
    responseEncoding?: 'utf8' | 'base64' | 'auto';
  }): Promise<{
    status: number;
    headers: Record<string, string>;
    body: string;
    isBase64: boolean;
    bytesIn: number;
  }> {
    return new Promise((resolve, reject) => {
      const isHttps = options.parsed.protocol === 'https:';
      const lib = isHttps ? https : http;
      const defaultPort = isHttps ? 443 : 80;

      const reqOptions: https.RequestOptions = {
        hostname: options.parsed.hostname,
        port: options.parsed.port ? parseInt(options.parsed.port, 10) : defaultPort,
        path: options.parsed.pathname + options.parsed.search,
        method: options.method,
        headers: options.headers,
        timeout: options.timeoutMs,
      };

      if (isHttps && options.insecure) {
        reqOptions.rejectUnauthorized = false;
      }

      const req = lib.request(reqOptions, (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            req.destroy(
              new Error(`Response exceeds ${MAX_RESPONSE_BYTES} byte limit`),
            );
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const outHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') outHeaders[k] = v;
            else if (Array.isArray(v)) outHeaders[k] = v.join(', ');
          }

          const contentType = outHeaders['content-type'];
          const shouldBase64 =
            options.responseEncoding === 'base64' ||
            (options.responseEncoding !== 'utf8' && isBinaryContentType(contentType));

          resolve({
            status: res.statusCode ?? 200,
            headers: outHeaders,
            body: shouldBase64 ? buffer.toString('base64') : buffer.toString('utf8'),
            isBase64: shouldBase64,
            bytesIn: totalBytes,
          });
        });

        res.on('error', reject);
      });

      req.on('error', reject);
      req.on('timeout', () =>
        req.destroy(
          new Error(`Request timed out after ${options.timeoutMs}ms`),
        ),
      );

      if (options.body) req.write(options.body);
      req.end();
    });
  }
}
