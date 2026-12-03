import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { types } from 'node:util';
import zlib from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';
import axios, { type AxiosRequestConfig } from 'axios';
import { diagnosticError, safeDiagnosticText, upstreamResponse } from './diagnostics';
import { createLxSandbox, toHostPlainData, toNodeBuffer, type LxSandbox } from './sandbox';
import { getRequestContext, runWithRequestContext } from '../../core/RequestContext';
import type {
  LxLogLevel,
  LxScriptInfo,
  LxWorkerInvocation
} from './types';

type WorkerInput = {
  script: string;
  sourceInfo: LxScriptInfo;
};

type InvokeMessage = {
  type: 'invoke';
  requestId: string;
  invocation: Omit<LxWorkerInvocation, 'timeoutMs'>;
};

type CancelMessage = {
  type: 'cancel';
  requestId: string;
};

type StopMessage = {
  type: 'stop';
};

type ParentMessage = InvokeMessage | CancelMessage | StopMessage;

type LxRequestOptions = {
  method?: string;
  timeout?: number;
  headers?: Record<string, unknown>;
  body?: unknown;
  form?: Record<string, unknown>;
  formData?: Record<string, unknown>;
};

type LxRequestCallback = (error: unknown, response: unknown, body: unknown) => void;

const input = workerData as WorkerInput;
if (!parentPort) throw new Error('LX source worker requires a parent port');
const port = parentPort;

const EVENT_NAMES = {
  request: 'request',
  inited: 'inited',
  updateAlert: 'updateAlert'
} as const;
const SUPPORTED_EVENTS = new Set(Object.values(EVENT_NAMES));
const DEFAULT_USER_AGENT = 'lx-music-request';

type InvocationContext = { requestId: string; invocation: InvokeMessage['invocation']; upstream: Record<string, unknown>[] };
const invocationContext = new AsyncLocalStorage<InvocationContext>();
const invocationRequests = new Map<string, Set<AbortController>>();
const allRequests = new Set<AbortController>();
let requestHandler: ((data: unknown) => unknown) | undefined;
let initialized = false;
let updateAlertSent = false;
let sandbox: LxSandbox;

function safeLogValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || value.message;
  if (Buffer.isBuffer(value)) return `<Buffer ${value.toString('hex').slice(0, 128)}>`;
  if (ArrayBuffer.isView(value)) {
    return `<Buffer ${toNodeBuffer(value).toString('hex').slice(0, 128)}>`;
  }

  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return item.toString();
      if (typeof item === 'object' && item !== null) {
        if (seen.has(item)) return '[Circular]';
        seen.add(item);
      }
      return item;
    });
  } catch {
    return String(value);
  }
}

function emitLog(level: LxLogLevel, args: unknown[]): void {
  const context = invocationContext.getStore();
  // 请求过程由宿主在完成后统一记录，插件输出只用于失败诊断。
  if (context) {
    if (level === 'error' || level === 'warn') {
      context.upstream.push({ message: args.map(safeLogValue).map(safeDiagnosticText).join(' ').slice(0, 1024) });
      if (context.upstream.length > 5) context.upstream.shift();
    }
    return;
  }
  const message = args.map(safeLogValue).map(safeDiagnosticText).join(' ').slice(0, 4096);
  port.postMessage({ type: 'log', level, message, context: getRequestContext() });
}

function sourceConsole() {
  return {
    debug: (...args: unknown[]) => emitLog('debug', args),
    log: (...args: unknown[]) => emitLog('info', args),
    info: (...args: unknown[]) => emitLog('info', args),
    warn: (...args: unknown[]) => emitLog('warn', args),
    error: (...args: unknown[]) => emitLog('error', args),
    group: (...args: unknown[]) => emitLog('info', args),
    groupCollapsed: (...args: unknown[]) => emitLog('info', args),
    groupEnd: () => undefined
  };
}

function registerController(controller: AbortController): () => void {
  allRequests.add(controller);
  const invocationId = invocationContext.getStore()?.requestId;
  if (invocationId) {
    const controllers = invocationRequests.get(invocationId) ?? new Set<AbortController>();
    controllers.add(controller);
    invocationRequests.set(invocationId, controllers);
  }

  return () => {
    allRequests.delete(controller);
    if (!invocationId) return;
    const controllers = invocationRequests.get(invocationId);
    controllers?.delete(controller);
    if (controllers?.size === 0) invocationRequests.delete(invocationId);
  };
}

function cancelInvocation(requestId: string): void {
  const controllers = invocationRequests.get(requestId);
  if (!controllers) return;
  for (const controller of controllers) controller.abort();
  invocationRequests.delete(requestId);
}

function normalizeHeaders(raw: Record<string, unknown> | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined || value === null) continue;
      headers[key] = String(value);
    }
  }
  if (!Object.keys(headers).some((key) => key.toLowerCase() === 'user-agent')) {
    headers['User-Agent'] = DEFAULT_USER_AGENT;
  }
  return headers;
}

function normalizeResponseHeaders(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const maybeJson = raw as { toJSON?: () => Record<string, unknown> };
  const plain = typeof maybeJson.toJSON === 'function' ? maybeJson.toJSON() : { ...(raw as Record<string, unknown>) };
  return toHostPlainData(plain) as Record<string, unknown>;
}

function normalizeFormData(value: Record<string, unknown>): FormData {
  const data = new FormData();
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || entry === null) continue;
    if (Buffer.isBuffer(entry) || ArrayBuffer.isView(entry)) {
      data.append(key, new Blob([toNodeBuffer(entry)]), key);
    } else {
      data.append(key, String(entry));
    }
  }
  return data;
}

function normalizeBody(value: unknown): unknown {
  if (value === undefined || value === null || typeof value === 'string') return value;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) {
    return toNodeBuffer(value);
  }
  if (typeof value === 'object') {
    return toHostPlainData(value);
  }
  return value;
}

function parseResponseBody(raw: Buffer): unknown {
  const text = raw.toString();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function bufferFrom(...args: unknown[]): Buffer {
  const [first, second, third] = args;
  if (typeof first === 'string') {
    return typeof second === 'string'
      ? Buffer.from(first, second as BufferEncoding)
      : Buffer.from(first);
  }
  if (Buffer.isBuffer(first)) {
    return Buffer.from(first);
  }
  if (ArrayBuffer.isView(first)) {
    return Buffer.from(first.buffer, first.byteOffset, first.byteLength);
  }
  if (types.isAnyArrayBuffer(first)) {
    return Buffer.from(
      first as ArrayBuffer,
      typeof second === 'number' ? second : 0,
      typeof third === 'number' ? third : undefined
    );
  }
  if (Array.isArray(first)) {
    return Buffer.from(first);
  }
  return toNodeBuffer(first);
}

function lxRequest(
  url: string,
  optionsOrCallback?: unknown,
  callbackArg?: unknown
): () => void {
  let options: LxRequestOptions = {};
  let callback: LxRequestCallback | undefined;
  if (typeof optionsOrCallback === 'function') {
    callback = optionsOrCallback as LxRequestCallback;
  } else {
    if (optionsOrCallback && typeof optionsOrCallback === 'object') {
      options = optionsOrCallback as LxRequestOptions;
    }
    if (typeof callbackArg === 'function') {
      callback = callbackArg as LxRequestCallback;
    }
  }

  const controller = new AbortController();
  const unregister = registerController(controller);
  const timeout = typeof options.timeout === 'number' && options.timeout > 0
    ? Math.min(options.timeout, 60_000)
    : 60_000;
  const headers = normalizeHeaders(options.headers);
  let data: unknown = normalizeBody(options.body);

  if (data === undefined && options.form && typeof options.form === 'object') {
    const entries: Array<[string, string]> = Object.entries(options.form).flatMap(
      ([key, value]): Array<[string, string]> => value === undefined || value === null
        ? []
        : [[key, String(value)]]
    );
    data = new URLSearchParams(entries);
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
  } else if (data === undefined && options.formData && typeof options.formData === 'object') {
    data = normalizeFormData(options.formData);
  }

  const requestConfig: AxiosRequestConfig = {
    url,
    method: options.method ?? 'get',
    headers,
    data,
    timeout,
    signal: controller.signal,
    responseType: 'arraybuffer',
    maxRedirects: 5,
    maxContentLength: 20 * 1024 * 1024,
    validateStatus: () => true
  };

  void axios.request<ArrayBuffer>(requestConfig).then((response) => {
    const raw = Buffer.from(response.data);
    const body = parseResponseBody(raw);
    const context = invocationContext.getStore();
    if (context) {
      context.upstream.push(upstreamResponse(response.status, body));
      if (context.upstream.length > 5) context.upstream.shift();
    }
    if (!callback) return;
    const responsePayload = {
      statusCode: response.status,
      statusMessage: response.statusText,
      headers: normalizeResponseHeaders(response.headers),
      bytes: raw.byteLength,
      raw,
      body
    };
    sandbox.invokeCallback(callback, [null, responsePayload, body]);
  }).catch((error: unknown) => {
    const context = invocationContext.getStore();
    if (context) {
      context.upstream.push(diagnosticError(error));
      if (context.upstream.length > 5) context.upstream.shift();
    }
    if (!callback) return;
    sandbox.invokeCallback(callback, [error, null, null]);
  }).finally(unregister);

  return () => controller.abort();
}

const lxApi = {
  EVENT_NAMES,
  request: lxRequest,
  send(eventName: string, data?: unknown): Promise<void> {
    if (!SUPPORTED_EVENTS.has(eventName as typeof EVENT_NAMES[keyof typeof EVENT_NAMES])) {
      return Promise.reject(new Error(`The event is not supported: ${eventName}`));
    }
    if (eventName === EVENT_NAMES.inited) {
      if (initialized) return Promise.reject(new Error('Script is inited'));
      initialized = true;
      port.postMessage({
        type: 'initialized',
        data: toHostPlainData(data),
        hasRequestHandler: typeof requestHandler === 'function'
      });
      return Promise.resolve();
    }
    if (eventName === EVENT_NAMES.updateAlert) {
      if (updateAlertSent) {
        return Promise.reject(new Error('The update alert can only be called once.'));
      }
      updateAlertSent = true;
      emitLog('info', ['updateAlert', toHostPlainData(data)]);
      return Promise.resolve();
    }
    return Promise.reject(new Error(`Unknown event name: ${eventName}`));
  },
  on(eventName: string, handler: (data: unknown) => unknown): Promise<void> {
    if (eventName !== EVENT_NAMES.request) {
      return Promise.reject(new Error(`The event is not supported: ${eventName}`));
    }
    if (typeof handler !== 'function') {
      return Promise.reject(new Error('Event handler must be a function'));
    }
    requestHandler = handler;
    return Promise.resolve();
  },
  utils: {
    crypto: {
      aesEncrypt(buffer: unknown, mode: string, key: unknown, iv: unknown) {
        const normalizedKey = typeof key === 'string' ? key : toNodeBuffer(key);
        const normalizedIv = iv === null || iv === undefined ? '' : typeof iv === 'string' ? iv : toNodeBuffer(iv);
        const cipher = crypto.createCipheriv(mode, normalizedKey, normalizedIv);
        return Buffer.concat([cipher.update(toNodeBuffer(buffer)), cipher.final()]);
      },
      rsaEncrypt(buffer: unknown, key: unknown) {
        const inputBuffer = toNodeBuffer(buffer);
        const padded = Buffer.concat([Buffer.alloc(Math.max(0, 128 - inputBuffer.length)), inputBuffer]);
        const normalizedKey = typeof key === 'string' ? key : toNodeBuffer(key);
        return crypto.publicEncrypt({ key: normalizedKey, padding: crypto.constants.RSA_NO_PADDING }, padded);
      },
      randomBytes(size: number) {
        return crypto.randomBytes(size);
      },
      md5(value: unknown) {
        return crypto.createHash('md5').update(typeof value === 'string' ? value : toNodeBuffer(value)).digest('hex');
      }
    },
    buffer: {
      from: bufferFrom,
      bufToString(buffer: unknown, format?: BufferEncoding) {
        return toNodeBuffer(buffer, 'binary').toString(format);
      }
    },
    zlib: {
      inflate(buffer: unknown) {
        return new Promise<Buffer>((resolve, reject) => {
          zlib.inflate(toNodeBuffer(buffer), (error, data) => error ? reject(error) : resolve(data));
        });
      },
      deflate(buffer: unknown) {
        return new Promise<Buffer>((resolve, reject) => {
          zlib.deflate(toNodeBuffer(buffer), (error, data) => error ? reject(error) : resolve(data));
        });
      }
    }
  },
  currentScriptInfo: {
    ...input.sourceInfo,
    rawScript: input.script
  },
  version: '2.0.0',
  env: 'desktop'
};

sandbox = createLxSandbox({
  console: sourceConsole(),
  lxApi
});

port.on('message', (message: ParentMessage) => {
  if (message.type === 'cancel') {
    cancelInvocation(message.requestId);
    return;
  }
  if (message.type === 'stop') {
    sandbox.clearTimers();
    for (const controller of allRequests) controller.abort();
    process.exit(0);
  }
  if (!requestHandler) {
    port.postMessage({ type: 'result', requestId: message.requestId, error: 'Request event is not defined' });
    return;
  }

  const context: InvocationContext = { requestId: message.requestId, invocation: message.invocation, upstream: [] };
  const reportError = (error: unknown): void => {
    port.postMessage({ type: 'result', requestId: message.requestId, error: { ...diagnosticError(error), upstream: context.upstream } });
  };
  runWithRequestContext(message.invocation.context, () => invocationContext.run(context, () => {
    void sandbox.invokeRequestHandler(requestHandler!, {
      source: message.invocation.source,
      action: 'musicUrl',
      info: {
        type: message.invocation.quality,
        musicInfo: message.invocation.musicInfo
      }
    }).then((value) => {
      port.postMessage({
        type: 'result',
        requestId: message.requestId,
        value: toHostPlainData(value),
        upstream: context.upstream
      });
    }).catch((error: unknown) => {
      reportError(error);
    });
  }));
});

const filename = `${input.sourceInfo.name || 'lx-source'}.js`;
void sandbox.runScript(input.script, filename).catch((error: unknown) => {
  const message = diagnosticError(error).message;
  port.postMessage({ type: 'initializationError', error: message });
});
