import type {
  CreateExperimentMetricPayload,
  CreateFeaturePayload,
  Environment,
  ExperimentMetricEntity,
  Feature,
  FeatureState,
  FlagsmithClientOptions,
  Project,
  Segment,
  UpdateExperimentMetricPayload,
  UpdateFeaturePayload,
  UpdateFeatureStatePayload,
} from './types.js';

export const DEFAULT_FLAGSMITH_API_URL = 'https://api.flagsmith.com/api/v1';

/**
 * Normalizes and validates a user-supplied Flagsmith URL into the canonical `/api/v1` base URL.
 * Accepts bare domains, localhost with ports, base URLs without `/api/v1`, or full `/api/v1` endpoints.
 */
export function normalizeFlagsmithApiUrl(rawUrl?: string): string {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return DEFAULT_FLAGSMITH_API_URL;
  }

  let candidate = trimmed;
  const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(candidate);
  if (!hasScheme) {
    if (/\s/.test(candidate)) {
      throw new Error(`Invalid Flagsmith API URL: "${trimmed}"`);
    }
    const isLocalHost = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(\/|$)/i.test(candidate);
    if (!isLocalHost && !candidate.includes('.') && !/:\d+(\/|$)/.test(candidate)) {
      throw new Error(`Invalid Flagsmith API URL: "${trimmed}"`);
    }
    candidate = `${isLocalHost ? 'http' : 'https'}://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid Flagsmith API URL: "${trimmed}"`);
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error(`Flagsmith API URL must use http:// or https:// (received "${trimmed}")`);
  }

  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (!pathname || pathname === '/api') {
    pathname = '/api/v1';
  } else if (pathname.endsWith('/api')) {
    pathname = `${pathname}/v1`;
  } else if (!pathname.endsWith('/api/v1')) {
    pathname = `${pathname}/api/v1`;
  }

  return `${parsed.origin}${pathname}`;
}

export interface PingResult {
  ok: boolean;
  url: string;
  version?: string;
  status?: number;
  reason?: string;
}

/**
 * Pings a Flagsmith API endpoint to confirm reachability and verify it is a Flagsmith server
 * before saving credentials or running project introspection.
 */
export async function pingFlagsmithApi(rawUrl?: string, timeoutMs = 15000): Promise<PingResult> {
  const apiUrl = normalizeFlagsmithApiUrl(rawUrl);
  const candidates = [apiUrl];

  // On Windows + Docker Desktop, Node's fetch to `localhost` can stall on IPv6 ::1 forwarding;
  // automatically fall back to 127.0.0.1 if `localhost` fails or times out.
  const parsed = new URL(apiUrl);
  if (parsed.hostname.toLowerCase() === 'localhost') {
    const ipv4Url = new URL(apiUrl);
    ipv4Url.hostname = '127.0.0.1';
    candidates.push(ipv4Url.toString().replace(/\/+$/, ''));
  }

  let lastReason = '';
  for (const candidateUrl of candidates) {
    const probeUrl = `${candidateUrl}/projects/`;
    let response: Response;
    try {
      response = await fetch(probeUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: any) {
      const causeMsg = err?.cause?.code || err?.message || 'network error';
      lastReason = `Could not reach ${candidateUrl} (${causeMsg}). Make sure Flagsmith is running.`;
      continue;
    }

    const version = response.headers.get('flagsmith-version') ?? undefined;
    const contentType = response.headers.get('content-type') || '';

    if (version) {
      return { ok: true, url: candidateUrl, version, status: response.status };
    }

    // Fallback for proxies stripping Flagsmith-Version: accept JSON 200/401/403 from DRF projects endpoint
    if ((response.status === 200 || response.status === 401 || response.status === 403) && contentType.includes('application/json')) {
      try {
        const body: any = await response.json();
        if (Array.isArray(body) || Array.isArray(body?.results) || typeof body?.detail === 'string') {
          return { ok: true, url: candidateUrl, status: response.status };
        }
      } catch {
        // Non-JSON body
      }
    }

    return {
      ok: false,
      url: candidateUrl,
      status: response.status,
      reason: `Endpoint did not respond like a Flagsmith API (HTTP ${response.status}${contentType ? `, ${contentType.split(';')[0]}` : ''}).`,
    };
  }

  return {
    ok: false,
    url: apiUrl,
    reason: lastReason || `Could not reach ${apiUrl}.`,
  };
}

export class FlagsmithApiClient {
  private apiKey: string;
  private baseUrl: string;

  constructor(options: FlagsmithClientOptions) {
    if (!options.apiKey || !options.apiKey.trim()) {
      throw new Error('Flagsmith API Key is required.');
    }
    this.apiKey = options.apiKey.trim();
    this.baseUrl = normalizeFlagsmithApiUrl(options.baseUrl);
  }

  private async request<T>(endpoint: string, options: RequestInit = {}, overrideBaseUrl?: string): Promise<T> {
    const base = overrideBaseUrl || this.baseUrl;
    const ep = `${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;

    // Organisation/Master API keys use `Api-Key <key>`; 40-char hex user session tokens use `Token <key>`.
    const authHeader = this.apiKey.includes(' ')
      ? this.apiKey
      : (/^[0-9a-f]{40}$/i.test(this.apiKey)
          ? `Token ${this.apiKey}`
          : `Api-Key ${this.apiKey}`);

    const headers: Record<string, string> = {
      'Authorization': authHeader,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...((options.headers as Record<string, string>) || {}),
    };

    // Build URL candidates: primary base, plus automatic 127.0.0.1 retry if `localhost` stalls/resets
    // (common with Docker Desktop IPv6 ::1 forwarding and Gunicorn's short keep-alive timeout).
    const basesToTry = [base];
    try {
      const parsed = new URL(base);
      if (parsed.hostname.toLowerCase() === 'localhost') {
        const ipv4 = new URL(base);
        ipv4.hostname = '127.0.0.1';
        basesToTry.push(ipv4.toString().replace(/\/+$/, ''));
      }
    } catch {
      // ignore invalid URL
    }

    let response: Response | undefined;
    let lastNetworkError: any;

    for (let i = 0; i < basesToTry.length; i++) {
      const targetBase = basesToTry[i];
      const url = `${targetBase}${ep}`;
      // Retry once on the same host if Gunicorn closed an idle keep-alive socket (UND_ERR_SOCKET / ECONNRESET)
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          response = await fetch(url, {
            ...options,
            headers,
          });
          if (!overrideBaseUrl && targetBase !== this.baseUrl) {
            this.baseUrl = targetBase;
          }
          break;
        } catch (err: any) {
          lastNetworkError = err;
        }
      }
      if (response) break;
    }

    if (!response) {
      const cause = lastNetworkError?.cause;
      const detail = cause?.code || cause?.message || lastNetworkError?.message || 'network error';
      throw new Error(`Flagsmith API request failed at ${ep}: ${detail}`);
    }

    if (!response.ok) {
      let errorBody = '';
      try {
        errorBody = await response.text();
      } catch {
        errorBody = response.statusText;
      }
      const sdkKeyHint =
        response.status === 401 &&
        !this.apiKey.includes('.') &&
        !this.apiKey.includes(' ') &&
        !/^[0-9a-f]{40}$/i.test(this.apiKey)
          ? ' (Hint: Ensure this is an Organisation API Key from Organisation Settings -> API Keys, not a Client-side Environment SDK key.)'
          : '';
      throw new Error(`Flagsmith API Error [${response.status} ${response.statusText}] at ${endpoint}: ${errorBody}${sdkKeyHint}`);
    }

    if (response.status === 204) {
      return {} as T;
    }

    return (await response.json()) as T;
  }

  /**
   * Helper to unpack paginated results if Flagsmith returns { results: [] }
   */
  private async unwrapPaginated<T>(endpoint: string): Promise<T[]> {
    const data = await this.request<any>(endpoint);
    if (data && Array.isArray(data.results)) {
      return data.results as T[];
    }
    if (Array.isArray(data)) {
      return data as T[];
    }
    return [];
  }

  // --- Projects ---

  async getProjects(): Promise<Project[]> {
    return this.unwrapPaginated<Project>('/projects/');
  }

  async getProject(projectId: number): Promise<Project> {
    return this.request<Project>(`/projects/${projectId}/`);
  }

  // --- Environments ---

  async getEnvironments(projectId: number): Promise<Environment[]> {
    return this.unwrapPaginated<Environment>(`/projects/${projectId}/environments/`);
  }

  async getEnvironment(environmentApiKey: string): Promise<Environment> {
    return this.request<Environment>(`/environments/${environmentApiKey}/`);
  }

  // --- Features ---

  async getFeatures(projectId: number): Promise<Feature[]> {
    return this.unwrapPaginated<Feature>(`/projects/${projectId}/features/?page_size=999`);
  }

  async createFeature(projectId: number, payload: CreateFeaturePayload): Promise<Feature> {
    return this.request<Feature>(`/projects/${projectId}/features/`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async updateFeature(projectId: number, featureId: number, payload: UpdateFeaturePayload): Promise<Feature> {
    return this.request<Feature>(`/projects/${projectId}/features/${featureId}/`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async deleteFeature(projectId: number, featureId: number): Promise<void> {
    await this.request<void>(`/projects/${projectId}/features/${featureId}/`, {
      method: 'DELETE',
    });
  }

  // --- Feature States (Environment Overrides) ---

  async getFeatureStates(environmentApiKey: string, featureId?: number): Promise<FeatureState[]> {
    const query = featureId ? `?feature=${featureId}` : '?page_size=999';
    return this.unwrapPaginated<FeatureState>(`/environments/${environmentApiKey}/featurestates/${query}`);
  }

  async updateFeatureState(
    environmentApiKey: string,
    featureStateId: number,
    payload: UpdateFeatureStatePayload
  ): Promise<FeatureState> {
    return this.request<FeatureState>(`/environments/${environmentApiKey}/featurestates/${featureStateId}/`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Updates an environment's feature state using the modern update-flag endpoint (__future__),
   * which automatically handles v2 Feature Versioning environments.
   * If the endpoint is not available (e.g. self-hosted OSS Flagsmith returning 404/405),
   * it gracefully falls back to the standard v1 /environments/{env}/featurestates/ endpoint.
   */
  async updateEnvironmentFeature(
    environmentApiKey: string,
    featureId: number,
    payload: {
      enabled?: boolean;
      value?: string | number | boolean | null;
    }
  ): Promise<any> {
    let formattedValue: any = null;
    if (payload.value !== null && payload.value !== undefined) {
      formattedValue = {
        type:
          typeof payload.value === 'number'
            ? 'integer'
            : typeof payload.value === 'boolean'
            ? 'boolean'
            : 'string',
        value: payload.value,
      };
    }

    const futureBase = this.baseUrl.replace(/\/v1$/, '/__future__');
    const updateBody: any = {
      environment_default: {
        ...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
        ...(payload.value !== undefined ? { value: formattedValue } : {}),
      },
    };

    try {
      return await this.request<any>(
        `/environments/${environmentApiKey}/features/${featureId}/`,
        {
          method: 'PATCH',
          body: JSON.stringify(updateBody),
        },
        futureBase
      );
    } catch (err: any) {
      const errMsg = String(err?.message || '');
      // If /__future__/ endpoint is not supported on this instance (e.g. self-hosted OSS returning 404/405),
      // gracefully fall back to standard v1 /environments/{key}/featurestates/
      if (errMsg.includes('404') || errMsg.includes('405') || errMsg.includes('Not Found')) {
        const states = await this.getFeatureStates(environmentApiKey, featureId);
        const state = states.find((s) => s.feature === featureId) || states[0];
        if (state) {
          const v1Payload: any = {
            ...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
            ...(payload.value !== undefined
              ? {
                  integer_value: typeof payload.value === 'number' ? payload.value : null,
                  boolean_value: typeof payload.value === 'boolean' ? payload.value : null,
                  string_value: typeof payload.value === 'string' ? payload.value : null,
                }
              : {}),
          };
          return await this.request<any>(
            `/environments/${environmentApiKey}/featurestates/${state.id}/`,
            {
              method: 'PATCH',
              body: JSON.stringify(v1Payload),
            }
          );
        }
      }
      throw err;
    }
  }

  // --- Segments ---

  async getSegments(projectId: number): Promise<Segment[]> {
    return this.unwrapPaginated<Segment>(`/projects/${projectId}/segments/?page_size=999`);
  }

  // --- Experiment Metrics ---

  async getExperimentMetrics(environmentApiKey: string): Promise<ExperimentMetricEntity[]> {
    return this.unwrapPaginated<ExperimentMetricEntity>(`/environments/${environmentApiKey}/experiment-metrics/`);
  }

  async createExperimentMetric(
    environmentApiKey: string,
    payload: CreateExperimentMetricPayload
  ): Promise<ExperimentMetricEntity> {
    return this.request<ExperimentMetricEntity>(`/environments/${environmentApiKey}/experiment-metrics/`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async updateExperimentMetric(
    environmentApiKey: string,
    metricId: number,
    payload: UpdateExperimentMetricPayload
  ): Promise<ExperimentMetricEntity> {
    return this.request<ExperimentMetricEntity>(`/environments/${environmentApiKey}/experiment-metrics/${metricId}/`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async deleteExperimentMetric(environmentApiKey: string, metricId: number): Promise<void> {
    await this.request<void>(`/environments/${environmentApiKey}/experiment-metrics/${metricId}/`, {
      method: 'DELETE',
    });
  }
}

