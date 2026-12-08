// The only provider-status table. Abstraction and synthesis both retry from these
// labels. A second copy is how synthesis kept retrying a permanent 400 after the
// fix landed in only one of them: put new HTTP classes here.

const PAYLOAD_TOO_LARGE = /too large|request payload|payload size|request entity|prompt is too long|maximum context length|exceeds the maximum number of tokens/i;

export function classifyProviderError(err) {
  if (err?.code === 'output_truncated') return 'output_truncated';
  const status = Number(err?.status || err?.statusCode || err?.response?.status || 0);
  const message = String(err?.message || err || '');
  if (err?.code === 'missing_api_key' || status === 401 || status === 403) return 'auth_error';
  if (status === 413 || PAYLOAD_TOO_LARGE.test(message)) return 'payload_too_large';
  if (status === 429 || /rate limit|overloaded/i.test(message)) return 'rate_limit';
  if ([504, 524].includes(status) || /timeout|aborted|FUNCTION_INVOCATION_TIMEOUT/i.test(message)) return 'upstream_timeout';
  if ([400, 404, 422].includes(status)) return 'invalid_request';
  return null;
}
