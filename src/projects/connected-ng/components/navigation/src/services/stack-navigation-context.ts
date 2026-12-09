import { Component, computed, inject, Injectable, InjectionToken, signal, TemplateRef, Type } from '@angular/core';
import { LocationStrategy } from '@angular/common';

export const STACK_PAGE = new InjectionToken<StackPageInfo<unknown>>('STACK_PAGE');
export const STACK_SHELL = new InjectionToken<any>('STACK_SHELL');
export const STACK_BASE_PATH = new InjectionToken<string>('STACK_BASE_PATH');

/**
 * Special marker for output handlers that should pop the navigation stack.
 * Use this in childPages definitions when you want formClose to automatically pop.
 */
export const POP_NAVIGATION = Symbol('POP_NAVIGATION');

/**
 * The marker is recognized by its description too: a second copy of the library (a duplicated bundle, the separately built
 * dist package) has its own symbol, which is not the same instance.
 */
function isPopMarker(value: unknown): boolean {
  return value === POP_NAVIGATION || (typeof value === 'symbol' && value.toString() === 'Symbol(POP_NAVIGATION)');
}

export interface StackPageNavigationInfo<T> extends StackPageInfo<T> {
  navigatedFrom?: StackPageInfo<unknown>;
}

@Injectable()
export class StackNavigationContext {
  private locationStrategy = inject(LocationStrategy, { optional: true });
  private basePath = inject(STACK_BASE_PATH, { optional: true }) ?? '';
  private _managesUrl = true;
  private popstateHandler?: (event: PopStateEvent) => void;
  private handlingPopstate = false;

  /*
   * Browser history written by this context, so the history stays in step with the stack: every entry carries this
   * context's session id and its index into `historyDepths`, the stack depth of that entry. A back step in the app goes
   * back in the browser history (instead of pushing a new entry, which made the browser's back button return to the
   * page just left), and the browser's back/forward sets the stack to the depth of the entry it arrives at.
   */
  private historySession = StackNavigationContext.newHistorySession();
  private historyDepths: number[] = [];
  private historyIndex = -1;
  /** Set while an in-app back step waits for the popstate of its history.go(). */
  private pendingHistoryIndex: number | null = null;

  stack = signal<StackPageNavigationInfo<unknown>[]>([]);
  private skipUrlUpdate = false;

  activePage = computed(() => {
    let newActive = this.stack().at(-1);
    return newActive;
  });

  constructor() {
  }

  /**
   * Sets whether this context should manage browser URL updates.
   * Called by StackNavigationShell during initialization.
   */
  setManagesUrl(value: boolean) {
    this._managesUrl = value;
  }

  /**
   * Initializes browser back/forward navigation handling.
   * Must be called with the root page after navigation context is set up.
   */
  initializeBrowserNavigation(rootPage: StackPageInfo<unknown>) {
    if (!this._managesUrl) {
      return;
    }

    // The entry the shell starts on becomes this context's first history entry.
    this.pendingHistoryIndex = null;
    this.startHistoryRecord();

    this.popstateHandler = (event: PopStateEvent) => {
      const state = event.state;
      const ownEntry = state?.stackNav && state.stackSession === this.historySession
        && typeof state.stackIndex === 'number' && state.stackIndex < this.historyDepths.length;

      this.handlingPopstate = true;

      try {
        if (!ownEntry) {
          this.pendingHistoryIndex = null;

          if (!this.isLocationInStack()) {
            // The browser left this shell's URL space (e.g. back to another route): the router handles it.
            return;
          }

          // An entry this context did not write (e.g. from before a page reload): rebuild the stack from its URL and
          // start a new history record on it.
          this.reconstructFromLocation(rootPage);
          this.startHistoryRecord();
          return;
        }

        const index: number = state.stackIndex;
        const depth = this.historyDepths[index];
        this.historyIndex = index;

        if (this.pendingHistoryIndex === index) {
          // The history.go() of an in-app back step: the stack was already updated. If it changed again while the
          // step was pending (e.g. a second back), bring this entry in line with it.
          this.pendingHistoryIndex = null;

          if (depth !== this.stack().length) {
            this.nativeReplaceState(this.getFullUrl());
          }

          return;
        }

        this.pendingHistoryIndex = null;

        if (depth < this.stack().length) {
          // Back: keep the pages below, so they keep their state and outputs.
          this.skipUrlUpdate = true;
          this.stack.update(s => s.slice(0, Math.max(depth, 1)));
          this.skipUrlUpdate = false;
        } else if (depth > this.stack().length) {
          // Forward: the pages were removed from the stack, rebuild them from the URL.
          this.reconstructFromLocation(rootPage);
        }
      } finally {
        this.handlingPopstate = false;
      }
    };

    window.addEventListener('popstate', this.popstateHandler);
  }

  private historyState(index: number) {
    return { stackNav: true, stackForward: true, stackSession: this.historySession, stackIndex: index };
  }

  private static newHistorySession() {
    return Math.random().toString(36).slice(2);
  }

  /**
   * Starts a new history record on the current entry. A new session id makes entries of the previous record foreign,
   * so an old entry can never be read as one of the new record's indexes.
   */
  private startHistoryRecord() {
    this.historySession = StackNavigationContext.newHistorySession();
    this.historyDepths = [this.stack().length];
    this.historyIndex = 0;
    this.replaceHistoryState(this.historyState(0), this.getFullUrl());
  }

  /** Replaces the current entry, keeping state other code (e.g. Angular's router) stored on it. */
  private replaceHistoryState(state: object, url: string) {
    const current = history.state;
    history.replaceState(current && typeof current === 'object' ? { ...current, ...state } : state, '', url);
  }

  /** True when the browser is on this context's entry at `historyIndex` (not one another party pushed). */
  private isOnOwnHistoryEntry(): boolean {
    const state = history.state;
    return !!state?.stackNav && state.stackSession === this.historySession && state.stackIndex === this.historyIndex;
  }

  /** True when the current browser URL is inside this context's base path. */
  private isLocationInStack(): boolean {
    if (!this.basePath) {
      return true;
    }

    const relativePath = this.getRelativeLocationPath();
    return relativePath === this.basePath || relativePath.startsWith(this.basePath + '/');
  }

  /** The current browser path without the base href and leading slash. */
  private getRelativeLocationPath(): string {
    let relativePath = window.location.pathname;
    const basePrefix = this.locationStrategy ? this.locationStrategy.getBaseHref() : '/';
    if (basePrefix && basePrefix !== '/' && relativePath.startsWith(basePrefix)) {
      relativePath = relativePath.substring(basePrefix.length);
    }
    if (relativePath.startsWith('/')) {
      relativePath = relativePath.substring(1);
    }
    return relativePath;
  }

  /** Rebuilds the stack from the current browser URL without writing history. */
  private reconstructFromLocation(rootPage: StackPageInfo<unknown>) {
    let relativePath = this.getRelativeLocationPath();
    if (this.basePath && (relativePath === this.basePath || relativePath.startsWith(this.basePath + '/'))) {
      relativePath = relativePath.substring(this.basePath.length);
    }
    const segments = relativePath.split('/').filter(s => s.length > 0);

    this.skipUrlUpdate = true;
    this.reconstructFromUrl(segments, rootPage);
    this.skipUrlUpdate = false;
  }

  /**
   * Shortens the stack to `length` pages. When the browser history has this context's entry for that depth just
   * behind the current one(s), steps back to it, so no new history entry is added; otherwise replaces the current
   * entry.
   */
  private truncateTo(length: number) {
    this.stack.update(s => s.slice(0, length));

    if (this.skipUrlUpdate || !this._managesUrl || this.handlingPopstate) {
      return;
    }

    const target = this.findHistoryIndexForDepth(length);

    if (target !== null) {
      this.pendingHistoryIndex = target;
      history.go(target - this.historyIndex);
      return;
    }

    this.updateUrl(true);
  }

  /*
   * The nearest earlier history entry of this context with exactly `depth` pages, with only deeper entries between it
   * and the current one (those are the pages being left). Null when there is none, e.g. after a page reload.
   */
  private findHistoryIndexForDepth(depth: number): number | null {
    if (this.historyIndex < 0 || this.pendingHistoryIndex !== null || !this.isOnOwnHistoryEntry()) {
      return null;
    }

    for (let i = this.historyIndex - 1; i >= 0; i--) {
      const entryDepth = this.historyDepths[i];

      if (entryDepth === depth) {
        return i;
      }

      if (entryDepth < depth) {
        return null;
      }
    }

    return null;
  }

  back() {
    if (this.activePage()?.navigatedFrom) {
      this.popTo(this.activePage()!.navigatedFrom!);
    } else {
      this.pop(this.activePage()?.backStep ?? 1);
    }
  }

  popTo(page: StackPageInfo<unknown>) {
    const stack = this.stack();
    // Search from second-to-last backwards (exclude the active page itself)
    const parents = stack.slice(0, -1);
    let targetIndex = -1;
    for (let i = parents.length - 1; i >= 0; i--) {
      if (parents[i] === page || parents[i].key === page.key) {
        targetIndex = i;
        break;
      }
    }

    if (targetIndex === -1) {
      console.warn('[StackNavigationContext] popTo: page not found in stack, doing nothing.', { page, stack });
      return;
    }

    this.truncateTo(targetIndex + 1);
  }

  /**
   * Cleans up browser navigation subscription.
   */
  destroyBrowserNavigation() {
    if (this.popstateHandler) {
      window.removeEventListener('popstate', this.popstateHandler);
      this.popstateHandler = undefined;
    }

    this.historyDepths = [];
    this.historyIndex = -1;
    this.pendingHistoryIndex = null;
  }

  push(...pages: StackPageInfo<unknown>[]) {
    let activePage = this.activePage();
    this.stack.set([...this.stack(), ...pages.map(e => ({ ...this.bindPopMarkers(e), navigatedFrom: activePage }))]);
    this.updateUrl();
  }

  /**
   * A page built by the caller and pushed (a form opened from a list's button), or taken from a parent's child list when the
   * page is rebuilt from the address, may carry POP_NAVIGATION as an output. Left as the raw symbol it is not a handler: the
   * output fires and nothing happens, with no error (a Back or Save button that does nothing).
   *
   * Every page that enters the stack goes through here, so the same rule holds however it got there.
   */
  private bindPopMarkers(page: StackPageInfo<unknown>): StackPageInfo<unknown> {
    if (!page.outputs || !Object.values(page.outputs).some(isPopMarker)) {
      return page;
    }

    const outputs: Record<string, ((...args: any[]) => void) | symbol> = {};
    for (const [name, handler] of Object.entries(page.outputs)) {
      outputs[name] = isPopMarker(handler) ? () => this.closePage(page.key) : handler;
    }

    return { ...page, outputs };
  }

  /**
   * Closes the page with the given key, the page that owns the output, and what is above it. The Back button's rules apply
   * when it is the active page (the page it was navigated from, or its backStep). A page that is no longer in the stack
   * (closed already, or the output fired late) is left alone: it must not pop whichever page is on top now.
   */
  private closePage(key: string) {
    const stack = this.stack();
    const index = stack.map((p) => p.key).lastIndexOf(key);

    if (index < 1) {
      return;
    }

    if (index === stack.length - 1) {
      this.back();
      return;
    }

    this.stack.update((s) => s.slice(0, index));
    this.updateUrl();
  }

  pop(count = 1) {
    if (this.stack().length > count) {
      this.truncateTo(this.stack().length - count);
    }
  }

  /**
   * Generates a URL path from the current stack (without base href)
   */
  getUrlFromStack(): string {
    const keys = this.stack()
      .slice(1) // Skip root page
      .map(page => page.key)
      .filter(key => key && key.length > 0);

    const path = keys.length > 0 ? keys.join('/') : '';

    if (!this.basePath) {
      return path;
    }

    return path ? `${this.basePath}/${path}` : this.basePath;
  }

  /**
   * Gets the full URL including base href for use with native history API
   */
  private getFullUrl(): string {
    const baseHref = this.locationStrategy ? this.locationStrategy.getBaseHref() : '/';
    const stackPath = this.getUrlFromStack();
    const base = baseHref.endsWith('/') ? baseHref : baseHref + '/';
    const path = stackPath.startsWith('/') ? stackPath.substring(1) : stackPath;
    return base + path;
  }

  /**
   * Pushes a new history entry with native API, bypassing Angular's router
   */
  private nativePushState(url: string): void {
    if (this.historyIndex < 0) {
      // Browser navigation is not initialized yet (the shell's first push).
      history.pushState({ stackNav: true, stackForward: true }, '', url);
      return;
    }

    if (!this.isOnOwnHistoryEntry()) {
      // Another party (e.g. Angular's router) pushed the current entry, so `historyIndex` no longer maps to browser
      // positions: start a new record whose first slot is that foreign entry. Its unknown depth (-1) keeps in-app back
      // steps from going to it with history.go().
      this.historySession = StackNavigationContext.newHistorySession();
      this.historyDepths = [-1];
      this.historyIndex = 0;
    }

    // Entries after the current one are gone once a new one is pushed.
    this.historyDepths = [...this.historyDepths.slice(0, this.historyIndex + 1), this.stack().length];
    this.historyIndex++;
    history.pushState(this.historyState(this.historyIndex), '', url);
  }

  /**
   * Replaces current history entry with native API, bypassing Angular's router
   */
  private nativeReplaceState(url: string): void {
    if (this.historyIndex < 0) {
      history.replaceState({ stackNav: true, stackForward: true }, '', url);
      return;
    }

    if (!this.isOnOwnHistoryEntry()) {
      // The current entry is not the one at `historyIndex`: start a new record on it instead of mislabeling it.
      this.startHistoryRecord();
      return;
    }

    this.historyDepths[this.historyIndex] = this.stack().length;
    this.replaceHistoryState(this.historyState(this.historyIndex), url);
  }

  /**
   * Updates the browser URL based on the current stack.
   * Uses native history API to avoid Angular's router intercepting URL changes.
   */
  private updateUrl(replace = false): void {
    if (this.skipUrlUpdate || !this._managesUrl) {
      return;
    }

    const url = this.getFullUrl();
    console.log('[StackNavigationContext] updateUrl:', url, 'stack:', this.stack().map(p => p.key), 'managesUrl:', this._managesUrl);

    const currentPath = window.location.pathname;

    if (replace || currentPath === url) {
      this.nativeReplaceState(url);
    } else {
      this.nativePushState(url);
    }
  }

  /**
   * Reconstructs navigation from a URL path by traversing the page tree.
   * @param urlPath - The URL path as a string (e.g., 'vehicles/edit/123') or array of segments
   * @param rootPage - The root page to start navigation from
   * @returns Object with success status, reconstructed path, and any holes (missing pages)
   */
  reconstructFromUrl(
    urlPath: string | string[],
    rootPage: StackPageInfo<unknown>
  ): NavigationReconstructionResult {
    // Parse URL into segments
    const segments = Array.isArray(urlPath)
      ? urlPath
      : urlPath.split('/').filter(s => s.length > 0);

    console.log('[StackNavigationContext] reconstructFromUrl:', { segments, rootPageKey: rootPage.key });

    if (segments.length === 0) {
      // Empty path - just navigate to root
      this.skipUrlUpdate = true;
      this.stack.set([rootPage]);
      this.skipUrlUpdate = false;
      console.log('[StackNavigationContext] Empty path, stack:', this.stack().map(p => p.key));
      return {
        success: true,
        reconstructedPath: [rootPage],
        holes: []
      };
    }

    // Start building the navigation path
    const reconstructedPath: StackPageInfo<unknown>[] = [rootPage];
    const holes: NavigationHole[] = [];
    let currentPage = rootPage;
    let currentDepth = 0;

    // Traverse segments, potentially consuming multiple segments per page
    let i = 0;
    while (i < segments.length) {
      currentDepth++;

      // Search for matching page in current page's children
      const match = this.findChildBySegments(currentPage, segments, i);

      if (!match) {
        // Hole detected - no matching child page found
        console.error('[StackNavigationContext] No match found for segment:', segments[i], 'at index', i, 'parent:', currentPage.key);
        holes.push({
          segment: segments[i],
          depth: currentDepth,
          parentKey: currentPage.key,
          availableKeys: this.getChildKeys(currentPage)
        });

        // Can't continue navigation - path is broken
        break;
      }

      console.log('[StackNavigationContext] Matched:', match.child.key, 'consumed:', match.consumed, 'segments');

      // Found matching page - add to path and advance
      reconstructedPath.push(match.child);
      currentPage = match.child;
      i += match.consumed;
    }

    // Determine if reconstruction was successful (all segments consumed, no holes)
    const success = holes.length === 0 && i >= segments.length;

    // Restore the `navigatedFrom` links so the back button behaves the same after a
    // URL reconstruction (e.g. page refresh) as it does during normal navigation.
    // A detail/edit form (pattern with a `:param`) and the code-list page that follows
    // it are pushed together as a pair, so going back from that following page should
    // skip the form and return to the page that preceded it.
    const linkedPath: StackPageNavigationInfo<unknown>[] = reconstructedPath.length > 0
      ? [reconstructedPath[0]]
      : [];
    for (let idx = 1; idx < reconstructedPath.length; idx++) {
      const prev = linkedPath[idx - 1];
      const prevIsForm = !!prev.pattern && prev.pattern.includes(':');
      const navigatedFrom = prevIsForm && idx - 2 >= 0 ? linkedPath[idx - 2] : prev;
      linkedPath.push({ ...reconstructedPath[idx], navigatedFrom });
    }

    // Always apply the reconstructed path (even partial), so the stack is never left empty.
    // On full success this is the complete path; on partial failure it navigates as deep as possible.
    this.skipUrlUpdate = true;
    this.stack.set(linkedPath);
    this.skipUrlUpdate = false;

    return {
      success,
      reconstructedPath: linkedPath,
      holes,
      partialPath: linkedPath.slice(1).map(p => p.key).join('/')
    };
  }

  /**
   * Finds a child page by matching URL segments against child patterns.
   * Handles both static keys and pattern-based matching.
   * Returns the matched child and number of segments consumed.
   */
  private findChildBySegments(
    page: StackPageInfo<unknown>,
    segments: string[],
    startIndex: number
  ): { child: StackPageInfo<unknown>, consumed: number } | undefined {
    if (!page.childPages || page.childPages.length === 0) {
      return undefined;
    }

    const currentSegment = segments[startIndex];

    // Try to match segments against each child's pattern
    for (const child of page.childPages) {
      // If child has a pattern, try pattern matching first (takes precedence over key matching)
      if (child.pattern) {
        const match = this.matchPattern(child.pattern, segments, startIndex);
        if (match !== undefined) {
          // Pattern matched - use factory to create the page instance
          if (child.pageFactory) {
            const factoryResult = child.pageFactory(match.params);
            if (factoryResult) {
              // Merge outputs from child template with factory result
              // Factory result takes precedence, but child template provides defaults
              const mergedOutputs = {
                ...(child.outputs || {}),
                ...(factoryResult.outputs || {})
              };

              // Replace POP_NAVIGATION markers with actual pop handlers (the same rule as for a pushed page)
              const bound = this.bindPopMarkers({ ...factoryResult, outputs: mergedOutputs });
              const boundOutputs: Record<string, (...args: any[]) => void> = {};
              for (const [name, handler] of Object.entries(bound.outputs ?? {})) {
                if (typeof handler === 'function') {
                  boundOutputs[name] = handler;
                }
              }

              return {
                child: {
                  ...factoryResult,
                  outputs: Object.keys(boundOutputs).length > 0 ? boundOutputs : undefined
                },
                consumed: match.consumed
              };
            }
            // Factory returned undefined, skip this child
            continue;
          }
          // If no factory, return the child template with matched params in data
          return {
            child: this.bindPopMarkers({
              ...child,
              key: this.buildKeyFromPattern(child.pattern, match.params),
              data: { ...child.data, ...match.params }
            }),
            consumed: match.consumed
          };
        }
      } else if (child.key === currentSegment) {
        // Only use exact key match if there's no pattern (for static routes)
        return { child: this.bindPopMarkers(child), consumed: 1 };
      }
    }

    return undefined;
  }

  /**
   * Builds a key from a pattern and extracted parameters.
   * E.g., pattern 'edit/:id' with params {id: '123'} becomes 'edit/123'
   * Preserves the hierarchical structure with slashes.
   */
  private buildKeyFromPattern(pattern: string, params: Record<string, string>): string {
    let key = pattern;
    for (const [paramName, paramValue] of Object.entries(params)) {
      key = key.replace(`:${paramName}`, paramValue);
    }
    return key;
  }

  /**
   * Matches URL segments against a pattern and extracts parameters.
   * Patterns are slash-separated and can span multiple URL segments.
   *
   * @param pattern - Pattern like 'edit/:id', 'new', or 'detail/:category/:item'
   * @param segments - Array of URL segments to match against
   * @param startIndex - Index in segments array to start matching from
   * @returns Object with extracted parameters and number of segments consumed, or undefined if no match
   *
   * @example
   * matchPattern('edit/:id', ['edit', '123'], 0) // { params: { id: '123' }, consumed: 2 }
   * matchPattern('new', ['new'], 0) // { params: {}, consumed: 1 }
   */
  private matchPattern(
    pattern: string,
    segments: string[],
    startIndex: number = 0
  ): { params: Record<string, string>, consumed: number } | undefined {
    const patternParts = pattern.split('/');

    // Check if we have enough segments
    if (startIndex + patternParts.length > segments.length) {
      return undefined;
    }

    const params: Record<string, string> = {};

    for (let i = 0; i < patternParts.length; i++) {
      const patternPart = patternParts[i];
      const segmentPart = segments[startIndex + i];

      if (patternPart.startsWith(':')) {
        // Parameter placeholder - extract value
        const paramName = patternPart.substring(1);
        params[paramName] = segmentPart;
      } else if (patternPart !== segmentPart) {
        // Literal part doesn't match
        return undefined;
      }
    }

    return { params, consumed: patternParts.length };
  }



  /**
   * Gets all child page keys or patterns from a page
   */
  private getChildKeys(page: StackPageInfo<unknown>): string[] {
    if (!page.childPages || page.childPages.length === 0) {
      return [];
    }

    return page.childPages.map(child => child.pattern || child.key);
  }
}

/**
 * Result of URL navigation reconstruction
 */
export interface NavigationReconstructionResult {
  /** Whether the reconstruction was successful (no holes) */
  success: boolean;
  /** The reconstructed navigation path */
  reconstructedPath: StackPageInfo<unknown>[];
  /** Any holes (missing pages) found in the path */
  holes: NavigationHole[];
  /** The partial path that was successfully reconstructed */
  partialPath?: string;
}

/**
 * Represents a hole (missing page) in the navigation path
 */
export interface NavigationHole {
  /** The URL segment that couldn't be matched */
  segment: string;
  /** The depth in the navigation tree where the hole was found */
  depth: number;
  /** The key of the parent page where the search failed */
  parentKey: string;
  /** Available child page keys at this level */
  availableKeys: string[];
}

export interface StackPageInfo<T> {
  component: Type<unknown> | TemplateRef<unknown>;
  headerComponent?: Type<unknown>;
  data: any | ((instance: any) => any);
  key: string;
  title?: string;
  backStep?: number;
  /**
   * URL pattern for route matching (e.g., 'edit/:id', 'new', 'detail/:category/:item').
   * Used by navigation context to match URL segments and extract parameters.
   */
  pattern?: string;
  outputs?: Record<string, ((...args: any[]) => void) | symbol>;
  /**
   * Child pages that can be navigated to from this page.
   * Can be static or include patterns for dynamic matching.
   */
  childPages?: StackPageInfo<unknown>[];
  /**
   * Factory function to create page instances dynamically.
   * Called by navigation context when URL matches the pattern.
   * @param params - URL parameters extracted from the route (e.g., { id: '123' })
   * @returns A new StackPageInfo or undefined if page cannot be created
   */
  pageFactory?: (params: Record<string, string>) => StackPageInfo<unknown> | undefined;
}

/**
 * Describes a page route pattern with URL parameters.
 * Used for registering routes that need dynamic data.
 *
 * @example
 * {
 *   pattern: 'edit/:id',
 *   factory: (params) => VehicleUpdateForm.createPageInfo(
 *     Number(params.id),
 *     vehicleService.update,
 *     null, // DTO will be loaded by component
 *     () => navigationContext.pop()
 *   )
 * }
 */
export interface StackPageRoute {
  /** URL pattern with parameter placeholders (e.g., 'edit/:id', 'detail/:category/:item') */
  pattern: string;
  /** Factory function to create the page with resolved parameters */
  factory: (params: Record<string, string>) => StackPageInfo<unknown> | undefined;
}

@Component({
  imports: [],
  template: ''
})
class EmptyPagePlaceholder { }

export const EmptyPage: StackPageInfo<undefined> = {
  component: EmptyPagePlaceholder, data: undefined, key: ''
};
