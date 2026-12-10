/**
 * The slice of the Firefox WebExtension API this bridge uses, typed locally so the bundle
 * stays free of Effect and of a browser-types package.
 */

export interface BrowserTab {
  readonly id?: number;
  readonly url?: string;
  readonly title?: string;
  /** `"loading"` or `"complete"`; used to skip the navigation wait for an already-loaded tab. */
  readonly status?: string;
  readonly cookieStoreId?: string;
  readonly windowId?: number;
}

export interface ContextualIdentity {
  readonly cookieStoreId: string;
  readonly name: string;
  readonly color?: string;
  readonly icon?: string;
}

export interface TabCreateProperties {
  readonly url?: string;
  readonly active?: boolean;
  readonly cookieStoreId?: string;
  readonly windowId?: number;
}

export interface TabGroupOptions {
  readonly tabIds: number[];
  readonly groupId?: number;
  readonly createProperties?: { readonly windowId?: number };
}

export interface WebNavigationDetails {
  readonly tabId: number;
  readonly frameId?: number;
  readonly url: string;
  readonly timeStamp?: number;
  readonly error?: string;
}

export interface WebRequestDetails {
  readonly tabId: number;
  readonly url: string;
  readonly method: string;
  readonly statusCode?: number;
  readonly error?: string;
  readonly timeStamp?: number;
  readonly type?: string;
}

export interface ScriptInjection {
  readonly target: {
    readonly tabId: number;
    readonly frameIds?: readonly number[];
    readonly allFrames?: boolean;
  };
  readonly world?: "MAIN" | "ISOLATED";
  readonly files?: readonly string[];
  // `never[]` lets a typed callable be assigned without borrowing `any`.
  readonly func?: (...args: never[]) => unknown;
  readonly args?: readonly unknown[];
}

export interface ScriptInjectionResult {
  readonly frameId?: number;
  readonly result?: unknown;
  /** Set when the injected function threw; the browser reports the failure here, not by rejecting. */
  readonly error?: unknown;
}

export interface BrowserStorageArea {
  get(keys?: string | readonly string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | readonly string[]): Promise<void>;
}

export interface BrowserEvent<TArgs extends readonly unknown[]> {
  addListener(listener: (...args: TArgs) => void): void;
  removeListener?(listener: (...args: TArgs) => void): void;
}

/** Firefox MV3 requires a filter for `webRequest` listeners; omitting it throws at startup. */
export interface WebRequestFilter {
  readonly urls: readonly string[];
}

export interface WebRequestEvent<TArgs extends readonly unknown[]> {
  addListener(listener: (...args: TArgs) => void, filter: WebRequestFilter): void;
  removeListener?(listener: (...args: TArgs) => void, filter?: WebRequestFilter): void;
}

export interface RuntimeMessageSender {
  readonly tab?: BrowserTab;
  readonly frameId?: number;
}

export interface BrowserApi {
  readonly tabs: {
    create(properties: TabCreateProperties): Promise<BrowserTab>;
    get(tabId: number): Promise<BrowserTab>;
    update(tabId: number, properties: { url?: string }): Promise<BrowserTab | undefined>;
    remove(tabId: number): Promise<void>;
    query(query: Record<string, unknown>): Promise<BrowserTab[]>;
    sendMessage(tabId: number, message: unknown, options?: { frameId?: number }): Promise<unknown>;
    captureTab?(
      tabId: number,
      options?: { format?: "jpeg" | "png"; quality?: number },
    ): Promise<string>;
    warmup?(tabId: number): Promise<void>;
    group?(options: TabGroupOptions): Promise<number>;
    readonly onRemoved: BrowserEvent<[tabId: number, removeInfo: { windowId: number }]>;
  };
  readonly tabGroups?: {
    update(groupId: number, properties: { title?: string; color?: string }): Promise<unknown>;
  };
  readonly contextualIdentities: {
    query(details?: Record<string, unknown>): Promise<ContextualIdentity[]>;
    create(details: { name: string; color: string; icon: string }): Promise<ContextualIdentity>;
  };
  readonly webNavigation: {
    readonly onCommitted: BrowserEvent<[details: WebNavigationDetails]>;
    readonly onCompleted: BrowserEvent<[details: WebNavigationDetails]>;
    readonly onErrorOccurred: BrowserEvent<[details: WebNavigationDetails]>;
  };
  readonly webRequest: {
    readonly onCompleted: WebRequestEvent<[details: WebRequestDetails]>;
    readonly onErrorOccurred: WebRequestEvent<[details: WebRequestDetails]>;
  };
  readonly scripting: {
    executeScript(injection: ScriptInjection): Promise<ScriptInjectionResult[]>;
  };
  readonly storage: {
    readonly local: BrowserStorageArea;
  };
  readonly runtime: {
    getBrowserInfo?(): Promise<{ name: string; version: string }>;
    getURL(path: string): string;
    sendMessage?(message: unknown): Promise<unknown>;
    readonly onMessage: BrowserEvent<
      [message: unknown, sender: RuntimeMessageSender, sendResponse: (response: unknown) => void]
    >;
  };
}

export const browserApi = (): BrowserApi => {
  const candidate = (globalThis as { browser?: BrowserApi }).browser;
  if (candidate === undefined) throw new Error("The T3 Browser Bridge needs browser.* APIs.");
  return candidate;
};
