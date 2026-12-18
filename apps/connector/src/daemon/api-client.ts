import { z } from 'zod';
import {
  ApprovalRecordSchema,
  CURRENT_PROTOCOL_VERSION,
  ConnectorHeartbeatResponseSchema,
  ConnectorRegisterResponseSchema,
  JobEventBatchResponseSchema,
  LeaseJobsResponseSchema,
  MemorySchema,
  MemorySearchResultSchema,
  MemoryStaleCheckResponseSchema,
  MemorySyncResponseSchema,
  PostAgentReplyResponseSchema,
  RenewJobLeaseResponseSchema,
  ResolveProjectResponseSchema,
  ServerInfoResponseSchema,
  SkillBlobBatchResponseSchema,
  SkillBlobCheckResponseSchema,
  SkillBlobUploadResponseSchema,
  SkillBundlePayloadSchema,
  SkillContentPayloadSchema,
  SkillManifestResponseSchema,
  SkillSigningKeysResponseSchema,
  SkillVersionConflictResponseSchema,
  TBOAT_FEATURES,
  UpsertMemoryResultSchema,
  buildServerEndpoint,
  evaluateAllFeatures,
  evaluateFeatureAccess,
  getMissingServerCapabilities,
  hasAllServerCapabilities,
  hasServerCapability,
  normalizeServerBaseUrl,
  type ApprovalRecord,
  type CompleteJobRequest,
  type ConnectorHeartbeatRequest,
  type ConnectorHeartbeatResponse,
  type ConnectorRegisterRequest,
  type ConnectorRegisterResponse,
  type ConnectorUsageReport,
  type EnterpriseConnectionState,
  type FailJobRequest,
  type FeatureAccessContext,
  type FeatureAccessResult,
  type FeatureRequirement,
  type JobEventBatchRequest,
  type JobEventBatchResponse,
  type LeaseJobsRequest,
  type LeaseJobsResponse,
  type Memory,
  type MemoryListQuery,
  type MemorySearchQueryInput,
  type MemorySearchResult,
  type MemoryStaleCheckRequest,
  type MemoryStaleCheckResponse,
  type MemorySyncQuery,
  type MemorySyncResponse,
  type PostAgentReplyRequest,
  type PostAgentReplyResponse,
  type RenewJobLeaseRequest,
  type RenewJobLeaseResponse,
  type ResolveProjectRequest,
  type ResolveProjectResponse,
  type ServerInfoResponse,
  type SkillBlobBatchResponse,
  type SkillBlobCheckResponse,
  type SkillBlobUploadResponse,
  type SkillBundlePayload,
  type SkillContentPayload,
  type SkillDraftSubmitPayload,
  type SkillManifestResponse,
  type SkillSigningKeysResponse,
  type SkillVersionConflictResponse,
  type TboatFeatureId,
  type UpsertMemoryRequestInput,
  type UpsertMemoryResult,
} from '@tboat/protocol';
import { CONNECTOR_VERSION } from './config.js';
import type { SkillSyncApiClient } from '../sync/skill-sync.js';

export {
  TBOAT_FEATURES,
  evaluateAllFeatures,
  evaluateFeatureAccess,
  getMissingServerCapabilities,
  hasAllServerCapabilities,
  hasServerCapability,
  type EnterpriseConnectionState,
  type FeatureAccessContext,
  type FeatureAccessResult,
  type FeatureRequirement,
  type TboatFeatureId,
};

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000;
export const DEFAULT_API_TIMEOUT_MS = 15_000;

export interface ConnectorApiClientOptions {
  requestTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  discoveryTimeoutMs?: number;
}

export interface ServerDiscoveryResult {
  connectionState: EnterpriseConnectionState;
  serverInfo: ServerInfoResponse | null;
  legacy: boolean;
  error: string | null;
  transient: boolean;
  authRejected: boolean;
}

export type SubmitSkillDraftResult =
  | {
      conflict: false;
      data: Record<string, unknown>;
    }
  | {
      conflict: true;
      status: 409;
      conflictBody: SkillVersionConflictResponse;
    };

export class ConnectorApiError extends Error {
  public readonly status: number;
  public readonly body: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'ConnectorApiError';
    this.status = status;
    this.body = body;
  }
}

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
]);

function extractErrorCode(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const rec = current as { code?: unknown; cause?: unknown };
    if (typeof rec.code === 'string' && rec.code.trim()) {
      return rec.code.trim();
    }
    current = rec.cause;
  }
  return null;
}

export function isAuthRejectionError(err: unknown): err is ConnectorApiError {
  return (
    err instanceof ConnectorApiError &&
    (err.status === 401 || err.status === 403)
  );
}

export function isTransientServerError(err: unknown): boolean {
  if (err instanceof ConnectorApiError) {
    return err.status >= 500 || err.status === 408 || err.status === 429;
  }
  if (!(err instanceof Error)) {
    return false;
  }
  if (err.name === 'AbortError' || err.name === 'TimeoutError') {
    return true;
  }
  const code = extractErrorCode(err);
  if (code && TRANSIENT_NETWORK_ERROR_CODES.has(code)) {
    return true;
  }
  if (err instanceof TypeError) {
    return true;
  }
  const msg = err.message.toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up') ||
    msg.includes('network')
  );
}

export function formatConnectorError(err: unknown): string {
  if (err instanceof ConnectorApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    const code = extractErrorCode(err);
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return err.message || 'Request timed out';
    }
    if (code && !err.message.includes(code)) {
      return `${err.message} (${code})`;
    }
    return err.message;
  }
  return String(err);
}

async function withRequestTimeout<T>(
  timeoutMs: number | undefined,
  outerSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onOuterAbort = () => {
    controller.abort(outerSignal?.reason);
  };
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  let timer: NodeJS.Timeout | null = null;
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
      timeoutErr.name = 'TimeoutError';
      controller.abort(timeoutErr);
    }, timeoutMs);
  }
  try {
    return await fn(controller.signal);
  } finally {
    if (timer) clearTimeout(timer);
    if (outerSignal) {
      outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }
}

function normalizeServerUrl(serverUrl: string): string {
  return normalizeServerBaseUrl(serverUrl).baseUrl;
}

function protocolHeaders(): Record<string, string> {
  return {
    'X-TBoat-Protocol-Version': String(CURRENT_PROTOCOL_VERSION),
    'X-TBoat-Client-Version': CONNECTOR_VERSION,
  };
}

async function parseResponseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function extractErrorMessage(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null) {
    const rec = body as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message;
    }
    if (typeof rec.error === 'string' && rec.error.trim()) {
      return rec.error;
    }
  }
  if (typeof body === 'string' && body.trim()) {
    return body.slice(0, 300);
  }
  return fallback;
}

export class ConnectorApiClient implements SkillSyncApiClient {
  private readonly baseUrl: string;
  private readonly nodeToken: string;
  private readonly requestTimeoutMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly discoveryTimeoutMs: number;

  constructor(
    serverUrl: string,
    nodeToken: string,
    options: ConnectorApiClientOptions = {},
  ) {
    this.baseUrl = normalizeServerUrl(serverUrl);
    this.nodeToken = nodeToken;
    this.requestTimeoutMs =
      options.requestTimeoutMs !== undefined && options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : DEFAULT_API_TIMEOUT_MS;
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs !== undefined && options.heartbeatTimeoutMs > 0
        ? options.heartbeatTimeoutMs
        : DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.discoveryTimeoutMs =
      options.discoveryTimeoutMs !== undefined && options.discoveryTimeoutMs > 0
        ? options.discoveryTimeoutMs
        : DEFAULT_DISCOVERY_TIMEOUT_MS;
  }

  public static hasServerCapability(
    serverInfo: ServerInfoResponse | null | undefined,
    capability: string,
  ): boolean {
    return hasServerCapability(serverInfo, capability);
  }

  public static hasAllServerCapabilities(
    serverInfo: ServerInfoResponse | null | undefined,
    capabilities: readonly string[],
  ): boolean {
    return hasAllServerCapabilities(serverInfo, capabilities);
  }

  public static evaluateFeature(
    featureOrId: TboatFeatureId | FeatureRequirement,
    context: FeatureAccessContext,
  ): FeatureAccessResult {
    return evaluateFeatureAccess(featureOrId, context);
  }

  private static async probeLegacyTboatHealth(
    baseUrl: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<boolean> {
    try {
      const healthUrl = buildServerEndpoint(baseUrl, '/api/v1/health');
      return await withRequestTimeout(
        options?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
        options?.signal,
        async (signal) => {
          const res = await fetch(healthUrl, {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              ...protocolHeaders(),
            },
            signal,
          });
          if (!res.ok) return false;
          const body = await parseResponseBody(res);
          return (
            typeof body === 'object' &&
            body !== null &&
            (body as Record<string, unknown>).ok === true &&
            (body as Record<string, unknown>).service === 'tboat-server'
          );
        },
      );
    } catch {
      return false;
    }
  }

  public static async fetchServerInfo(
    serverUrl: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ServerInfoResponse | null> {
    const baseUrl = normalizeServerUrl(serverUrl);
    const url = buildServerEndpoint(baseUrl, '/api/v1/server-info');
    const timeoutMs = options?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const { res, body } = await withRequestTimeout(
      timeoutMs,
      options?.signal,
      async (signal) => {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...protocolHeaders(),
          },
          signal,
        });
        const parsedBody = await parseResponseBody(response);
        return { res: response, body: parsedBody };
      },
    );

    const errorCode =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>).error
        : undefined;

    if (res.status === 404 && errorCode !== 'tenant_not_found') {
      // Only treat as legacy v1 server if /api/v1/health confirms service === 'tboat-server'
      if (await ConnectorApiClient.probeLegacyTboatHealth(baseUrl, options)) {
        return null;
      }
      throw new ConnectorApiError(
        'The target URL is not a TBoat server (/api/v1/health check failed).',
        res.status,
        { error: 'not_tboat_server' },
      );
    }

    if (!res.ok) {
      throw new ConnectorApiError(
        `Server discovery failed (${res.status}): ${extractErrorMessage(body, res.statusText)}`,
        res.status,
        body,
      );
    }

    const parsed = ServerInfoResponseSchema.safeParse(body);
    if (parsed.success) {
      return parsed.data;
    }
    if (await ConnectorApiClient.probeLegacyTboatHealth(baseUrl, options)) {
      return null;
    }
    throw new ConnectorApiError(
      'The target URL returned an unexpected response and is not a TBoat server.',
      res.status,
      { error: 'not_tboat_server' },
    );
  }

  /**
   * Fail-soft discovery helper that degrades cleanly on transient network/5xx/timeout outages
   * while distinguishing explicit 401/403 authorization rejections.
   */
  public static async discoverServer(
    serverUrl: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ServerDiscoveryResult> {
    try {
      const serverInfo = await ConnectorApiClient.fetchServerInfo(serverUrl, options);
      return {
        connectionState: 'online',
        serverInfo,
        legacy: serverInfo === null,
        error: null,
        transient: false,
        authRejected: false,
      };
    } catch (err) {
      if (isAuthRejectionError(err)) {
        return {
          connectionState: 'auth_revoked',
          serverInfo: null,
          legacy: false,
          error: formatConnectorError(err),
          transient: false,
          authRejected: true,
        };
      }
      return {
        connectionState: 'offline',
        serverInfo: null,
        legacy: false,
        error: formatConnectorError(err),
        transient: isTransientServerError(err),
        authRejected: false,
      };
    }
  }

  public async fetchServerInfo(
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ServerInfoResponse | null> {
    return ConnectorApiClient.fetchServerInfo(this.baseUrl, {
      timeoutMs: options?.timeoutMs ?? this.discoveryTimeoutMs,
      signal: options?.signal,
    });
  }

  public async discoverServer(
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ServerDiscoveryResult> {
    return ConnectorApiClient.discoverServer(this.baseUrl, {
      timeoutMs: options?.timeoutMs ?? this.discoveryTimeoutMs,
      signal: options?.signal,
    });
  }

  public static async register(
    serverUrl: string,
    payload: ConnectorRegisterRequest,
  ): Promise<ConnectorRegisterResponse> {
    const url = buildServerEndpoint(normalizeServerUrl(serverUrl), '/api/v1/connector/register');
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...protocolHeaders(),
      },
      body: JSON.stringify(payload),
    });

    const body = await parseResponseBody(res);
    if (!res.ok) {
      throw new ConnectorApiError(
        `Registration failed (${res.status}): ${extractErrorMessage(body, res.statusText)}`,
        res.status,
        body,
      );
    }

    return ConnectorRegisterResponseSchema.parse(body);
  }

  private async requestJson(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    endpoint: string,
    payload?: unknown,
    options?: { allowStatuses?: number[]; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ status: number; body: unknown }> {
    const url = buildServerEndpoint(this.baseUrl, endpoint);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.nodeToken}`,
      Accept: 'application/json',
      ...protocolHeaders(),
    };
    const baseInit: RequestInit = {
      method,
      headers,
    };

    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      baseInit.body = JSON.stringify(payload);
    }

    const { res, body } = await withRequestTimeout(
      options?.timeoutMs ?? this.requestTimeoutMs,
      options?.signal,
      async (signal) => {
        const response = await fetch(url, { ...baseInit, signal });
        const parsedBody = await parseResponseBody(response);
        return { res: response, body: parsedBody };
      },
    );

    if (!res.ok && !options?.allowStatuses?.includes(res.status)) {
      throw new ConnectorApiError(
        `${method} ${endpoint} failed (${res.status}): ${extractErrorMessage(body, res.statusText)}`,
        res.status,
        body,
      );
    }

    return { status: res.status, body };
  }

  public async heartbeat(
    payload: ConnectorHeartbeatRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ConnectorHeartbeatResponse> {
    const { body } = await this.requestJson(
      'POST',
      '/api/v1/connector/heartbeat',
      payload,
      {
        timeoutMs: options?.timeoutMs ?? this.heartbeatTimeoutMs,
        signal: options?.signal,
      },
    );
    return ConnectorHeartbeatResponseSchema.parse(body);
  }

  public async leaseJobs(
    payload: Partial<LeaseJobsRequest> = {},
  ): Promise<LeaseJobsResponse> {
    const { body } = await this.requestJson(
      'POST',
      '/api/v1/connector/jobs/lease',
      {
        maxJobs: payload.maxJobs ?? 1,
        leaseDurationSeconds: payload.leaseDurationSeconds ?? 60,
        ...(payload.jobTypes ? { jobTypes: payload.jobTypes } : {}),
      },
    );
    return LeaseJobsResponseSchema.parse(body);
  }

  public async renewJobLease(
    jobId: string,
    payload: RenewJobLeaseRequest,
  ): Promise<RenewJobLeaseResponse> {
    const { body } = await this.requestJson(
      'POST',
      `/api/v1/connector/jobs/${encodeURIComponent(jobId)}/renew`,
      payload,
    );
    return RenewJobLeaseResponseSchema.parse(body);
  }

  public async postJobEvents(
    jobId: string,
    payload: JobEventBatchRequest,
  ): Promise<JobEventBatchResponse> {
    const { body } = await this.requestJson(
      'POST',
      `/api/v1/connector/jobs/${encodeURIComponent(jobId)}/events`,
      payload,
    );
    return JobEventBatchResponseSchema.parse(body);
  }

  public async postUsage(report: ConnectorUsageReport): Promise<void> {
    await this.requestJson('POST', '/api/v1/connector/usage', report, {
      signal: AbortSignal.timeout(3000),
    });
  }

  public async completeJob(
    jobId: string,
    payload: CompleteJobRequest,
  ): Promise<void> {
    await this.requestJson(
      'POST',
      `/api/v1/connector/jobs/${encodeURIComponent(jobId)}/complete`,
      payload,
    );
  }

  public async failJob(jobId: string, payload: FailJobRequest): Promise<void> {
    await this.requestJson(
      'POST',
      `/api/v1/connector/jobs/${encodeURIComponent(jobId)}/fail`,
      payload,
    );
  }

  public async getApprovalStatus(
    jobId: string,
    approvalId: string,
  ): Promise<ApprovalRecord> {
    const { body } = await this.requestJson(
      'GET',
      `/api/v1/connector/jobs/${encodeURIComponent(jobId)}/approvals/${encodeURIComponent(approvalId)}`,
    );
    return ApprovalRecordSchema.parse(body);
  }

  public async getSkillsManifest(): Promise<SkillManifestResponse> {
    const { body } = await this.requestJson(
      'GET',
      '/api/v1/connector/skills/manifest',
    );
    return SkillManifestResponseSchema.parse(body);
  }

  public async getSkillContent(skillId: string): Promise<SkillContentPayload> {
    const { body } = await this.requestJson(
      'GET',
      `/api/v1/connector/skills/${encodeURIComponent(skillId)}/content`,
    );
    return SkillContentPayloadSchema.parse(body);
  }

  public async getSkillSigningKeys(): Promise<SkillSigningKeysResponse> {
    const { body } = await this.requestJson(
      'GET',
      '/api/v1/connector/skills/signing-keys',
    );
    return SkillSigningKeysResponseSchema.parse(body);
  }

  public async getSkillBundle(
    skillId: string,
    version?: number,
  ): Promise<SkillBundlePayload> {
    const qs = version !== undefined ? `?version=${encodeURIComponent(String(version))}` : '';
    const { body } = await this.requestJson(
      'GET',
      `/api/v1/connector/skills/${encodeURIComponent(skillId)}/bundle${qs}`,
    );
    return SkillBundlePayloadSchema.parse(body);
  }

  public async getSkillBlob(
    skillId: string,
    sha256: string,
    version?: number,
  ): Promise<Buffer> {
    const normalizedSha = sha256.trim().toLowerCase();
    const qs = version !== undefined ? `?version=${encodeURIComponent(String(version))}` : '';
    const endpoint = `/api/v1/connector/skills/${encodeURIComponent(skillId)}/blobs/${encodeURIComponent(normalizedSha)}${qs}`;
    const url = buildServerEndpoint(this.baseUrl, endpoint);
    const { res, arrayBuffer, errorBody } = await withRequestTimeout(
      this.requestTimeoutMs,
      undefined,
      async (signal) => {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${this.nodeToken}`,
            Accept: 'application/octet-stream',
            ...protocolHeaders(),
          },
          signal,
        });
        if (!response.ok) {
          return {
            res: response,
            arrayBuffer: null,
            errorBody: await parseResponseBody(response),
          };
        }
        return {
          res: response,
          arrayBuffer: await response.arrayBuffer(),
          errorBody: null,
        };
      },
    );
    if (!res.ok || !arrayBuffer) {
      throw new ConnectorApiError(
        `GET ${endpoint} failed (${res.status}): ${extractErrorMessage(errorBody, res.statusText)}`,
        res.status,
        errorBody,
      );
    }
    return Buffer.from(arrayBuffer);
  }

  public async getSkillBlobsBatch(
    skillId: string,
    hashes: string[],
    version?: number,
  ): Promise<SkillBlobBatchResponse> {
    const normalizedHashes = hashes.map((h) => h.trim().toLowerCase());
    const { body } = await this.requestJson(
      'POST',
      `/api/v1/connector/skills/${encodeURIComponent(skillId)}/blobs/batch`,
      {
        hashes: normalizedHashes,
        ...(version !== undefined ? { version } : {}),
      },
    );
    return SkillBlobBatchResponseSchema.parse(body);
  }

  public async checkSkillBlobs(hashes: string[]): Promise<SkillBlobCheckResponse> {
    const normalizedHashes = hashes.map((h) => h.trim().toLowerCase());
    const { body } = await this.requestJson(
      'POST',
      '/api/v1/connector/skills/blobs/check',
      { hashes: normalizedHashes },
    );
    return SkillBlobCheckResponseSchema.parse(body);
  }

  public async uploadSkillBlob(
    sha256: string,
    content: Buffer | Uint8Array,
    options?: { mimeType?: string },
  ): Promise<SkillBlobUploadResponse> {
    const normalizedSha = sha256.trim().toLowerCase();
    const qs = options?.mimeType?.trim()
      ? `?mimeType=${encodeURIComponent(options.mimeType.trim())}`
      : '';
    const endpoint = `/api/v1/connector/skills/blobs/${encodeURIComponent(normalizedSha)}${qs}`;
    const url = buildServerEndpoint(this.baseUrl, endpoint);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.nodeToken}`,
      'Content-Type': 'application/octet-stream',
      Accept: 'application/json',
      'X-Content-SHA256': normalizedSha,
      ...protocolHeaders(),
    };
    if (options?.mimeType?.trim()) {
      headers['X-Original-Content-Type'] = options.mimeType.trim();
    }
    const res = await fetch(url, {
      method: 'PUT',
      headers,
      body: Buffer.from(content),
    });
    const body = await parseResponseBody(res);
    if (!res.ok) {
      throw new ConnectorApiError(
        `PUT ${endpoint} failed (${res.status}): ${extractErrorMessage(body, res.statusText)}`,
        res.status,
        body,
      );
    }
    return SkillBlobUploadResponseSchema.parse(body);
  }

  public async submitSkillDraft(
    payload: SkillDraftSubmitPayload,
  ): Promise<SubmitSkillDraftResult> {
    const { status, body } = await this.requestJson(
      'POST',
      '/api/v1/connector/skills/drafts',
      payload,
      { allowStatuses: [409] },
    );

    if (status === 409) {
      const parsed = SkillVersionConflictResponseSchema.safeParse(body);
      if (parsed.success) {
        return {
          conflict: true,
          status: 409,
          conflictBody: parsed.data,
        };
      }
      throw new ConnectorApiError(
        `POST /api/v1/connector/skills/drafts failed (409): ${extractErrorMessage(body, 'Conflict')}`,
        409,
        body,
      );
    }

    return {
      conflict: false,
      data:
        typeof body === 'object' && body !== null
          ? (body as Record<string, unknown>)
          : { ok: true },
    };
  }

  public async upsertMemory(
    payload: UpsertMemoryRequestInput,
  ): Promise<UpsertMemoryResult> {
    const { body } = await this.requestJson(
      'POST',
      '/api/v1/memories/upsert',
      payload,
    );
    return UpsertMemoryResultSchema.parse(body);
  }

  public async syncMemories(
    query: Partial<MemorySyncQuery> = {},
  ): Promise<MemorySyncResponse> {
    const params = new URLSearchParams();
    if (query.since) params.set('since', query.since);
    if (query.projectId) params.set('projectId', query.projectId);
    if (query.gitRemote) params.set('gitRemote', query.gitRemote);
    if (query.departmentIds) {
      const value = Array.isArray(query.departmentIds)
        ? query.departmentIds.join(',')
        : query.departmentIds;
      if (value) params.set('departmentIds', value);
    }
    if (typeof query.includePrivate === 'boolean') {
      params.set('includePrivate', String(query.includePrivate));
    }
    if (typeof query.topK === 'number') params.set('topK', String(query.topK));
    if (typeof query.limit === 'number') {
      params.set('limit', String(query.limit));
    }
    const qs = params.toString();
    const { body } = await this.requestJson(
      'GET',
      `/api/v1/memories/sync${qs ? `?${qs}` : ''}`,
    );
    return MemorySyncResponseSchema.parse(body);
  }

  public async listMemories(
    query: Partial<MemoryListQuery> = {},
  ): Promise<{ memories: Memory[] }> {
    const params = new URLSearchParams();
    if (query.teamId) params.set('teamId', query.teamId);
    if (query.scope) params.set('scope', query.scope);
    if (query.projectId) params.set('projectId', query.projectId);
    if (query.departmentId) params.set('departmentId', query.departmentId);
    if (query.category) params.set('category', query.category);
    if (query.status) params.set('status', query.status);
    if (typeof query.limit === 'number') params.set('limit', String(query.limit));
    if (typeof query.offset === 'number') {
      params.set('offset', String(query.offset));
    }
    const qs = params.toString();
    const { body } = await this.requestJson(
      'GET',
      `/api/v1/memories${qs ? `?${qs}` : ''}`,
    );
    const parsed = z.object({ memories: z.array(MemorySchema) }).parse(body);
    return parsed;
  }

  public async searchMemories(
    query: MemorySearchQueryInput,
  ): Promise<MemorySearchResult> {
    const params = new URLSearchParams();
    params.set('q', query.q);
    if (query.scope) params.set('scope', query.scope);
    if (query.projectId) params.set('projectId', query.projectId);
    if (query.gitRemote) params.set('gitRemote', query.gitRemote);
    if (query.departmentId) params.set('departmentId', query.departmentId);
    if (query.departmentIds) {
      const value = Array.isArray(query.departmentIds)
        ? query.departmentIds.join(',')
        : query.departmentIds;
      if (value) params.set('departmentIds', value);
    }
    if (query.category) params.set('category', query.category);
    if (query.status) params.set('status', query.status);
    if (typeof query.includeStale === 'boolean') {
      params.set('includeStale', String(query.includeStale));
    }
    if (typeof query.limit === 'number') params.set('limit', String(query.limit));
    const { body } = await this.requestJson(
      'GET',
      `/api/v1/memories/search?${params.toString()}`,
    );
    return MemorySearchResultSchema.parse(body);
  }

  public async checkStaleMemories(
    payload: MemoryStaleCheckRequest,
  ): Promise<MemoryStaleCheckResponse> {
    const { body } = await this.requestJson(
      'POST',
      '/api/v1/memories/stale-check',
      payload,
    );
    return MemoryStaleCheckResponseSchema.parse(body);
  }

  public async resolveProject(
    teamId: string,
    payload: ResolveProjectRequest,
  ): Promise<ResolveProjectResponse> {
    const { body } = await this.requestJson(
      'POST',
      `/api/v1/teams/${encodeURIComponent(teamId)}/projects/resolve`,
      payload,
    );
    return ResolveProjectResponseSchema.parse(body);
  }

  public async postAgentReply(
    sessionId: string,
    payload: PostAgentReplyRequest,
  ): Promise<PostAgentReplyResponse> {
    const { body } = await this.requestJson(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/agent-replies`,
      payload,
    );
    return PostAgentReplyResponseSchema.parse(body);
  }
}
