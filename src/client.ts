import type * as T from './types';
import type {
  AlertRulesDoc,
  AthleteReport,

  CoachConnectArrangements,
  CoachConnectChargesPage,
  CoachConnectEarnings,
  CoachConnectSummary,
  CoachFocus,
  CoachLedgerPage,
  CoachLedgerView,
  CoachPreset,
  CoachReportSettings,
  CoachScope,
  CoachSeatState,
  CoachTierStatus,
  CoachWebhookEndpoint,
  CoachWebhookEvent,
  CoachWebhookWithSecret,
  CoachWindow,
  FuelingRollup,
  Roster,
  RosterDigest,
  SessionDetail,
} from './types';
import {
  SaturdayError,
  AuthenticationError,
  PermissionError,
  RateLimitError,
  ValidationError,
  NotFoundError,
  ConflictError,
  MAX_RETRY_WAIT_SECONDS,
} from './errors';

const DEFAULT_BASE_URL = 'https://api.saturday.fit';
/** The test environment. A test key is refused (`invalid_api_key`) by production. */
const TEST_BASE_URL = 'https://test-api.saturday.fit';

/** The host a key belongs to: the test environment for `sk_test_` and `cp_test_` keys, production otherwise. */
function defaultBaseUrlFor(apiKey: string): string {
  return /^(?:sk|cp)_test_/.test(apiKey) ? TEST_BASE_URL : DEFAULT_BASE_URL;
}
const DEFAULT_TIMEOUT = 30000;
const DEFAULT_MAX_RETRIES = 3;

/**
 * A 5xx, timeout or connection error is retried only where a repeat cannot make a second record:
 * every GET, PUT, PATCH and DELETE, and the POSTs that compute or read (calculations, product fit
 * and compare, label reading, inference, an activity's calculate and prep, export, an onboarding
 * link).
 */
function retrySafeOnServerError(method: string, path: string): boolean {
  if (method !== 'POST') return true;
  const bare = path.split('?')[0];
  return bare.startsWith('/v1/nutrition/') || bare.startsWith('/v1/infer/')
    || /^\/v1\/athletes\/[^/]+\/activities\/[^/]+\/(calculate|prep)$/.test(bare)
    || /^\/v1\/athletes\/[^/]+\/(export|onboarding-link)$/.test(bare);
}
const SDK_VERSION = '0.12.0';

type Query = Record<string, string | number | boolean | undefined>;

/**
 * Encode one path segment. Bare "." and ".." would survive encoding and traverse, so reject
 * them. An empty segment would collapse onto the parent route (an empty athlete id read the
 * athlete list), and a non-string would be silently coerced ("undefined"), so reject both.
 */
const seg = (value: string): string => {
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..') {
    throw new TypeError(`Invalid path segment: ${JSON.stringify(value)}`);
  }
  return encodeURIComponent(value);
};

function parseRetryAfter(header: string | null | undefined): number | undefined {
  if (header == null) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, seconds) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, (dateMs - Date.now()) / 1000);
  return undefined;
}

function errorDetailFor(status: number, errorBody: unknown): T.SaturdayErrorDetail {
  let raw: unknown = errorBody;
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && 'error' in raw) {
    raw = (raw as { error: unknown }).error;
    // Label reading can answer with a string in `error`.
    if (typeof raw === 'string' && raw.trim() !== '') {
      return { type: 'api_error', code: 'unknown', message: raw.slice(0, 200) };
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'api_error', code: 'unknown', message: `HTTP ${status}` };
  }
  const detail = raw as Record<string, unknown>;
  if (typeof detail.message !== 'string') {
    return { type: 'api_error', code: 'unknown', message: `HTTP ${status}` };
  }
  return {
    ...detail,
    type: typeof detail.type === 'string' ? detail.type : 'api_error',
    code: typeof detail.code === 'string' ? detail.code : 'unknown',
    message: detail.message,
  } as T.SaturdayErrorDetail;
}

function withQuery(path: string, query?: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * Saturday API client: fueling prescriptions (carbohydrate, sodium and fluid) for endurance
 * sessions, sized to each athlete. A test key (`sk_test_` or `cp_test_`) reaches the sandbox
 * (`https://test-api.saturday.fit`) without setting `baseUrl`.
 *
 * @example
 * ```typescript
 * const saturday = new Saturday({ apiKey: 'sk_test_...' });
 * const athlete = await saturday.athletes.create({ external_id: 'user-42', sex: 'female', year_of_birth: 1990, weight_kg: 62 });
 * const plan = await saturday.nutrition.calculate({
 *   athlete_id: athlete.id,
 *   activity_type: 'run',
 *   duration_min: 90,
 *   intensity_level: 5,
 *   thermal_stress_level: 6,
 *   meal_before_min: 120,
 *   is_race: false,
 * });
 * ```
 */
export class Saturday {
  private readonly config: Required<Omit<T.SaturdayConfig, 'bearerToken'>> & { bearerToken?: string };

  /** Calculations, product fit and compare, and nutrition label reading. */
  readonly nutrition: NutritionResource;
  /** Your athletes, their settings, shared Saturday answers, consent, export and erasure. */
  readonly athletes: AthletesResource;
  /** Sessions, their prescriptions, prep, import and feedback. */
  readonly activities: ActivitiesResource;
  /** The onboarding question schema, for collecting a profile in your own UI. */
  readonly onboarding: OnboardingResource;
  /** Activity types and the athlete settings schema. */
  readonly reference: ReferenceResource;
  /** Map a workout from your system to a Saturday activity type. */
  readonly infer: InferResource;
  /** Your partner account: limits, usage and API keys. */
  readonly partner: PartnerResource;
  /** Webhook endpoints and their deliveries. */
  readonly webhooks: WebhooksResource;
  /** Organizations, members, offers and seat subscriptions. */
  readonly organizations: OrganizationsResource;
  /** Test environment only: simulate an athlete's Saturday subscription. */
  readonly testing: TestingResource;
  /** Discovery, the error catalog and health. */
  readonly meta: MetaResource;
  /** Knowledge base search, behind a feature gate. */
  readonly knowledge: KnowledgeResource;
  /**
   * Coach API: roster fueling reads and the coach's alerting and report configuration.
   * Coach API keys are closed for now: see `CoachResource`.
   */
  readonly coach: CoachResource;

  constructor(config: T.SaturdayConfig) {
    if (typeof config?.apiKey !== 'string' || (config.apiKey.length === 0 && !config.bearerToken) || /[\u0000-\u001F\u007F]/.test(config.apiKey)) {
      throw new TypeError('Invalid apiKey: apiKey must be a non-empty string with no control characters');
    }
    if (config.bearerToken !== undefined && (typeof config.bearerToken !== 'string' || /[\u0000-\u001F\u007F]/.test(config.bearerToken))) {
      throw new TypeError('Invalid bearerToken: bearerToken must be a string with no control characters');
    }
    if (config.baseUrl !== undefined && (typeof config.baseUrl !== 'string' || /[\u0000-\u001F\u007F]/.test(config.baseUrl))) {
      throw new TypeError('Invalid baseUrl: baseUrl must be a string with no control characters');
    }
    if (config.timeout !== undefined && (typeof config.timeout !== 'number' || !Number.isFinite(config.timeout) || config.timeout <= 0)) {
      throw new TypeError('Invalid timeout: timeout must be a finite number above 0');
    }
    if (config.maxRetries !== undefined && (typeof config.maxRetries !== 'number' || !Number.isInteger(config.maxRetries) || config.maxRetries < 0)) {
      throw new TypeError('Invalid maxRetries: maxRetries must be an integer of 0 or more');
    }
    this.config = {
      apiKey: config.apiKey,
      baseUrl: (config.baseUrl || defaultBaseUrlFor(config.apiKey)).replace(/\/+$/, ''),
      timeout: config.timeout ?? DEFAULT_TIMEOUT,
      maxRetries: config.maxRetries ?? DEFAULT_MAX_RETRIES,
      bearerToken: config.bearerToken,
    };
    // Kept out of console.log(client), error reporters and anything else that lists properties.
    for (const secret of ['apiKey', 'bearerToken'] as const) {
      Object.defineProperty(this.config, secret, { enumerable: false });
    }

    this.nutrition = new NutritionResource(this);
    this.athletes = new AthletesResource(this);
    this.activities = new ActivitiesResource(this);
    this.onboarding = new OnboardingResource(this);
    this.reference = new ReferenceResource(this);
    this.infer = new InferResource(this);
    this.partner = new PartnerResource(this);
    this.webhooks = new WebhooksResource(this);
    this.organizations = new OrganizationsResource(this);
    this.testing = new TestingResource(this);
    this.meta = new MetaResource(this);
    this.knowledge = new KnowledgeResource(this);
    this.coach = new CoachResource(this);
  }

  /**
   * Send an authenticated request, retrying up to `maxRetries` times where a retry can succeed:
   * a 429 throttle or short pacing wait (see `RateLimitError.retryable`), and a 5xx, a timeout or a
   * connection that got no answer after its `Retry-After` or 1, 2 and 4 seconds, except on a POST
   * that creates or changes a record. Daily
   * ceilings, blocks, waits over 30 seconds and every other 4xx throw at once.
   */
  async request<R>(method: string, path: string, body?: unknown, responseType: 'json' | 'arrayBuffer' = 'json'): Promise<R> {
    method = method.toUpperCase();
    if (!path.startsWith('/')) {
      throw new TypeError(`Invalid path: path must start with "/": ${path}`);
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) || path.startsWith('//')) {
      throw new TypeError(`Invalid path: path must be a relative path, not an absolute URL: ${path}`);
    }
    const url = `${this.config.baseUrl}${path}`;
    // Serialize before the fetch try: its catch maps a fetch TypeError to
    // connection_error, and a body JSON.stringify cannot handle (circular,
    // BigInt) is the caller's TypeError, not a network failure.
    const payload = body === undefined ? undefined : JSON.stringify(body);
    let lastError: SaturdayError | undefined;

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.config.timeout);
      let retryDelayMs = 0;
      try {
        const response = await fetch(url, {
          method,
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': `saturday-node/${SDK_VERSION}`,
            'X-SDK-Version': SDK_VERSION,
            Authorization: `Bearer ${this.config.bearerToken || this.config.apiKey}`,
          },
          body: payload,
          signal: controller.signal,
        });

        if (response.ok) {
          if (response.status === 204) return undefined as R;
          if (responseType === 'arrayBuffer') return await response.arrayBuffer() as R;
          try {
            return await response.json() as R;
          } catch (parseError) {
            if ((parseError as Error)?.name !== 'SyntaxError') throw parseError;
            // A 2xx that is not JSON (a proxy's or captive portal's HTML page) is not the API's answer.
            throw new SaturdayError(response.status, {
              type: 'api_error',
              code: 'invalid_response',
              message: `Expected a JSON response but got ${response.headers.get('Content-Type') || 'no content type'} (HTTP ${response.status})`,
              request_id: response.headers.get('X-Request-ID') ?? undefined,
            });
          }
        }

        const errorBody: any = await response.json().catch((error: unknown) => {
          if ((error as Error)?.name === 'AbortError') throw error;
          return { error: { type: 'api_error', code: 'unknown', message: `HTTP ${response.status}` } };
        });
        const detail = errorDetailFor(response.status, errorBody);
        // The API sends X-Request-ID on every response; fall back to that header when an error
        // body has no request_id (such as a gateway 502 page).
        if (detail.request_id === undefined) {
          const headerRequestId = response.headers.get('X-Request-ID');
          if (headerRequestId) detail.request_id = headerRequestId;
        }
        const error = this.mapError(response.status, detail, response.headers);
        lastError = error;

        if (error instanceof RateLimitError) {
          if (!error.retryable) throw error;
          retryDelayMs = error.retryAfter! * 1000;
        } else if (response.status >= 500 && retrySafeOnServerError(method, path)) {
          if (error.retryAfter !== undefined && error.retryAfter > MAX_RETRY_WAIT_SECONDS) throw error;
          retryDelayMs = (error.retryAfter ?? Math.min(Math.pow(2, attempt), MAX_RETRY_WAIT_SECONDS)) * 1000;
        } else {
          throw error;
        }
      } catch (e) {
        if (e instanceof SaturdayError) throw e;
        let transportError: SaturdayError;
        if ((e as Error).name === 'AbortError') {
          transportError = new SaturdayError(0, {
            type: 'api_error',
            code: 'timeout',
            message: `Request timed out after ${this.config.timeout}ms`,
          });
        } else if (e instanceof TypeError) {
          // fetch rejects with a TypeError when the request never got an answer (DNS, refused, reset).
          const cause = (e as { cause?: { message?: string } }).cause?.message;
          transportError = new SaturdayError(0, {
            type: 'api_error',
            code: 'connection_error',
            message: cause ? `${e.message}: ${cause}` : e.message,
          });
        } else {
          throw e;
        }
        // A dropped connection or a timeout is retried, with the 5xx backoff, wherever a repeat
        // cannot make a second record. A POST that creates or changes one is returned at once,
        // since the server may have done the write.
        if (!retrySafeOnServerError(method, path)) throw transportError;
        lastError = transportError;
        retryDelayMs = Math.min(Math.pow(2, attempt), MAX_RETRY_WAIT_SECONDS) * 1000;
      } finally {
        clearTimeout(timeoutId);
      }
      if (attempt < this.config.maxRetries) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }

    throw lastError!;
  }

  private mapError(status: number, detail: T.SaturdayErrorDetail, headers: Headers): SaturdayError {
    const retryAfter = parseRetryAfter(headers.get('Retry-After'));
    switch (status) {
      case 400:
      case 422:
        return new ValidationError(detail, status);
      case 401:
        return new AuthenticationError(detail);
      case 403:
        // A revoked key or suspended account answers 403 with type authentication_error because
        // the credential itself was refused.
        return detail.type === 'authentication_error'
          ? new AuthenticationError(detail, 403)
          : new PermissionError(detail);
      case 404:
        return new NotFoundError(detail);
      case 409:
        return new ConflictError(detail);
      case 429:
        return new RateLimitError(detail, retryAfter);
      default:
        return new SaturdayError(status, detail, retryAfter);
    }
  }
}

// --- Resources ---

class NutritionResource {
  constructor(private client: Saturday) {}

  /**
   * Calculate a prescription for one session. Send `athlete_id` to use a stored athlete, and
   * every session input (`intensity_level`, `thermal_stress_level`, `meal_before_min`, `is_race`)
   * for exact numbers. A brick or triathlon is one call with `legs`, each leg carrying its own
   * effort and heat; the answer's `legs` gives each leg's share.
   */
  calculate(req: T.NutritionCalculateRequest): Promise<T.NutritionCalculateResponse> {
    return this.client.request('POST', '/v1/nutrition/calculate', req);
  }

  /**
   * Calculate up to 50 sessions in one call. Each scenario counts as one call against your limits.
   * With `estimateOnly: true` nothing is calculated or counted: the answer carries only `total` and
   * `estimated_ms`, the expected wall time of the real call.
   */
  batchCalculate(scenarios: T.NutritionCalculateRequest[], options?: { estimateOnly?: boolean }): Promise<T.BatchCalculateResponse> {
    return this.client.request('POST', '/v1/nutrition/calculate/batch',
      options?.estimateOnly ? { scenarios, estimate_only: true } : { scenarios });
  }

  /**
   * Size one catalog product against the athlete's prescription for a session. A brick or
   * triathlon carries `legs`, and its exact answer sizes the product for each leg under `legs`.
   * For an athlete on the trial, each call spends one of the athlete's trial calls, as calculate
   * does; past today's calls the plan is from ranges, with `plan_basis.source` `trial_allowance`.
   */
  productFit(req: T.ProductFitRequest): Promise<T.ProductFitResponse> {
    return this.client.request('POST', '/v1/nutrition/products/fit', req);
  }

  /** Size two catalog products against the athlete's prescription and name the better fit; per leg too for a brick or triathlon. Spends one trial call, as `productFit` does. */
  compareProducts(req: T.ProductCompareRequest): Promise<T.ProductCompareResponse> {
    return this.client.request('POST', '/v1/nutrition/products/compare', req);
  }

  /**
   * Read a nutrition label from photos of one product: one in `image_base64`, or up to 10 in
   * `images_base64`, as raw base64 in a body of at most 1 MiB. When the answer has `rejected` or
   * `unsupported` true, show `rejection_reason` or `unsupported_message`.
   */
  extract(req: T.NutritionExtractRequest): Promise<T.NutritionExtractResponse> {
    return this.client.request('POST', '/v1/nutrition/extract', req);
  }
}

class AthletesResource {
  constructor(private client: Saturday) {}

  /**
   * Create an athlete. An `external_id` another of your athletes holds creates nothing and throws a
   * `ConflictError` (`athlete_exists`) whose `athleteId` names that athlete, so a retried create is safe.
   */
  create(athlete: T.CreateAthleteRequest): Promise<T.Athlete> {
    return this.client.request('POST', '/v1/athletes', athlete);
  }

  get(athleteId: string): Promise<T.Athlete> {
    return this.client.request('GET', `/v1/athletes/${seg(athleteId)}`);
  }

  /** One page of athletes. Pass `pagination.next_cursor` back as `cursor`. */
  list(params?: T.ListAthletesParams): Promise<T.AthleteListResponse> {
    return this.client.request('GET', withQuery('/v1/athletes', {
      limit: params?.limit, cursor: params?.cursor,
      external_id: params?.externalId, profile_complete: params?.profileComplete,
    }));
  }

  /**
   * Update the fields you send. Settings sent here replace the stored settings. An `external_id`
   * another of your athletes holds changes nothing and throws a `ConflictError` (`athlete_exists`).
   */
  update(athleteId: string, updates: Partial<T.CreateAthleteRequest>): Promise<T.Athlete> {
    return this.client.request('PATCH', `/v1/athletes/${seg(athleteId)}`, updates);
  }

  /**
   * Delete the athlete and their stored data, freeing a roster place. A started trial still counts.
   * For a right-to-erasure request use `erase`.
   */
  delete(athleteId: string): Promise<void> {
    return this.client.request('DELETE', `/v1/athletes/${seg(athleteId)}`);
  }

  getSettings(athleteId: string): Promise<T.AthleteSettings> {
    return this.client.request('GET', `/v1/athletes/${seg(athleteId)}/settings`);
  }

  /** Replace the athlete's settings. Send every setting you want kept: omitted ones are cleared. */
  updateSettings(athleteId: string, settings: T.AthleteSettings): Promise<T.AthleteSettings> {
    return this.client.request('PATCH', `/v1/athletes/${seg(athleteId)}/settings`, settings);
  }

  /** The athlete's Saturday app answers while they share them with you. Narrow on `sharing`. */
  getFuelingProfile(athleteId: string): Promise<T.FuelingProfile> {
    return this.client.request('GET', `/v1/athletes/${seg(athleteId)}/fueling-profile`);
  }

  /**
   * A fresh link to the hosted onboarding page for the athlete, valid for 90 days. Call it from your
   * refresh address, once your signed-in user owns `athleteId`, and redirect the athlete to `url`.
   * Production refuses it with a `PermissionError` (`hosted_onboarding_unavailable`) until the page
   * opens there.
   */
  createOnboardingLink(athleteId: string, params?: T.CreateOnboardingLinkParams): Promise<T.OnboardingLink> {
    return this.client.request('POST', `/v1/athletes/${seg(athleteId)}/onboarding-link`, params?.locale ? { locale: params.locale } : {});
  }

  /**
   * Create up to 100 athletes in one call. Each item needs at least one of `name`, `email` or
   * `external_id` (else `missing_identifier`). An item whose `external_id` one of your athletes holds,
   * an earlier item of the same batch included, fails with `athlete_exists` and that athlete's id
   * in `errors[].athlete_id`.
   */
  batchCreate(athletes: T.CreateAthleteRequest[]): Promise<T.BatchAthleteResponse> {
    return this.client.request('POST', '/v1/athletes/batch', { athletes });
  }

  /** Everything Saturday holds for the athlete under your account (data portability). */
  export(athleteId: string): Promise<T.AthleteDataExport> {
    return this.client.request('POST', `/v1/athletes/${seg(athleteId)}/export`);
  }

  /**
   * Erase everything Saturday holds for you about the athlete, for a right-to-erasure request: the
   * athlete and everything stored under them are deleted (activities, prescriptions, feedback,
   * consent records, usage logs) with the athlete's link to a Saturday account. A linked athlete's
   * own Saturday account is not changed. A `SaturdayError` with status 503 and code
   * `provider_erasure_incomplete` means nothing was deleted yet: call `erase` again.
   */
  erase(athleteId: string): Promise<void> {
    return this.client.request('POST', `/v1/athletes/${seg(athleteId)}/delete`);
  }

  listConsent(athleteId: string): Promise<T.ConsentListResponse> {
    return this.client.request('GET', `/v1/athletes/${seg(athleteId)}/consent`);
  }

  recordConsent(athleteId: string, consent: { consent_type: T.ConsentType; granted: boolean }): Promise<T.ConsentRecord> {
    return this.client.request('POST', `/v1/athletes/${seg(athleteId)}/consent`, consent);
  }

  revokeConsent(athleteId: string, consentId: string): Promise<void> {
    return this.client.request('DELETE', `/v1/athletes/${seg(athleteId)}/consent/${seg(consentId)}`);
  }
}

class ActivitiesResource {
  constructor(private client: Saturday) {}

  /** Store a session: one sport, or a brick or triathlon with `legs`. */
  create(athleteId: string, activity: T.CreateActivityRequest): Promise<T.Activity> {
    return this.client.request('POST', `/v1/athletes/${seg(athleteId)}/activities`, activity);
  }

  get(athleteId: string, activityId: string): Promise<T.Activity> {
    return this.client.request('GET', `/v1/athletes/${seg(athleteId)}/activities/${seg(activityId)}`);
  }

  /** One page of the athlete's activities. Pass `pagination.next_cursor` back as `cursor`. */
  list(athleteId: string, params?: { limit?: number; cursor?: string }): Promise<T.ActivityListResponse> {
    return this.client.request('GET', withQuery(`/v1/athletes/${seg(athleteId)}/activities`, { ...params }));
  }

  /**
   * Update the fields you send. A change to the session (`type`, `legs`, `duration_min`, effort,
   * heat, `is_race_event`, `meal_before_min`) removes the stored prescription: calculate again.
   */
  update(athleteId: string, activityId: string, updates: T.UpdateActivityRequest): Promise<T.Activity> {
    return this.client.request('PATCH', `/v1/athletes/${seg(athleteId)}/activities/${seg(activityId)}`, updates);
  }

  delete(athleteId: string, activityId: string): Promise<void> {
    return this.client.request('DELETE', `/v1/athletes/${seg(athleteId)}/activities/${seg(activityId)}`);
  }

  /** Calculate the activity's prescription and store it. */
  calculatePrescription(athleteId: string, activityId: string): Promise<T.PrescriptionEnvelope> {
    return this.client.request('POST', `/v1/athletes/${seg(athleteId)}/activities/${seg(activityId)}/calculate`);
  }

  /**
   * The prescription calculated for the activity's session as it stands. 404
   * `prescription_not_found` until the activity has been calculated, and again after an `update`
   * that changes the session, until it is calculated again.
   */
  getPrescription(athleteId: string, activityId: string): Promise<T.StoredPrescriptionResponse> {
    return this.client.request('GET', `/v1/athletes/${seg(athleteId)}/activities/${seg(activityId)}/prescription`);
  }

  /**
   * Size catalog products against the activity's prescription and show the gap left. A brick or
   * triathlon with exact numbers is prepped leg by leg under `legs`: send `products` to size one
   * list against each leg, or `legs` for a list per leg, never both.
   */
  prep(athleteId: string, activityId: string, req: T.PrepRequest = {}): Promise<T.PrepResponse> {
    return this.client.request('POST', `/v1/athletes/${seg(athleteId)}/activities/${seg(activityId)}/prep`, req);
  }

  /**
   * Import up to 200 activities. `calculate: true` calculates every one; an item's own
   * `calculate: true` calculates that item even when the request-level option is false.
   */
  importActivities(athleteId: string, activities: T.ImportActivityRequest[], options?: { calculate?: boolean }): Promise<T.ActivityImportResponse> {
    return this.client.request('POST', `/v1/athletes/${seg(athleteId)}/activities/import`, { activities, ...options });
  }

  submitFeedback(athleteId: string, activityId: string, feedback: T.ActivityFeedbackRequest): Promise<T.ActivityFeedback> {
    return this.client.request('POST', `/v1/athletes/${seg(athleteId)}/activities/${seg(activityId)}/feedback`, feedback);
  }
}

/**
 * The headless onboarding schema: the same questions the hosted page asks. Render them in your
 * UI, write the answers with `athletes.update` or `athletes.updateSettings`, and show the
 * response's `attribution` with them.
 */
class OnboardingResource {
  constructor(private client: Saturday) {}

  questions(): Promise<T.OnboardingQuestionsResponse> {
    return this.client.request('GET', '/v1/onboarding/questions');
  }
}

class ReferenceResource {
  constructor(private client: Saturday) {}

  /**
   * The single sports, and with a partner API key `linked_session_types`: `brick` and
   * `triathlon` with the rules for their legs. `activityType` narrows both lists to the one type named.
   */
  activityTypes(params?: { activityType?: T.SessionType }): Promise<T.ActivityTypesResponse> {
    return this.client.request('GET', withQuery('/v1/activity-types', { activity_type: params?.activityType }));
  }

  settingsSchema(): Promise<T.SettingsSchemaResponse> {
    return this.client.request('GET', '/v1/settings/schema');
  }
}

class InferResource {
  constructor(private client: Saturday) {}

  /** Map a workout from your system (name, tags, device) to a Saturday activity type. */
  activityType(req: T.InferActivityTypeRequest): Promise<T.InferActivityTypeResponse> {
    return this.client.request('POST', '/v1/infer/activity-type', req);
  }

  /** Split a multisport workout into its legs. */
  brickTypes(req: T.InferBrickRequest): Promise<T.InferBrickResponse> {
    return this.client.request('POST', '/v1/infer/brick-types', req);
  }
}

class PartnerResource {
  constructor(private client: Saturday) {}

  /** Your account and its limits, the trial's length and bounds included (`rate_limits`). */
  get(): Promise<T.PartnerAccount> {
    return this.client.request('GET', '/v1/partner');
  }

  /** Calls over a period, 30 days by default. */
  usage(params?: T.UsageParams): Promise<T.UsageResponse> {
    return this.client.request('GET', withQuery('/v1/partner/usage', { ...params }));
  }

  /** Calls per UTC day, 7 days by default. */
  usageDaily(params?: T.UsageParams): Promise<T.DailyUsageResponse> {
    return this.client.request('GET', withQuery('/v1/partner/usage/daily', { ...params }));
  }

  listApiKeys(): Promise<T.ApiKeyListResponse> {
    return this.client.request('GET', '/v1/partner/api-keys');
  }

  /**
   * Create a key. The response's `key` is shown once. `environment` defaults to that of the host you
   * call; the other one is refused with a `ValidationError` of code `invalid_value`.
   */
  createApiKey(name: string, opts?: { scopes?: string[]; environment?: 'live' | 'test' }): Promise<T.CreatedApiKey> {
    return this.client.request('POST', '/v1/partner/api-keys', { name, ...opts });
  }

  revokeApiKey(keyId: string): Promise<void> {
    return this.client.request('DELETE', `/v1/partner/api-keys/${seg(keyId)}`);
  }

  /** Replace a key with a new one and revoke the old one at once. */
  rotateApiKey(keyId: string): Promise<T.RotatedApiKey> {
    return this.client.request('POST', `/v1/partner/api-keys/${seg(keyId)}/rotate`);
  }
}

class WebhooksResource {
  constructor(private client: Saturday) {}

  /** Register an endpoint. Store `response.webhook.secret` now: it signs every delivery and is never returned again. */
  create(url: string, events: T.WebhookEventType[]): Promise<T.WebhookCreateResponse> {
    return this.client.request('POST', '/v1/webhooks', { url, events });
  }

  list(): Promise<T.WebhookListResponse> {
    return this.client.request('GET', '/v1/webhooks');
  }

  get(webhookId: string): Promise<T.Webhook> {
    return this.client.request('GET', `/v1/webhooks/${seg(webhookId)}`);
  }

  update(webhookId: string, updates: T.UpdateWebhookRequest): Promise<T.Webhook> {
    return this.client.request('PATCH', `/v1/webhooks/${seg(webhookId)}`, updates);
  }

  delete(webhookId: string): Promise<void> {
    return this.client.request('DELETE', `/v1/webhooks/${seg(webhookId)}`);
  }

  /** Deliver a `webhook.test` event now and return the delivery record, with your endpoint's status code. */
  test(webhookId: string): Promise<T.WebhookTestResponse> {
    return this.client.request('POST', `/v1/webhooks/${seg(webhookId)}/test`);
  }

  /** The 50 most recent delivery attempts to the endpoint, newest first. */
  listDeliveries(webhookId: string): Promise<T.WebhookDeliveryList> {
    return this.client.request('GET', `/v1/webhooks/${seg(webhookId)}/deliveries`);
  }
}

class OrganizationsResource {
  constructor(private client: Saturday) {}

  create(org: T.CreateOrganizationRequest): Promise<T.Organization> {
    return this.client.request('POST', '/v1/organizations', org);
  }

  /** One page of organizations, newest first: `limit` 1 to 200 (default 50). Pass `pagination.next_cursor` back as `cursor`. */
  list(params?: { limit?: number; cursor?: string }): Promise<T.OrganizationListResponse> {
    return this.client.request('GET', withQuery('/v1/organizations', { limit: params?.limit, cursor: params?.cursor }));
  }

  get(orgId: string): Promise<T.Organization> {
    return this.client.request('GET', `/v1/organizations/${seg(orgId)}`);
  }

  update(orgId: string, updates: Partial<T.CreateOrganizationRequest>): Promise<T.Organization> {
    return this.client.request('PATCH', `/v1/organizations/${seg(orgId)}`, updates);
  }

  addMember(orgId: string, member: T.AddMemberRequest): Promise<T.OrganizationMember> {
    return this.client.request('POST', `/v1/organizations/${seg(orgId)}/members`, member);
  }

  listMembers(orgId: string): Promise<T.OrganizationMembersResponse> {
    return this.client.request('GET', `/v1/organizations/${seg(orgId)}/members`);
  }

  removeMember(orgId: string, memberId: string): Promise<void> {
    return this.client.request('DELETE', `/v1/organizations/${seg(orgId)}/members/${seg(memberId)}`);
  }

  /** Set the organization's checkout discount, replacing any active one. */
  setOffer(orgId: string, offer: T.OrganizationOfferRequest): Promise<T.OrganizationOffer> {
    return this.client.request('PUT', `/v1/organizations/${seg(orgId)}/offer`, offer);
  }

  /** The active offer. 404 `org_offer_not_found` when there is none. */
  getOffer(orgId: string): Promise<T.OrganizationOffer> {
    return this.client.request('GET', `/v1/organizations/${seg(orgId)}/offer`);
  }

  deleteOffer(orgId: string): Promise<void> {
    return this.client.request('DELETE', `/v1/organizations/${seg(orgId)}/offer`);
  }

  /**
   * Create a seat subscription. Seat subscriptions are set up with Saturday: without an
   * allowance on your account this is refused with 403 `organization_subscription_restricted`.
   */
  createSubscription(orgId: string, sub: T.CreateOrganizationSubscriptionRequest): Promise<T.OrganizationSubscription> {
    return this.client.request('POST', `/v1/organizations/${seg(orgId)}/subscriptions`, sub);
  }

  listSubscriptions(orgId: string): Promise<T.OrganizationSubscriptionListResponse> {
    return this.client.request('GET', `/v1/organizations/${seg(orgId)}/subscriptions`);
  }

  updateSubscription(orgId: string, subId: string, updates: T.UpdateOrganizationSubscriptionRequest): Promise<T.OrganizationSubscription> {
    return this.client.request('PATCH', `/v1/organizations/${seg(orgId)}/subscriptions/${seg(subId)}`, updates);
  }

  /** License athletes on a seat subscription; each license gives that athlete the full tier. */
  addLicenses(orgId: string, subId: string, licenses: T.LicenseInput[]): Promise<T.LicenseListResponse> {
    return this.client.request('POST', `/v1/organizations/${seg(orgId)}/subscriptions/${seg(subId)}/licenses`, { licenses });
  }

  listLicenses(orgId: string, subId: string): Promise<T.LicenseListResponse> {
    return this.client.request('GET', `/v1/organizations/${seg(orgId)}/subscriptions/${seg(subId)}/licenses`);
  }

  removeLicense(orgId: string, subId: string, athleteId: string): Promise<void> {
    return this.client.request('DELETE', `/v1/organizations/${seg(orgId)}/subscriptions/${seg(subId)}/licenses/${seg(athleteId)}`);
  }
}

/** Test environment only (`sk_test_` keys). In production these routes answer 404. */
class TestingResource {
  constructor(private client: Saturday) {}

  /**
   * Give the athlete a simulated Saturday subscription (`active: true`) or take it away. A key marks
   * at most 10 athletes a UTC day (marking one already marked today again is free); past that it
   * throws a `RateLimitError` with code `simulated_subscriber_daily_limit_reached` and `resetsAt`.
   * Each simulated subscriber gets up to 100 exact answers over 3 distinct profiles; past either,
   * answers are ranges with `simulated_limit_reached`. These are the API's defaults.
   */
  simulateSubscription(athleteId: string, active = true): Promise<T.SimulateSubscriptionResponse> {
    return this.client.request('POST', `/v1/test/athletes/${seg(athleteId)}/simulate-subscription`, { active });
  }
}

class MetaResource {
  constructor(private client: Saturday) {}

  /** The routes and features this key can see, and how a key is had (`get_a_key`). */
  discovery(): Promise<T.DiscoveryResponse> {
    return this.client.request('GET', '/v1/');
  }

  /** Every error code the API can return, with its HTTP status and whether to retry it automatically (`retryable`). */
  errors(): Promise<T.ErrorCatalogResponse> {
    return this.client.request('GET', '/v1/errors');
  }

  health(): Promise<T.HealthResponse> {
    return this.client.request('GET', '/v1/health');
  }
}

/**
 * Behind a feature gate. Until knowledge is open for your key, each call throws: a `NotFoundError`
 * (404) while the feature is in stealth, a `PermissionError` (403 `feature_alpha`) while it is in
 * alpha. `meta.discovery()` lists the features that are out of stealth.
 */
class KnowledgeResource {
  constructor(private client: Saturday) {}

  search(req: T.KnowledgeSearchRequest): Promise<unknown> {
    return this.client.request('POST', '/v1/knowledge/search', req);
  }

  listTopics(): Promise<unknown> {
    return this.client.request('GET', '/v1/knowledge/topics');
  }

  getArticle(articleId: string): Promise<unknown> {
    return this.client.request('GET', `/v1/knowledge/articles/${seg(articleId)}`);
  }
}

/**
 * Coach API resource — `/v1/coach/*`.
 *
 * READS scope to the coach's own roster (every `athleteUid` is roster-confined;
 * a non-roster athlete returns a 404 NotFoundError). WRITES only ever touch the
 * coach's OWN config — athlete fueling data is read-only via this API.
 *
 * Coach API keys are closed for now: a `cp_` key is refused with a `PermissionError`
 * (`coach_keys_closed`). Write to api@saturday.fit to ask about access. The API needs Pro Coach or
 * higher: below it, a key is refused with `coach_tier_required` and an OAuth token gets a
 * `NotFoundError`.
 *
 * @example
 * ```typescript
 * // Coach API key (cp_live_...) is passed as apiKey:
 * const saturday = new Saturday({ apiKey: 'cp_live_...' });
 * const digest = await saturday.coach.rosterDigest({ window: 7 });
 * await saturday.coach.applyPreset({ scope: 'overall', preset: 'balanced' });
 * ```
 */
class CoachResource {
  constructor(private client: Saturday) {}

  // --- Reads ---

  /** List the roster with per-athlete needs-attention markers. */
  async roster(params?: { window?: CoachWindow }): Promise<Roster> {
    return this.client.request('GET', withQuery('/v1/coach/roster', { window: params?.window }));
  }

  /** The flagged-only digest: only athletes who crossed a concern bar this window. */
  async rosterDigest(params?: { window?: CoachWindow }): Promise<RosterDigest> {
    return this.client.request('GET', withQuery('/v1/coach/roster/digest', { window: params?.window }));
  }

  /** One athlete's in-window fueling rollup + concern summary (roster-confined). */
  async fuelingRollup(athleteUid: string, params?: { window?: CoachWindow; focus?: CoachFocus }): Promise<FuelingRollup> {
    return this.client.request('GET', `/v1/coach/athletes/${seg(athleteUid)}/fueling-rollup${coachQuery(params)}`);
  }

  /** The AI fueling report (narrative + structured). Pass `refresh: true` to force regeneration. */
  async report(athleteUid: string, params?: { window?: CoachWindow; focus?: CoachFocus; refresh?: boolean }): Promise<AthleteReport> {
    const q = new URLSearchParams();
    if (params?.window) q.set('window', String(params.window));
    if (params?.focus) q.set('focus', params.focus);
    if (params?.refresh) q.set('refresh', 'true');
    const qs = q.toString();
    return this.client.request('GET', `/v1/coach/athletes/${seg(athleteUid)}/report${qs ? '?' + qs : ''}`);
  }

  /** The report as a downloadable PDF (returns the raw bytes). */
  async reportPdf(athleteUid: string, params?: { window?: CoachWindow; focus?: CoachFocus }): Promise<ArrayBuffer> {
    const q = new URLSearchParams({ format: 'pdf' });
    if (params?.window) q.set('window', String(params.window));
    if (params?.focus) q.set('focus', params.focus);
    return this.client.request('GET', `/v1/coach/athletes/${seg(athleteUid)}/report?${q}`, undefined, 'arrayBuffer');
  }

  /** Drill into one session by activity id (planned-vs-actual + markers). */
  async sessionDetail(athleteUid: string, activityId: string): Promise<SessionDetail> {
    return this.client.request('GET', `/v1/coach/athletes/${seg(athleteUid)}/sessions/${seg(activityId)}`);
  }

  // --- Config: alert rules ---

  /** Read the alert rules set at exactly one scope (not the merged resolution). */
  async getNotificationRules(params?: { scope?: CoachScope; scopeId?: string }): Promise<AlertRulesDoc> {
    return this.client.request('GET', `/v1/coach/config/notification-rules${scopeQuery(params)}`);
  }

  /** Replace the alert rules at a scope (idempotent upsert — re-running the same set is a no-op). */
  async setNotificationRules(scope: CoachScope, rules: AlertRulesDoc, scopeId?: string): Promise<{ ok: boolean; scope: string }> {
    return this.client.request('PUT', '/v1/coach/config/notification-rules', { scope, scope_id: scopeId, rules });
  }

  /** Apply a named preset (`hands_off` / `balanced` / `hands_on`) at a scope. */
  async applyPreset(opts: { scope: CoachScope; preset: CoachPreset; scopeId?: string }): Promise<{ ok: boolean; preset: string }> {
    return this.client.request('POST', '/v1/coach/config/preset', { scope: opts.scope, scope_id: opts.scopeId, preset: opts.preset });
  }

  // --- Config: AI report + concern settings ---

  /** Read the AI-report + concern-threshold settings at a scope. */
  async getReportSettings(params?: { scope?: CoachScope; scopeId?: string }): Promise<CoachReportSettings> {
    return this.client.request('GET', `/v1/coach/config/report-settings${scopeQuery(params)}`);
  }

  /** Upsert AI-report + concern-threshold settings at a scope (unset fields fall through). */
  async setReportSettings(scope: CoachScope, settings: CoachReportSettings, scopeId?: string): Promise<{ ok: boolean; scope: string }> {
    return this.client.request('PUT', '/v1/coach/config/report-settings', { scope, scope_id: scopeId, settings });
  }

  // --- Webhooks ---

  /** List the coach's webhook endpoints (secrets never returned). */
  async listWebhooks(): Promise<{ endpoints: CoachWebhookEndpoint[] }> {
    return this.client.request('GET', '/v1/coach/webhooks');
  }

  /**
   * Register a webhook endpoint. The signing secret is returned once: store it. Leave `events` out
   * (or empty) for `concern.detected` and `athlete.needs_attention`; `['*']` subscribes to every
   * coach event, `coach.message.sent` included.
   */
  async registerWebhook(url: string, events?: CoachWebhookEvent[]): Promise<CoachWebhookWithSecret> {
    return this.client.request('POST', '/v1/coach/webhooks', { url, events });
  }

  /** Delete a webhook endpoint by id. */
  async deleteWebhook(id: string): Promise<{ ok: boolean }> {
    return this.client.request('DELETE', `/v1/coach/webhooks/${seg(id)}`);
  }

  /** Disable a webhook endpoint (stops delivery without deleting it). */
  async disableWebhook(id: string): Promise<{ ok: boolean; active: boolean }> {
    return this.client.request('POST', `/v1/coach/webhooks/${seg(id)}/disable`);
  }

  /** Re-enable a previously disabled webhook endpoint. */
  async enableWebhook(id: string): Promise<{ ok: boolean; active: boolean }> {
    return this.client.request('POST', `/v1/coach/webhooks/${seg(id)}/enable`);
  }

  // --- Billing (read-only; the key must carry billing:read) ---

  /** The live seat picture. Pass `orgId` to read the coach's organization as payer. */
  async seatState(params?: { orgId?: string }): Promise<CoachSeatState> {
    const qs = params?.orgId ? `?org_id=${encodeURIComponent(params.orgId)}` : '';
    return this.client.request('GET', `/v1/coach/billing/seat-state${qs}`);
  }

  /** One page of the coach's financial ledger, newest first. Pass `next_cursor` back as `cursor`. */
  async ledger(params?: { view?: CoachLedgerView; limit?: number; cursor?: string }): Promise<CoachLedgerPage> {
    const q = new URLSearchParams();
    if (params?.view) q.set('view', params.view);
    if (params?.limit !== undefined) q.set('limit', String(params.limit));
    if (params?.cursor) q.set('cursor', params.cursor);
    const qs = q.toString();
    return this.client.request('GET', `/v1/coach/billing/ledger${qs ? '?' + qs : ''}`);
  }

  /** The coach's active tier subscriptions and access status. */
  async tierStatus(): Promise<CoachTierStatus> {
    return this.client.request('GET', '/v1/coach/billing/tier-status');
  }

  /** Stripe Connect account status plus this month's and lifetime totals. */
  async connectSummary(): Promise<CoachConnectSummary> {
    return this.client.request('GET', '/v1/coach/billing/connect/summary');
  }

  /** Earnings totals across settled charges plus the most recent per-charge breakdowns. */
  async connectEarnings(): Promise<CoachConnectEarnings> {
    return this.client.request('GET', '/v1/coach/billing/connect/earnings');
  }

  /** One page of Connect charges, newest first. Pass `next_cursor` back as `cursor`. */
  async connectTransactions(params?: { limit?: number; cursor?: string }): Promise<CoachConnectChargesPage> {
    const q = new URLSearchParams();
    if (params?.limit !== undefined) q.set('limit', String(params.limit));
    if (params?.cursor) q.set('cursor', params.cursor);
    const qs = q.toString();
    return this.client.request('GET', `/v1/coach/billing/connect/transactions${qs ? '?' + qs : ''}`);
  }

  /** Every billing arrangement the coach has configured, in any status. */
  async connectArrangements(): Promise<CoachConnectArrangements> {
    return this.client.request('GET', '/v1/coach/billing/connect/arrangements');
  }
}

/** Build the ?window=&focus= query for a coach per-athlete read. */
function coachQuery(params?: { window?: CoachWindow; focus?: CoachFocus }): string {
  const q = new URLSearchParams();
  if (params?.window) q.set('window', String(params.window));
  if (params?.focus) q.set('focus', params.focus);
  const qs = q.toString();
  return qs ? '?' + qs : '';
}

/** Build the ?scope=&scope_id= query for a coach config read. */
function scopeQuery(params?: { scope?: CoachScope; scopeId?: string }): string {
  const q = new URLSearchParams();
  if (params?.scope) q.set('scope', params.scope);
  if (params?.scopeId) q.set('scope_id', params.scopeId);
  const qs = q.toString();
  return qs ? '?' + qs : '';
}
