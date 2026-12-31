// The one typed client of ApiMap. The token comes from bootstrap and stays in memory.
import {apiPath, ERROR_CODES, type ApiRequest, type ApiResponse, type ApiRoute, type ErrorCode} from '../../shared/app-api.js';
import {common, errorWords} from '../i18n/common.js';
import type {Lang} from '../i18n/dict.js';

type PathParams<K extends ApiRoute> = Parameters<typeof apiPath<K>> extends [K, infer P] ? P : never;
/** request is the body, or the query of a GET. */
type Options<K extends ApiRoute> = ([PathParams<K>] extends [never] ? {params?: never} : {params: PathParams<K>})
  & (ApiRequest<K> extends null ? {request?: never} : {request: ApiRequest<K>});

/** status 0: the server was not reached. */
export class ApiFailure extends Error {
  constructor(message: string, readonly code: ErrorCode | undefined, readonly status: number) {super(message);}
}
/** English is translated by code. Korean and unknown codes keep the server's sentence. */
export function errorText(error: unknown, lang: Lang): string {
  if (!(error instanceof ApiFailure)) return common[lang].failed;
  if (error.status === 0) return common[lang].offline;
  const known = error.code && errorWords[lang][error.code];
  return (lang === 'en' && known) || error.message || known || common[lang].failed;
}

export function createClient({base = '', headers = {}}: {base?: string; headers?: Record<string, string>} = {}) {
  let cached: Promise<string> | null = null;
  // A read is asked once more: a kept-alive connection dies with a restarted server.
  async function exchange(url: string, init: RequestInit) {
    for (let attempt = 0; ; attempt++) {
      try {return await fetch(url, init);}
      catch {if (attempt || (init.method ?? 'GET') !== 'GET') throw new ApiFailure('', undefined, 0);}
    }
  }
  function token(): Promise<string> {
    cached ??= exchange(base + '/api/bootstrap', {headers}).then(async response => {
      const value = await response.json().catch(() => null) as {token?: unknown} | null;
      if (!response.ok || typeof value?.token !== 'string') throw new ApiFailure('', undefined, response.status);
      return value.token;
    }).catch(error => {cached = null; throw error;});
    return cached;
  }
  /** The server restarted: the next call reads a new token. */
  const forget = () => {cached = null;};

  async function call<K extends ApiRoute>(route: K,
    ...[options]: Record<string, never> extends Options<K> ? [options?: Options<K>] : [options: Options<K>]): Promise<ApiResponse<K>> {
    const {params, request} = (options ?? {}) as {params?: Record<string, string>; request?: Record<string, unknown>};
    const {method, path} = (apiPath as (route: ApiRoute, params?: Record<string, string>) => {method: string; path: string})(route, params), get = method === 'GET';
    const query = new URLSearchParams(Object.entries(get ? request ?? {} : {}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();
    for (let attempt = 0; ; attempt++) {
      const response = await exchange(base + path + (query ? '?' + query : ''), {method,
        headers: {...headers, 'x-agent-world-token': await token(), ...(get ? {} : {'content-type': 'application/json'})},
        ...(get ? {} : {body: JSON.stringify(request ?? {})})});
      // A refused token means nothing was done, so asking again is safe.
      if (response.status === 403 && attempt === 0) {forget(); continue;}
      const value = await response.json().catch(() => null) as any;
      // Onboarding and sign-in routes refuse as {ok: false, error}; the caller reads that.
      if (value && (response.ok || value.ok === false)) return value;
      throw new ApiFailure(typeof value?.error === 'string' ? value.error : '',
        ERROR_CODES.includes(value?.code) ? value.code : undefined, response.status);
    }
  }
  return {call, token, forget};
}
export type Client = ReturnType<typeof createClient>;
