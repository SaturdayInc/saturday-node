// The entry Node loads for `import` from an ES module. The build in dist/ is CommonJS, whose
// default import under Node's own ES modules is the module object; this gives `import Saturday
// from '@saturdayinc/sdk'` the client class there too.
import cjs from '../dist/index.js';

export const {
  Saturday,
  SaturdayError,
  AuthenticationError,
  PermissionError,
  RateLimitError,
  ValidationError,
  NotFoundError,
  ConflictError,
  DAILY_LIMIT_CODES,
  MAX_RETRY_WAIT_SECONDS,
  verifyWebhookSignature,
  constructWebhookEvent,
  WebhookSignatureError,
  WEBHOOK_SIGNATURE_HEADER,
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
} = cjs;
export default cjs.Saturday;
