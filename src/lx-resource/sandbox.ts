import crypto from 'node:crypto';
import os from 'node:os';
import vm from 'node:vm';
import { types } from 'node:util';
import type { LxScriptInfo } from './types';

export interface LxSandboxConsole {
  debug: (...args: unknown[]) => void;
  log: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  group: (...args: unknown[]) => void;
  groupCollapsed: (...args: unknown[]) => void;
  groupEnd: () => void;
}

export interface LxSandboxApi {
  EVENT_NAMES: {
    readonly request: 'request';
    readonly inited: 'inited';
    readonly updateAlert: 'updateAlert';
  };
  request: (url: string, optionsOrCallback?: unknown, callback?: unknown) => () => void;
  send: (eventName: string, data?: unknown) => Promise<void>;
  on: (eventName: string, handler: (data: unknown) => unknown) => Promise<void>;
  utils: {
    crypto: {
      aesEncrypt: (buffer: unknown, mode: string, key: unknown, iv: unknown) => Uint8Array;
      rsaEncrypt: (buffer: unknown, key: unknown) => Uint8Array;
      randomBytes: (size: number) => Uint8Array;
      md5: (value: unknown) => string;
    };
    buffer: {
      from: (...args: unknown[]) => Uint8Array;
      bufToString: (buffer: unknown, format?: BufferEncoding) => string;
    };
    zlib: {
      inflate: (buffer: unknown) => Promise<Uint8Array>;
      deflate: (buffer: unknown) => Promise<Uint8Array>;
    };
  };
  currentScriptInfo: LxScriptInfo & { rawScript: string };
  version: string;
  env: string;
}

export interface LxSandbox {
  runScript(script: string, filename: string): Promise<unknown>;
  invokeRequestHandler(handler: (data: unknown) => unknown, payload: Record<string, unknown>): Promise<unknown>;
  invokeCallback(callback: (...args: unknown[]) => unknown, args: unknown[]): void;
  toVmValue(value: unknown): unknown;
  toVmError(error: unknown): Error;
  clearTimers(): void;
}

type VmHelpers = {
  runScript: (code: string) => Promise<unknown>;
  callHandler: (fn: (data: unknown) => unknown, payload: unknown) => Promise<unknown>;
  callCallback: (fn: (...args: unknown[]) => unknown, args: unknown[]) => void;
  wrapNative: <T extends (...args: any[]) => any>(fn: T) => T;
  createObject: () => Record<string, unknown>;
  createArray: () => unknown[];
  createDate: (ms: number) => Date;
  createUint8Array: (bytes: Uint8Array) => Uint8Array;
  createError: (name: string, message: string, code?: unknown, status?: unknown) => Error;
  createPromise: <T>(executor: (resolve: (value: T) => void, reject: (reason?: unknown) => void) => void) => Promise<T>;
  deepFreeze: <T>(value: T) => T;
  exposeReadonlyGlobal: (name: string, value: unknown) => void;
  initDesktopGlobals: (config: {
    userAgent: string;
    appVersion: string;
    platform: string;
    hardwareConcurrency: number;
    timeOrigin: number;
    now: () => number;
    getRandomValues: (array: NodeJS.ArrayBufferView) => NodeJS.ArrayBufferView;
    randomUUID: () => string;
    setTimeoutImpl: (cb: () => void, delay?: number) => number;
    clearTimeoutImpl: (id?: number) => void;
    setIntervalImpl: (cb: () => void, delay?: number) => number;
    clearIntervalImpl: (id?: number) => void;
    queueMicrotaskImpl: (cb: () => void) => void;
  }) => void;
};

const USER_API_HTML_FILENAME = 'user-api.html';
const USER_API_URL = 'file:///user-api.html';
const LX_DESKTOP_VERSION = '2.9.0';
const CHROME_VERSION = '120.0.6099.291';
const ELECTRON_VERSION = '28.3.3';

export function toNodeBuffer(value: unknown, stringEncoding: BufferEncoding = 'utf8'): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (types.isAnyArrayBuffer(value)) {
    return Buffer.from(value as ArrayBuffer);
  }
  if (typeof value === 'string') {
    return Buffer.from(value, stringEncoding);
  }
  if (Array.isArray(value)) {
    return Buffer.from(value);
  }
  if (value && typeof value === 'object' && 'length' in value && typeof (value as { length: unknown }).length === 'number') {
    return Buffer.from(Array.from(value as ArrayLike<number>));
  }
  return Buffer.from(String(value ?? ''), stringEncoding);
}

export function toHostPlainData(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (types.isAnyArrayBuffer(value)) {
    return Buffer.from(value as ArrayBuffer);
  }
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) {
      out.push(toHostPlainData(value[i], seen));
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    out[key] = toHostPlainData((value as Record<string, unknown>)[key], seen);
  }
  return out;
}

function desktopPlatformMetadata(): { userAgent: string; appVersion: string; platform: string } {
  let osToken = 'Windows NT 10.0; Win64; x64';
  let platform = 'Win32';
  if (process.platform === 'darwin') {
    osToken = 'Macintosh; Intel Mac OS X 10_15_7';
    platform = 'MacIntel';
  } else if (process.platform === 'linux') {
    osToken = 'X11; Linux x86_64';
    platform = 'Linux x86_64';
  }
  const appVersion = `5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) lx-music-desktop/${LX_DESKTOP_VERSION} Chrome/${CHROME_VERSION} Electron/${ELECTRON_VERSION} Safari/537.36`;
  return {
    userAgent: `Mozilla/${appVersion}`,
    appVersion,
    platform
  };
}

function sanitizeSourceFilename(filename: string): string {
  const cleaned = filename.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
  return cleaned || 'lx-source.js';
}

/**
 * 在 VM 内部初始化与 lx-music-desktop 渲染进程（user-api.html + contextBridge）
 * 一致的宿主辅助函数与基础浏览器全局对象：
 * - 所有脚本求值与回调派发均在 VM 微任务中启动，避免调用栈泄露 node:vm / node:internal 帧；
 * - 所有桥接函数通过 VM 侧 Function.prototype.bind 封装，避免泄露宿主 Function 原型；
 * - 不修改 Date.now / JSON.stringify / Object.prototype.toString / Error 等内置原语。
 */
const VM_BOOTSTRAP_SOURCE = `(() => {
  const NativePromise = Promise;
  const NativeFunctionBind = Function.prototype.bind;
  const NativeObjectDefineProperty = Object.defineProperty;
  const NativeObjectFreeze = Object.freeze;
  const NativeReflectOwnKeys = Reflect.ownKeys;

  const wrapNative = (fn) => NativeFunctionBind.call(function(...args) {
    return fn(...args);
  }, undefined);

  const deepFreeze = (target, seen = new WeakSet()) => {
    if ((typeof target !== 'object' && typeof target !== 'function') || target === null) return target;
    if (seen.has(target)) return target;
    seen.add(target);
    for (const key of NativeReflectOwnKeys(target)) {
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (desc && 'value' in desc) {
        deepFreeze(desc.value, seen);
      }
    }
    return NativeObjectFreeze(target);
  };

  const createElement = (tagName) => {
    const tag = String(tagName || 'div').toUpperCase();
    const attrs = Object.create(null);
    const children = [];
    const el = {
      nodeType: 1,
      nodeName: tag,
      tagName: tag,
      id: '',
      className: '',
      innerHTML: '',
      textContent: '',
      children,
      childNodes: children,
      style: {},
      setAttribute: wrapNative((k, v) => { attrs[String(k)] = String(v); }),
      getAttribute: wrapNative((k) => (String(k) in attrs ? attrs[String(k)] : null)),
      removeAttribute: wrapNative((k) => { delete attrs[String(k)]; }),
      appendChild: wrapNative((child) => { children.push(child); return child; }),
      removeChild: wrapNative((child) => {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        return child;
      }),
      addEventListener: wrapNative(() => undefined),
      removeEventListener: wrapNative(() => undefined),
      dispatchEvent: wrapNative(() => true),
      getElementsByTagName: wrapNative(() => []),
      querySelector: wrapNative(() => null),
      querySelectorAll: wrapNative(() => []),
      [Symbol.toStringTag]: 'HTMLElement'
    };
    return el;
  };

  const initDesktopGlobals = (config) => {
    const head = createElement('head');
    const body = createElement('body');
    const documentElement = createElement('html');
    documentElement.children.push(head, body);

    const locationObj = {
      href: ${JSON.stringify(USER_API_URL)},
      origin: 'file://',
      protocol: 'file:',
      host: '',
      hostname: '',
      port: '',
      pathname: '/user-api.html',
      search: '',
      hash: '',
      toString: wrapNative(() => ${JSON.stringify(USER_API_URL)}),
      [Symbol.toStringTag]: 'Location'
    };

    const documentObj = {
      nodeType: 9,
      nodeName: '#document',
      readyState: 'complete',
      title: 'user-api',
      URL: ${JSON.stringify(USER_API_URL)},
      documentURI: ${JSON.stringify(USER_API_URL)},
      characterSet: 'UTF-8',
      charset: 'UTF-8',
      contentType: 'text/html',
      compatMode: 'CSS1Compat',
      cookie: '',
      domain: '',
      referrer: '',
      hidden: true,
      visibilityState: 'hidden',
      currentScript: null,
      defaultView: globalThis,
      location: locationObj,
      documentElement,
      head,
      body,
      createElement: wrapNative(createElement),
      createTextNode: wrapNative((text) => ({ nodeType: 3, nodeName: '#text', nodeValue: String(text ?? ''), textContent: String(text ?? '') })),
      getElementById: wrapNative(() => null),
      getElementsByTagName: wrapNative(() => []),
      getElementsByClassName: wrapNative(() => []),
      querySelector: wrapNative(() => null),
      querySelectorAll: wrapNative(() => []),
      addEventListener: wrapNative(() => undefined),
      removeEventListener: wrapNative(() => undefined),
      dispatchEvent: wrapNative(() => true),
      [Symbol.toStringTag]: 'HTMLDocument'
    };

    const navigatorObj = {
      userAgent: config.userAgent,
      appName: 'Netscape',
      appVersion: config.appVersion,
      platform: config.platform,
      language: 'zh-CN',
      languages: NativeObjectFreeze(['zh-CN', 'zh', 'en-US', 'en']),
      onLine: true,
      cookieEnabled: true,
      hardwareConcurrency: config.hardwareConcurrency,
      webdriver: false,
      vendor: 'Google Inc.',
      product: 'Gecko',
      [Symbol.toStringTag]: 'Navigator'
    };

    const screenObj = {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
      [Symbol.toStringTag]: 'Screen'
    };

    const performanceObj = {
      timeOrigin: config.timeOrigin,
      now: wrapNative(() => config.now()),
      [Symbol.toStringTag]: 'Performance'
    };

    const cryptoObj = {
      getRandomValues: wrapNative((arr) => config.getRandomValues(arr)),
      randomUUID: wrapNative(() => config.randomUUID()),
      [Symbol.toStringTag]: 'Crypto'
    };

    const setTimeoutFn = wrapNative((cb, delay, ...args) => {
      if (typeof cb !== 'function') {
        const code = String(cb);
        return config.setTimeoutImpl(() => {
          NativePromise.resolve().then(() => (0, eval)(code));
        }, delay);
      }
      return config.setTimeoutImpl(() => {
        NativePromise.resolve().then(() => cb.apply(undefined, args));
      }, delay);
    });

    const setIntervalFn = wrapNative((cb, delay, ...args) => {
      if (typeof cb !== 'function') {
        const code = String(cb);
        return config.setIntervalImpl(() => {
          NativePromise.resolve().then(() => (0, eval)(code));
        }, delay);
      }
      return config.setIntervalImpl(() => {
        NativePromise.resolve().then(() => cb.apply(undefined, args));
      }, delay);
    });

    const clearTimeoutFn = wrapNative((id) => config.clearTimeoutImpl(id));
    const clearIntervalFn = wrapNative((id) => config.clearIntervalImpl(id));
    const queueMicrotaskFn = wrapNative((cb) => {
      if (typeof cb !== 'function') throw new TypeError('Callback must be a function');
      config.queueMicrotaskImpl(() => {
        NativePromise.resolve().then(() => cb());
      });
    });

    NativeObjectDefineProperty(globalThis, Symbol.toStringTag, {
      value: 'Window',
      configurable: true
    });
    globalThis.window = globalThis;
    globalThis.self = globalThis;
    globalThis.top = globalThis;
    globalThis.parent = globalThis;
    globalThis.frames = globalThis;
    globalThis.document = documentObj;
    globalThis.navigator = navigatorObj;
    globalThis.location = locationObj;
    globalThis.screen = screenObj;
    globalThis.performance = performanceObj;
    globalThis.crypto = cryptoObj;
    globalThis.innerWidth = 1920;
    globalThis.innerHeight = 1080;
    globalThis.outerWidth = 1920;
    globalThis.outerHeight = 1080;
    globalThis.devicePixelRatio = 1;
    globalThis.addEventListener = wrapNative(() => undefined);
    globalThis.removeEventListener = wrapNative(() => undefined);
    globalThis.dispatchEvent = wrapNative(() => true);
    globalThis.setTimeout = setTimeoutFn;
    globalThis.clearTimeout = clearTimeoutFn;
    globalThis.setInterval = setIntervalFn;
    globalThis.clearInterval = clearIntervalFn;
    globalThis.queueMicrotask = queueMicrotaskFn;
  };

  return {
    runScript(code) {
      return NativePromise.resolve().then(() => (0, eval)(code));
    },
    callHandler(fn, payload) {
      return NativePromise.resolve().then(() => {
        const result = fn(payload);
        if (!result || typeof result.then !== 'function') {
          throw new Error('LX request handler must return a Promise');
        }
        return result;
      });
    },
    callCallback(fn, args) {
      NativePromise.resolve().then(() => fn.apply(undefined, args));
    },
    wrapNative,
    createObject: () => ({}),
    createArray: () => [],
    createDate: (ms) => new Date(ms),
    createUint8Array: (bytes) => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy;
    },
    createError: (name, message, code, status) => {
      const err = new Error(message);
      if (name) err.name = name;
      if (code !== undefined) err.code = code;
      if (status !== undefined) err.status = status;
      return err;
    },
    createPromise: (executor) => new NativePromise(executor),
    deepFreeze,
    exposeReadonlyGlobal: (name, value) => {
      NativeObjectDefineProperty(globalThis, name, {
        value,
        writable: false,
        configurable: false,
        enumerable: true
      });
    },
    initDesktopGlobals
  };
})()`;

export function createLxSandbox(options: {
  console: LxSandboxConsole;
  lxApi: LxSandboxApi;
}): LxSandbox {
  const timeouts = new Map<number, NodeJS.Timeout>();
  const intervals = new Map<number, NodeJS.Timeout>();
  let nextTimerId = 1;

  const baseGlobals: Record<string, unknown> = {
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    AbortController,
    AbortSignal,
    Blob,
    FormData,
    Headers,
    Event,
    EventTarget,
    CustomEvent,
    DOMException,
    structuredClone
  };

  const context = vm.createContext(baseGlobals);
  const helpers = vm.runInContext(VM_BOOTSTRAP_SOURCE, context, {
    filename: USER_API_HTML_FILENAME
  }) as VmHelpers;

  const toVmError = (error: unknown): Error => {
    if (error && typeof error === 'object') {
      const value = error as Record<string, unknown>;
      const name = typeof value.name === 'string' ? value.name : 'Error';
      const message = typeof value.message === 'string' ? value.message : String(error);
      return helpers.createError(name, message, value.code, value.status);
    }
    return helpers.createError('Error', String(error));
  };

  const toVmValue = (value: unknown, seen = new WeakMap<object, unknown>()): unknown => {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (Buffer.isBuffer(value)) {
      return helpers.createUint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
      return helpers.createUint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    }
    if (types.isAnyArrayBuffer(value)) {
      return helpers.createUint8Array(new Uint8Array(value as ArrayBuffer)).buffer;
    }
    if (value instanceof Date) {
      return helpers.createDate(value.getTime());
    }
    if (value instanceof Error) {
      return toVmError(value);
    }
    if (seen.has(value)) return seen.get(value);
    if (Array.isArray(value)) {
      const arr = helpers.createArray();
      seen.set(value, arr);
      for (let i = 0; i < value.length; i += 1) {
        arr.push(toVmValue(value[i], seen));
      }
      return arr;
    }
    const obj = helpers.createObject();
    seen.set(value, obj);
    for (const key of Object.keys(value)) {
      obj[key] = toVmValue((value as Record<string, unknown>)[key], seen);
    }
    return obj;
  };

  const toVmPromise = <T>(promise: Promise<T>): Promise<T> => helpers.createPromise<T>((resolve, reject) => {
    promise.then(
      (value) => resolve(toVmValue(value) as T),
      (error) => reject(toVmError(error))
    );
  });

  const { userAgent, appVersion, platform } = desktopPlatformMetadata();
  helpers.initDesktopGlobals({
    userAgent,
    appVersion,
    platform,
    hardwareConcurrency: Math.max(1, os.cpus().length || 4),
    timeOrigin: performance.timeOrigin,
    now: () => performance.now(),
    getRandomValues: (arr) => crypto.randomFillSync(arr),
    randomUUID: () => crypto.randomUUID(),
    setTimeoutImpl: (cb, delay) => {
      const id = nextTimerId++;
      const handle = setTimeout(() => {
        timeouts.delete(id);
        cb();
      }, delay);
      timeouts.set(id, handle);
      return id;
    },
    clearTimeoutImpl: (id) => {
      const numericId = Number(id);
      if (!Number.isFinite(numericId)) return;
      const handle = timeouts.get(numericId);
      if (!handle) return;
      timeouts.delete(numericId);
      clearTimeout(handle);
    },
    setIntervalImpl: (cb, delay) => {
      const id = nextTimerId++;
      const handle = setInterval(cb, delay);
      intervals.set(id, handle);
      return id;
    },
    clearIntervalImpl: (id) => {
      const numericId = Number(id);
      if (!Number.isFinite(numericId)) return;
      const handle = intervals.get(numericId);
      if (!handle) return;
      intervals.delete(numericId);
      clearInterval(handle);
    },
    queueMicrotaskImpl: (cb) => {
      queueMicrotask(cb);
    }
  });

  const vmConsole = helpers.createObject();
  vmConsole.debug = helpers.wrapNative((...args: unknown[]) => options.console.debug(...args));
  vmConsole.log = helpers.wrapNative((...args: unknown[]) => options.console.log(...args));
  vmConsole.info = helpers.wrapNative((...args: unknown[]) => options.console.info(...args));
  vmConsole.warn = helpers.wrapNative((...args: unknown[]) => options.console.warn(...args));
  vmConsole.error = helpers.wrapNative((...args: unknown[]) => options.console.error(...args));
  vmConsole.group = helpers.wrapNative((...args: unknown[]) => options.console.group(...args));
  vmConsole.groupCollapsed = helpers.wrapNative((...args: unknown[]) => options.console.groupCollapsed(...args));
  vmConsole.groupEnd = helpers.wrapNative(() => options.console.groupEnd());
  context.console = vmConsole;

  const { lxApi } = options;
  const vmEventNames = toVmValue(lxApi.EVENT_NAMES) as Record<string, unknown>;
  const vmScriptInfo = toVmValue(lxApi.currentScriptInfo) as Record<string, unknown>;

  const vmCrypto = helpers.createObject();
  vmCrypto.aesEncrypt = helpers.wrapNative((buffer: unknown, mode: string, key: unknown, iv: unknown) => (
    helpers.createUint8Array(lxApi.utils.crypto.aesEncrypt(buffer, mode, key, iv))
  ));
  vmCrypto.rsaEncrypt = helpers.wrapNative((buffer: unknown, key: unknown) => (
    helpers.createUint8Array(lxApi.utils.crypto.rsaEncrypt(buffer, key))
  ));
  vmCrypto.randomBytes = helpers.wrapNative((size: number) => (
    helpers.createUint8Array(lxApi.utils.crypto.randomBytes(size))
  ));
  vmCrypto.md5 = helpers.wrapNative((value: unknown) => lxApi.utils.crypto.md5(value));

  const vmBuffer = helpers.createObject();
  vmBuffer.from = helpers.wrapNative((...args: unknown[]) => (
    helpers.createUint8Array(lxApi.utils.buffer.from(...args))
  ));
  vmBuffer.bufToString = helpers.wrapNative((buffer: unknown, format?: BufferEncoding) => (
    lxApi.utils.buffer.bufToString(buffer, format)
  ));

  const vmZlib = helpers.createObject();
  vmZlib.inflate = helpers.wrapNative((buffer: unknown) => toVmPromise(lxApi.utils.zlib.inflate(buffer)));
  vmZlib.deflate = helpers.wrapNative((buffer: unknown) => toVmPromise(lxApi.utils.zlib.deflate(buffer)));

  const vmUtils = helpers.createObject();
  vmUtils.crypto = vmCrypto;
  vmUtils.buffer = vmBuffer;
  vmUtils.zlib = vmZlib;

  const vmLx = helpers.createObject();
  vmLx.EVENT_NAMES = vmEventNames;
  vmLx.request = helpers.wrapNative((url: string, optionsOrCallback?: unknown, callback?: unknown) => {
    const cancel = lxApi.request(url, optionsOrCallback, callback);
    return helpers.wrapNative(() => cancel());
  });
  vmLx.send = helpers.wrapNative((eventName: string, data?: unknown) => toVmPromise(lxApi.send(eventName, data)));
  vmLx.on = helpers.wrapNative((eventName: string, handler: (data: unknown) => unknown) => (
    toVmPromise(lxApi.on(eventName, handler))
  ));
  vmLx.utils = vmUtils;
  vmLx.currentScriptInfo = vmScriptInfo;
  vmLx.version = lxApi.version;
  vmLx.env = lxApi.env;

  helpers.exposeReadonlyGlobal('lx', helpers.deepFreeze(vmLx));

  return {
    runScript(script: string, filename: string): Promise<unknown> {
      const sourceUrl = sanitizeSourceFilename(filename);
      const code = `${script}\n//# sourceURL=${sourceUrl}`;
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          helpers.runScript(code).then(resolve, reject);
        }, 0);
      });
    },
    invokeRequestHandler(handler: (data: unknown) => unknown, payload: Record<string, unknown>): Promise<unknown> {
      return helpers.callHandler(handler, toVmValue(payload));
    },
    invokeCallback(callback: (...args: unknown[]) => unknown, args: unknown[]): void {
      const seen = new WeakMap<object, unknown>();
      const vmArgs = helpers.createArray();
      for (let i = 0; i < args.length; i += 1) {
        vmArgs.push(toVmValue(args[i], seen));
      }
      helpers.callCallback(callback, vmArgs);
    },
    toVmValue: (value: unknown) => toVmValue(value),
    toVmError,
    clearTimers(): void {
      for (const handle of timeouts.values()) clearTimeout(handle);
      timeouts.clear();
      for (const handle of intervals.values()) clearInterval(handle);
      intervals.clear();
    }
  };
}
