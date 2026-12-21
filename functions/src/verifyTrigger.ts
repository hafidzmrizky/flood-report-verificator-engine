export interface TriggerLogger {
  info: (message: string, data?: Record<string, unknown>) => void;
  warn: (message: string, data?: Record<string, unknown>) => void;
  error: (message: string, data?: Record<string, unknown>) => void;
}

export interface TriggerVerificationInput {
  reportId: string;
  status?: unknown;
  fetchFn?: typeof fetch;
  env?: Record<string, string | undefined>;
  logger?: TriggerLogger;
}

export interface TriggerVerificationResult {
  called: boolean;
  reason?: string;
  httpStatus?: number;
  body?: unknown;
}

const REQUEST_TIMEOUT_MS = 150_000;

/**
 * trigger flood verificator api for new report~!
 * @param {TriggerVerificationInput} input param and dependencies
 * @return {Promise<TriggerVerificationResult>} result
 */
export async function triggerReportVerification(
  input: TriggerVerificationInput
): Promise<TriggerVerificationResult> {
  const log = input.logger ?? console;
  const env = input.env ?? process.env;
  const fetchFn = input.fetchFn ?? fetch;

  if (
    typeof input.status === "string" &&
    input.status !== "pending_verification"
  ) {
    log.info("skippin report verification: status is not pending", {
      reportId: input.reportId,
      status: input.status,
    });
    return {
      called: false,
      reason: "status_not_pending",
    };
  }

  const secretKey = env.TRUSTED_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new Error(
      "TRUSTED_SECRET_KEY is not configured in functions/.env."
    );
  }

  const rawBaseUrl = env.VERIFICATOR_API_BASE_URL?.trim()
  if (!rawBaseUrl) {
    throw new Error(
      "VERIFICATOR_API_BASE_URL is not configured in functions/.env."
    );
  }

  const baseUrl = rawBaseUrl.replace(/\/+$/, "");
  const encodedId = encodeURIComponent(input.reportId);
  const targetUrl = `${baseUrl}/verify/${encodedId}`;

  log.info("Calling flood verificator API for new report", {
    reportId: input.reportId,
    targetUrl,
  });

  const response = await fetchFn(targetUrl, {
    method: "POST",
    headers: {
      "x-trusted-secret": secretKey,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const rawBody = await response.text();
  let parsedBody: unknown = rawBody;
  if (rawBody.length > 0) {
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      parsedBody = rawBody;
    }
  }

  if (response.status === 409) {
    log.warn("Another verification run has locked the report", {
      reportId: input.reportId,
      httpStatus: response.status,
      body: parsedBody,
    });
    return {
      called: true,
      httpStatus: response.status,
      body: parsedBody,
    };
  }

  if (!response.ok) {
    log.error("Flood verificator API sends non-OK (check pls)", {
      reportId: input.reportId,
      httpStatus: response.status,
      body: parsedBody,
    });
    throw new Error(
      `Verificator API failed with HTTP Code ${response.status}: ${rawBody}`
    );
  }

  log.info("Flood Verification Task Completed >.<", {
    reportId: input.reportId,
    httpStatus: response.status,
    body: parsedBody,
  });

  return {
    called: true,
    httpStatus: response.status,
    body: parsedBody,
  };
}
