import http from 'node:http';

export interface ServiceHealth {
  /** Whether the server answered `/api/health` in time. */
  responding: boolean;
  /** What happened, for the operator: the status it answered, or why it did not. */
  detail: string;
}

const SERVICE_HEALTH_TIMEOUT_MS = 3_000;
const MAX_HEALTH_BODY_LENGTH = 64 * 1024;

/**
 * Ask a running server whether it answers. launchd reports a process that is
 * alive, which a server frozen in a blocking call still is; only a request
 * shows whether it serves.
 */
export function probeServiceHealth(
  host: string,
  port: number,
  timeoutMs: number = SERVICE_HEALTH_TIMEOUT_MS,
): Promise<ServiceHealth> {
  return new Promise(resolve => {
    let settled = false;
    let answered: ServiceHealth | undefined;
    const finish = (health: ServiceHealth) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(health);
    };
    const request = http.get({ host, port, path: '/api/health' }, response => {
      if (response.statusCode !== 200) {
        finish({ responding: false, detail: `answered /api/health with HTTP ${response.statusCode}` });
        response.destroy();
        return;
      }
      const live = { responding: true, detail: 'answered /api/health' };
      answered = live;
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > MAX_HEALTH_BODY_LENGTH) {
          finish(live);
          response.destroy();
        }
      });
      response.on('end', () => {
        let detail = live.detail;
        try {
          const payload = JSON.parse(body) as { startup?: { ready?: boolean; error?: unknown } } | null;
          const startup = payload?.startup;
          const error = typeof startup?.error === 'string' ? startup.error.trim() : '';
          if (error) {
            detail += ` (warmup failed: ${error})`;
          } else if (startup?.ready === false) {
            detail += ' (warming up)';
          }
        } catch {
          finish(live);
          return;
        }
        finish({ ...live, detail });
      });
      response.on('error', () => finish(live));
    });
    const deadline = setTimeout(() => {
      finish(answered ?? { responding: false, detail: `did not answer /api/health within ${timeoutMs / 1000}s` });
      request.destroy();
    }, timeoutMs);
    request.on('error', (error: NodeJS.ErrnoException) => {
      finish(answered ?? { responding: false, detail: error.code === 'ECONNREFUSED' ? `nothing listens on ${host}:${port}` : `request failed: ${error.message}` });
    });
  });
}
