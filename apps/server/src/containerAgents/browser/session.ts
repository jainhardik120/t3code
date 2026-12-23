// This runs in the browser container, outside the server and its Effect runtime.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Runs in the browser container, outside the server's Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import {
  type BrowserContext,
  type CDPSession,
  chromium,
  type Dialog,
  type Page,
  type Request,
} from "playwright-core";

import { changedFrames, differs, type Frame, pickEvenly } from "./frames.ts";
import type { Point } from "./gesture.ts";
import type { Redact } from "./redact.ts";

const sleep = NodeTimersPromises.setTimeout;

const ACTIVITY_WINDOW_MS = 250;
const MAX_SAVED_FRAMES = 60;
const MAX_BUFFERED_FRAMES = 400;
const SLOW_REQUEST_MS = 1_000;
const RECENT_REQUEST_MS = 5_000;
const QUIET_MS = 700;
const MIN_WATCH_MS = 300;
const UNTRACKED_REQUESTS: ReadonlySet<string> = new Set(["eventsource", "websocket", "media"]);

export interface PageDrag {
  readonly at: number;
  readonly type: string;
  readonly target: string | null;
  readonly effect: string | null;
}
export interface PageShift {
  readonly at: number;
  readonly value: number;
  readonly input: boolean;
  readonly sources: ReadonlyArray<string>;
}

// Records layout shifts and native drag and drop with wall-clock times, so they can be matched to
// an action. It also sends the `dragleave` a cancelled drag owes the element under the pointer:
// real browsers send it, automated Chromium does not, and every drop highlight would look stuck.
const PAGE_PROBE = `(() => {
  if (window.__t3Shifts) return;
  const shifts = (window.__t3Shifts = []);
  const drags = (window.__t3Drags = []);
  const describe = (node) => {
    if (!node || node.nodeType !== 1) return null;
    const text = (node.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
    return node.tagName.toLowerCase() + (text ? ' "' + text + '"' : '');
  };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) shifts.push({
        at: performance.timeOrigin + entry.startTime,
        value: entry.value,
        input: entry.hadRecentInput,
        sources: (entry.sources || []).map((s) => describe(s.node)).filter(Boolean).slice(0, 3),
      });
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  const record = (event) => drags.push({
    at: Date.now(),
    type: event.type,
    target: describe(event.target),
    effect: event.dataTransfer ? event.dataTransfer.dropEffect : null,
  });
  let under = null;
  window.addEventListener('dragstart', record, true);
  window.addEventListener('dragenter', (event) => { under = event.target; }, true);
  window.addEventListener('dragleave', (event) => { if (event.target === under) under = null; }, true);
  window.addEventListener('drop', (event) => { under = null; record(event); }, true);
  window.addEventListener('dragend', (event) => {
    if (event.dataTransfer?.dropEffect === 'none' && under?.isConnected) {
      under.dispatchEvent(new DragEvent('dragleave', { bubbles: true, dataTransfer: new DataTransfer() }));
    }
    under = null;
    record(event);
  }, true);
})();`;

export interface PageEvent {
  readonly at: number;
  readonly text: string;
}

/** Everything that happened from the moment of input until the page settled. */
export interface Observation {
  readonly step: number;
  readonly label: string;
  readonly error: string | undefined;
  readonly startedAt: number;
  readonly urlBefore: string;
  readonly urlAfter: string;
  readonly title: string;
  readonly observedMs: number;
  /** Distinct frames, thinned to what is worth keeping; `changedTotal` counts them all. */
  readonly changes: ReadonlyArray<Frame>;
  readonly changedTotal: number;
  readonly final: Buffer | undefined;
  readonly events: ReadonlyArray<PageEvent>;
  readonly shifts: ReadonlyArray<PageShift>;
  readonly drags: ReadonlyArray<PageDrag>;
  readonly requests: number;
  readonly requestsPending: boolean;
  /** Folder of this step's frames, relative to the output folder. */
  readonly evidence: string;
}

export interface HeldPointer {
  readonly modifiers: ReadonlyArray<string>;
}

export interface SessionOptions {
  readonly outDir: string;
  /** Cookies and site data live here, so sign-ins outlast the container. */
  readonly stateDir: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly timezone: string | undefined;
  readonly redact: Redact;
}

export const frameName = (frame: Frame, startedAt: number) =>
  `t+${String(Math.max(0, Math.round(frame.at - startedAt))).padStart(5, "0")}ms.jpg`;

const shortUrl = (url: string) => {
  const text = url.replace(/^https?:\/\//, "");
  return text.length <= 120 ? text : `${text.slice(0, 119)}…`;
};

/** A page mid-navigation answers questions only once it has loaded, which may be never. */
const PAGE_ANSWER_MS = 3_000;
const orElse = <Value>(answer: Promise<Value>, fallback: Value): Promise<Value> =>
  Promise.race([answer.catch(() => fallback), sleep(PAGE_ANSWER_MS, fallback)]);

const describeError = (cause: unknown) => {
  const lines = String(cause instanceof Error ? cause.message : cause)
    .trim()
    .split("\n");
  const detail = lines
    .slice(1)
    .find((line) => line.includes("waiting for") || line.includes("resolved to"));
  return `${lines[0] ?? "failed"}${detail === undefined ? "" : ` (${detail.trim()})`}`.slice(
    0,
    400,
  );
};

export class BrowserSession {
  /** Where the pointer is, and which keys are down, while a drag holds the button. */
  pointer: Point | undefined;
  held: HeldPointer | undefined;
  dialogAnswer: "accept" | "dismiss" = "dismiss";

  readonly #options: SessionOptions;
  readonly #context: BrowserContext;
  #page: Page;
  #cdp: CDPSession | undefined;
  readonly #wired = new WeakSet<Page>();
  #frames: Array<Frame> = [];
  readonly #events: Array<PageEvent> = [];
  readonly #inflight = new Map<Request, number>();
  #lastNetworkAt = 0;
  #requestsSeen = 0;
  #step: number;
  #openingTab = false;

  private constructor(options: SessionOptions, context: BrowserContext, page: Page, step: number) {
    this.#options = options;
    this.#context = context;
    this.#page = page;
    this.#step = step;
  }

  static async start(options: SessionOptions): Promise<BrowserSession> {
    const evidence = NodePath.join(options.outDir, "evidence");
    await NodeFSP.mkdir(evidence, { recursive: true });
    // Numbering continues, so a resumed thread never overwrites frames its report links to.
    const steps = (await NodeFSP.readdir(evidence)).map((name) => Number.parseInt(name, 10) || 0);
    const profile = NodePath.join(options.stateDir, "profile");
    // A killed Chromium leaves its lock behind, and the next one refuses the profile.
    await NodeFSP.mkdir(profile, { recursive: true });
    await Promise.all(
      ["SingletonLock", "SingletonCookie", "SingletonSocket"].map((name) =>
        NodeFSP.rm(NodePath.join(profile, name), { force: true }),
      ),
    );
    const context = await chromium.launchPersistentContext(profile, {
      channel: "chromium",
      headless: true,
      viewport: { ...options.viewport },
      locale: "en-US",
      ...(options.timezone === undefined ? {} : { timezoneId: options.timezone }),
      acceptDownloads: true,
      recordVideo: { dir: NodePath.join(options.outDir, "video"), size: { ...options.viewport } },
    });
    await context.addInitScript(PAGE_PROBE);
    // Chromium drops cookies without an expiry when it closes, which many sign-ins are.
    const cookies = await NodeFSP.readFile(NodePath.join(options.stateDir, "cookies.json"), "utf8")
      .then((text) => JSON.parse(text) as Parameters<BrowserContext["addCookies"]>[0])
      .catch(() => []);
    if (cookies.length > 0) await context.addCookies(cookies);
    const page = context.pages()[0] ?? (await context.newPage());
    const session = new BrowserSession(options, context, page, Math.max(0, ...steps));
    context.on("page", (opened) => {
      if (session.#openingTab) return;
      session.#event("a new tab opened (now the active tab)");
      void session.attach(opened).catch(() => undefined);
    });
    await session.attach(page);
    return session;
  }

  get page(): Page {
    return this.#page;
  }
  get tabs(): ReadonlyArray<Page> {
    return this.#context.pages();
  }
  get lastFrame(): Buffer | undefined {
    return this.#frames.at(-1)?.data;
  }

  /** False when the page's own code never yields, so nothing in this tab can work again. */
  answers(): Promise<boolean> {
    return orElse<unknown>(this.page.evaluate("true"), false).then((answer) => answer === true);
  }

  async close(): Promise<void> {
    await this.#saveCookies();
    await this.#context.close();
  }

  async attach(page: Page): Promise<void> {
    const previous = this.#cdp;
    if (previous !== undefined) {
      // The old page may be gone, or frozen and unable to answer.
      const stopped = previous.detach().catch(() => undefined);
      await Promise.race([stopped, sleep(5_000)]);
    }
    this.#page = page;
    if (!this.#wired.has(page)) {
      this.#wired.add(page);
      this.#wire(page);
    }
    const cdp = await this.#context.newCDPSession(page);
    this.#cdp = cdp;
    cdp.on("Page.screencastFrame", (frame) => {
      void cdp
        .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
        .catch(() => undefined);
      const seconds = frame.metadata.timestamp;
      this.#frames.push({
        at: seconds === undefined ? Date.now() : seconds * 1_000,
        data: Buffer.from(frame.data, "base64"),
      });
      if (this.#frames.length > MAX_BUFFERED_FRAMES) {
        this.#frames = this.#frames.slice(-MAX_BUFFERED_FRAMES);
      }
    });
    await this.#startScreencast();
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.page.setViewportSize({ width, height });
    await this.#cdp?.send("Page.stopScreencast");
    await this.#startScreencast();
  }

  async switchTab(index: number): Promise<void> {
    const page = this.tabs[index];
    if (page === undefined) {
      throw new Error(`there are ${this.tabs.length} tabs; index ${index} does not exist`);
    }
    await page.bringToFront();
    await this.attach(page);
  }

  /** Swaps a tab that stopped responding for a fresh one that is still signed in; returns its URL. */
  async replaceFrozenTab(): Promise<string> {
    const frozen = this.#page;
    this.pointer = undefined;
    this.held = undefined;
    this.#openingTab = true;
    try {
      await this.attach(await this.#context.newPage());
    } finally {
      this.#openingTab = false;
    }
    await Promise.race([
      frozen.close({ runBeforeUnload: false }).catch(() => undefined),
      sleep(15_000),
    ]);
    return frozen.url();
  }

  async saveStill(data: Buffer, kind: string): Promise<string> {
    const name = `evidence/${this.#nextStep()}-${kind}.jpg`;
    await NodeFSP.writeFile(NodePath.join(this.#options.outDir, name), data);
    return name;
  }

  /** Runs `act` and watches the screen until it and the network settle, or `maxMs` passes. */
  async observe(
    label: string,
    act: (() => Promise<unknown>) | undefined,
    options: { readonly prepare?: () => Promise<unknown>; readonly maxMs: number },
  ): Promise<Observation> {
    const step = this.#nextStep();
    const attempt = (run: (() => Promise<unknown>) | undefined) =>
      run === undefined
        ? Promise.resolve(undefined)
        : run().then(
            () => undefined,
            (cause: unknown) => describeError(cause),
          );
    let error = await attempt(options.prepare);
    const urlBefore = this.page.url();
    const startedAt = Date.now();
    const before = this.#frames.at(-1);
    const eventMark = this.#events.length;
    const requestMark = this.#requestsSeen;
    if (error === undefined) error = await attempt(act);
    for (;;) {
      await sleep(50);
      const visualChange = await this.#lastVisualChange(startedAt);
      const now = Date.now();
      const elapsed = now - startedAt;
      if (elapsed >= options.maxMs) break;
      const quietFor = now - Math.max(startedAt, this.#lastNetworkAt, visualChange);
      if (elapsed >= MIN_WATCH_MS && !this.#networkBusy(now) && quietFor >= QUIET_MS) break;
    }
    const observedMs = Date.now() - startedAt;
    const changed = await changedFrames(
      before,
      this.#frames.filter((frame) => frame.at > startedAt),
    );
    const slug = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40);
    const observation: Observation = {
      step: Number(step),
      label,
      error: error === undefined ? undefined : this.#options.redact(error),
      startedAt,
      urlBefore,
      urlAfter: this.page.url(),
      title: this.#options.redact(await orElse(this.page.title(), "")),
      observedMs,
      changes: pickEvenly(changed, MAX_SAVED_FRAMES),
      changedTotal: changed.length,
      final: await this.page
        .screenshot({ type: "jpeg", quality: 80, timeout: 5_000 })
        .catch(() => this.lastFrame),
      events: this.#events.slice(eventMark),
      shifts: (await this.#sinceStart<PageShift>("__t3Shifts", startedAt)).filter(
        (shift) => shift.value >= 0.001,
      ),
      drags: await this.#sinceStart<PageDrag>("__t3Drags", startedAt),
      requests: this.#requestsSeen - requestMark,
      requestsPending: this.#networkBusy(Date.now()),
      evidence: `evidence/${step}-${slug || "step"}`,
    };
    await Promise.all([this.#saveEvidence(observation, before), this.#saveCookies()]);
    return observation;
  }

  #nextStep(): string {
    this.#step += 1;
    return String(this.#step).padStart(4, "0");
  }

  async #startScreencast(): Promise<void> {
    const { width, height } = this.page.viewportSize() ?? this.#options.viewport;
    await this.#cdp?.send("Page.startScreencast", {
      format: "jpeg",
      quality: 75,
      maxWidth: width,
      maxHeight: height,
    });
  }

  #event(text: string): void {
    this.#events.push({ at: Date.now(), text: this.#options.redact(text) });
  }

  #wire(page: Page): void {
    page.on("console", (message) => {
      const level = message.type();
      if (level === "error" || level === "warning") {
        this.#event(`console ${level}: ${message.text().slice(0, 400)}`);
      }
    });
    page.on("pageerror", (error) =>
      this.#event(`uncaught page error: ${error.message.slice(0, 400)}`),
    );
    page.on("download", (download) =>
      this.#event(`download started: ${download.suggestedFilename()}`),
    );
    page.on("dialog", (dialog: Dialog) => {
      const answer = this.dialogAnswer;
      this.#event(
        `browser ${dialog.type()} dialog: "${dialog.message().slice(0, 300)}" -> ${answer}ed`,
      );
      void (answer === "accept" ? dialog.accept() : dialog.dismiss()).catch(() => undefined);
    });
    page.on("request", (request) => {
      this.#requestsSeen += 1;
      this.#lastNetworkAt = Date.now();
      if (!UNTRACKED_REQUESTS.has(request.resourceType())) {
        this.#inflight.set(request, this.#lastNetworkAt);
      }
    });
    page.on("requestfinished", (request) => {
      this.#lastNetworkAt = Date.now();
      const startedAt = this.#inflight.get(request);
      this.#inflight.delete(request);
      const ms = startedAt === undefined ? 0 : this.#lastNetworkAt - startedAt;
      if (ms >= SLOW_REQUEST_MS) {
        this.#event(`slow request (${ms} ms): ${request.method()} ${shortUrl(request.url())}`);
      }
    });
    page.on("requestfailed", (request) => {
      this.#lastNetworkAt = Date.now();
      this.#inflight.delete(request);
      const reason = request.failure()?.errorText ?? "failed";
      if (reason.includes("ERR_ABORTED")) return;
      this.#event(`request failed: ${request.method()} ${shortUrl(request.url())} (${reason})`);
    });
    page.on("response", (response) => {
      if (response.status() < 400) return;
      const request = response.request();
      this.#event(`HTTP ${response.status()}: ${request.method()} ${shortUrl(response.url())}`);
    });
  }

  #networkBusy(now: number): boolean {
    for (const startedAt of this.#inflight.values()) {
      if (now - startedAt < RECENT_REQUEST_MS) return true;
    }
    return false;
  }

  /**
   * When the screen last moved. Each frame is judged against the screen a moment earlier, so slow
   * continuous motion such as a spinner counts while a blinking caret does not.
   */
  async #lastVisualChange(since: number): Promise<number> {
    const frames = this.#frames;
    for (let index = frames.length - 1; index >= 0; index--) {
      const frame = frames[index]!;
      if (frame.at <= since) break;
      const reference = frames.findLast((other) => other.at <= frame.at - ACTIVITY_WINDOW_MS);
      if (reference === undefined || (await differs(reference, frame))) return frame.at;
    }
    return since;
  }

  async #sinceStart<Entry>(list: string, startedAt: number): Promise<ReadonlyArray<Entry>> {
    const entries = await orElse<unknown>(
      this.page.evaluate(
        `(window[${JSON.stringify(list)}] || []).filter((entry) => entry.at >= ${startedAt})`,
      ),
      [],
    );
    return JSON.parse(this.#options.redact(JSON.stringify(entries))) as ReadonlyArray<Entry>;
  }

  async #saveCookies(): Promise<void> {
    const file = NodePath.join(this.#options.stateDir, "cookies.json");
    const cookies = await this.#context.cookies().catch(() => undefined);
    if (cookies === undefined) return;
    await NodeFSP.writeFile(`${file}.next`, JSON.stringify(cookies), { mode: 0o600 });
    await NodeFSP.rename(`${file}.next`, file);
  }

  async #saveEvidence(observation: Observation, before: Frame | undefined): Promise<void> {
    const folder = NodePath.join(this.#options.outDir, observation.evidence);
    await NodeFSP.mkdir(folder, { recursive: true });
    const { changes, final, startedAt, ...summary } = observation;
    const files: ReadonlyArray<readonly [string, Buffer | undefined]> = [
      ["before.jpg", before?.data],
      ...changes.map((frame) => [frameName(frame, startedAt), frame.data] as const),
      ["final.jpg", final],
      ["step.json", Buffer.from(this.#options.redact(JSON.stringify(summary, null, 2)))],
    ];
    await Promise.all(
      files.map(([name, data]) =>
        data === undefined ? undefined : NodeFSP.writeFile(NodePath.join(folder, name), data),
      ),
    );
  }
}
