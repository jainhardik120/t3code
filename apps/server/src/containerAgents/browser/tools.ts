// This runs in the browser container, outside the server and its Effect runtime.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Runs in the browser container, outside the server's Effect runtime.
import * as NodeTimersPromises from "node:timers/promises";

import type { Locator, Page } from "playwright-core";

import { differs, pickEvenly, shrinkForModel } from "./frames.ts";
import {
  ANCHORS,
  type Anchor,
  anchorPoint,
  FRAME_MS,
  glide,
  type Point,
  rest,
  REST_MS,
} from "./gesture.ts";
import type { Redact } from "./redact.ts";
import { type BrowserSession, frameName, type Observation } from "./session.ts";

const sleep = NodeTimersPromises.setTimeout;

const FILMSTRIP_WIDTH = 800;
/** Claude shrinks anything larger itself, and then coordinates read off it no longer fit the page. */
const FINAL_WIDTH = 1_568;
const SNAPSHOT_LIMIT = 20_000;
const ACTION_TIMEOUT_MS = 8_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const MAX_HOLD_MS = 10_000;
const MAX_WATCH_MS = 20_000;
/** Longer than any tool's own waits; past it, the page itself has stopped responding. */
const TOOL_TIMEOUT_MS = 90_000;

type JsonSchema = Readonly<Record<string, unknown>>;
type Content =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: "image/jpeg" };
export interface ToolResult {
  readonly content: ReadonlyArray<Content>;
  readonly isError?: boolean;
}

interface Target {
  readonly role?: string;
  readonly name?: string;
  readonly label?: string;
  readonly placeholder?: string;
  readonly text?: string;
  readonly exact?: boolean;
  readonly nth?: number;
  readonly x?: number;
  readonly y?: number;
}

/** What a model may send. Every field is checked where it is used. */
interface Arguments {
  readonly target?: Target;
  readonly at?: Anchor;
  readonly url?: string;
  readonly button?: "left" | "right" | "middle";
  readonly double?: boolean;
  readonly dialog?: "accept" | "dismiss";
  readonly text?: string;
  readonly secret?: string;
  readonly clear?: boolean;
  readonly submit?: boolean;
  readonly key?: string;
  readonly direction?: "down" | "up" | "left" | "right";
  readonly amount?: number;
  readonly modifiers?: ReadonlyArray<string>;
  readonly hold_ms?: number;
  readonly option?: string;
  readonly action?: "back" | "forward" | "reload";
  readonly ms?: number;
  readonly width?: number;
  readonly height?: number;
  readonly full_page?: boolean;
  readonly switch_to?: number;
  readonly watch_ms?: number;
  readonly frames?: number;
}

export interface BrowserTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly run: (args: Arguments) => Promise<ToolResult>;
}

/** A mistake the agent can correct, told to it as the tool's result. */
class ToolInputError extends Error {}

const TARGET: JsonSchema = {
  type: "object",
  description:
    "What to act on, the way a person would point at it: role + name (e.g. button 'Save'), or a field's label, its placeholder, or visible text; or x/y viewport coordinates read off the settled frame, never off the smaller in-between frames.",
  properties: {
    role: {
      type: "string",
      description:
        "ARIA role: button, link, textbox, checkbox, radio, combobox, tab, menuitem, option, row, cell, switch, dialog, heading, ...",
    },
    name: { type: "string", description: "Accessible name / visible label, with role." },
    label: { type: "string", description: "Form field label." },
    placeholder: { type: "string", description: "Input placeholder text." },
    text: { type: "string", description: "Visible text of the element." },
    exact: { type: "boolean", description: "Match name/label/text exactly." },
    nth: { type: "integer", description: "0-based pick when several elements match." },
    x: { type: "number", description: "Viewport x (CSS px)." },
    y: { type: "number", description: "Viewport y (CSS px)." },
  },
  additionalProperties: false,
};
const AT: JsonSchema = {
  type: "string",
  enum: [...ANCHORS],
  description:
    "Where in the element to aim: its center (default), or a quarter in from an edge, e.g. bottom to drop after a list item, top to drop before it.",
};
const FRAMES: JsonSchema = {
  type: "integer",
  description: "Most in-between frames to return (default 4, max 10).",
};
const WATCH = {
  watch_ms: {
    type: "integer",
    description:
      "Longest time to keep watching after the input (default 6000, max 20000). Watching ends earlier once the screen and network have been quiet ~0.7 s.",
  },
  frames: FRAMES,
};
const MODIFIERS = ["Alt", "Control", "Meta", "Shift"];

const schema = (
  properties: Readonly<Record<string, JsonSchema>>,
  required: ReadonlyArray<string> = [],
): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const watched = (
  properties: Readonly<Record<string, JsonSchema>>,
  required: ReadonlyArray<string> = [],
) => schema({ ...properties, ...WATCH }, required);

const text = (value: string): Content => ({ type: "text", text: value });
const failure = (message: string): ToolResult => ({ content: [text(message)], isError: true });
const image = async (data: Buffer, width: number): Promise<Content> => ({
  type: "image",
  data: (await shrinkForModel(data, width)).toString("base64"),
  mimeType: "image/jpeg",
});
const need = <Value>(value: Value | undefined, name: string): Value => {
  if (value === undefined) throw new ToolInputError(`\`${name}\` is required.`);
  return value;
};
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));

function pointOf(target: Target): Point | undefined {
  return target.x === undefined || target.y === undefined
    ? undefined
    : { x: target.x, y: target.y };
}

function describe(target: Target): string {
  const point = pointOf(target);
  if (point !== undefined) return `(${point.x.toFixed(0)}, ${point.y.toFixed(0)})`;
  const nth = target.nth === undefined ? "" : ` #${target.nth}`;
  if (target.role) return `${target.role}${target.name ? ` "${target.name}"` : ""}${nth}`;
  for (const key of ["label", "placeholder", "text"] as const) {
    if (target[key]) return `${key} "${target[key]}"${nth}`;
  }
  return JSON.stringify(target);
}

function locate(page: Page, target: Target): Locator {
  const exact = target.exact === true;
  if (target.role) {
    return page.getByRole(target.role as Parameters<Page["getByRole"]>[0], {
      ...(target.name === undefined ? {} : { name: target.name }),
      exact,
    });
  }
  if (target.label) return page.getByLabel(target.label, { exact });
  if (target.placeholder) return page.getByPlaceholder(target.placeholder, { exact });
  if (target.text) return page.getByText(target.text, { exact });
  throw new ToolInputError(
    target.name
      ? "`name` needs a `role` (e.g. role 'button')."
      : "target needs role(+name), label, placeholder, text, or x and y.",
  );
}

async function resolve(page: Page, target: Target): Promise<Locator | Point> {
  const point = pointOf(target);
  if (point !== undefined) return point;
  const locator = locate(page, target).filter({ visible: true });
  if (target.nth !== undefined) return locator.nth(target.nth);
  await locator
    .first()
    .waitFor({ state: "visible", timeout: 5_000 })
    .catch(() => {
      throw new ToolInputError(`nothing visible matches ${JSON.stringify(target)} after 5 s.`);
    });
  const count = await locator.count();
  if (count <= 1) return locator;
  const candidates = await Promise.all(
    Array.from({ length: Math.min(count, 8) }, async (_, index) => {
      const element = locator.nth(index);
      const label = await element.innerText({ timeout: 1_000 }).catch(() => "");
      const box = await element.boundingBox({ timeout: 1_000 }).catch(() => null);
      const where =
        box === null
          ? ""
          : ` at x=${(box.x + box.width / 2).toFixed(0)}, y=${(box.y + box.height / 2).toFixed(0)}`;
      return `  nth=${index}: "${label.replace(/\s+/g, " ").trim().slice(0, 60)}"${where}`;
    }),
  );
  throw new ToolInputError(
    `${count} visible elements match ${JSON.stringify(target)}; pass \`nth\` or be more specific:\n${candidates.join("\n")}`,
  );
}

const isPoint = (target: Locator | Point): target is Point => "x" in target;

function summarize(observation: Observation, notes: ReadonlyArray<string>): string {
  const { startedAt } = observation;
  const after = (at: number) => `+${Math.max(0, Math.round(at - startedAt))} ms`;
  const lines = [
    `step ${observation.step} · ${observation.label} · ${observation.error === undefined ? "done" : `FAILED: ${observation.error}`}`,
    observation.urlBefore === observation.urlAfter
      ? `url: ${observation.urlAfter}`
      : `url: ${observation.urlBefore} -> ${observation.urlAfter}`,
  ];
  if (observation.title) lines.push(`title: ${observation.title}`);
  const [first] = observation.changes;
  const last = observation.changes.at(-1);
  lines.push(
    first === undefined || last === undefined
      ? `screen: no visible change in ${observation.observedMs} ms`
      : `screen: first change ${after(first.at)}, last change ${after(last.at)}, ${observation.changedTotal} distinct frames, watched ${observation.observedMs} ms`,
  );
  if (observation.shifts.length > 0) {
    const total = observation.shifts.reduce((sum, shift) => sum + shift.value, 0);
    const worst = observation.shifts
      .toSorted((left, right) => right.value - left.value)
      .slice(0, 3)
      .map(
        (shift) =>
          `${shift.value.toFixed(3)} at ${after(shift.at)} (${shift.input ? "after input" : "unprompted"}; ${shift.sources.join(", ") || "unknown element"})`,
      );
    lines.push(`layout shift: total ${total.toFixed(3)}: ${worst.join("; ")}`);
  }
  const happened = [
    ...observation.events.map((event) => `${after(event.at)} ${event.text}`),
    ...observation.drags.map((drag) => {
      const target = drag.target ?? "the page";
      if (drag.type === "dragstart") return `${after(drag.at)} browser drag started on ${target}`;
      if (drag.type === "drop") return `${after(drag.at)} dropped on ${target}`;
      return `${after(drag.at)} browser drag ended: ${
        drag.effect === null || drag.effect === "none"
          ? "no place accepted the drop (cancelled, or let go outside one)"
          : `the drop was accepted (${drag.effect})`
      }`;
    }),
  ];
  lines.push(...happened.slice(0, 30));
  lines.push(`requests during step: ${observation.requests}`);
  if (observation.requestsPending) {
    lines.push("note: requests were still pending when observation stopped");
  }
  lines.push(...notes.map((note) => `note: ${note}`));
  lines.push(`evidence: /out/${observation.evidence}/`);
  return lines.join("\n");
}

const scaleNote = (pageWidth: number) =>
  pageWidth <= FINAL_WIDTH
    ? ""
    : `; shown smaller than the page, so multiply x and y read off it by ${(pageWidth / FINAL_WIDTH).toFixed(3)}`;

/** The observation as text, then the frames that changed, then the settled page. */
async function render(
  observation: Observation,
  frames: number,
  notes: ReadonlyArray<string>,
  pageWidth: number,
): Promise<ReadonlyArray<Content>> {
  const content: Array<Content> = [text(summarize(observation, notes))];
  let strip = pickEvenly(observation.changes, clamp(frames, 0, 10));
  const last = strip.at(-1);
  if (
    last !== undefined &&
    observation.final !== undefined &&
    !(await differs(last, { at: 0, data: observation.final }))
  ) {
    strip = strip.slice(0, -1);
  }
  for (const frame of strip) {
    const name = frameName(frame, observation.startedAt);
    content.push(text(`frame ${name.replace(".jpg", "")} (${observation.evidence}/${name})`));
    content.push(await image(frame.data, FILMSTRIP_WIDTH));
  }
  if (observation.final !== undefined) {
    content.push(text(`settled (${observation.evidence}/final.jpg)${scaleNote(pageWidth)}`));
    content.push(await image(observation.final, FINAL_WIDTH));
  }
  return content;
}

export function makeBrowserTools(input: {
  readonly session: BrowserSession;
  readonly secrets: Readonly<Record<string, string>>;
  readonly redact: Redact;
}): ReadonlyArray<BrowserTool> {
  const { session, secrets, redact } = input;

  const frozen = async (name: string): Promise<ToolResult> => {
    const last = session.lastFrame;
    const still = last === undefined ? undefined : await session.saveStill(last, "frozen");
    const url = await session.replaceFrozenTab();
    return {
      isError: true,
      content: [
        text(
          `The page stopped responding during \`${name}\`. Its tab (${url}) was closed and a new tab opened in the same session (still signed in) on a blank page; navigate to continue.`,
        ),
        ...(last === undefined
          ? []
          : [text(`last frame before the freeze (${still})`), await image(last, FINAL_WIDTH)]),
      ],
    };
  };

  const observe = async (
    args: Arguments,
    label: string,
    act: (() => Promise<unknown>) | undefined,
    options: {
      readonly prepare?: () => Promise<unknown>;
      readonly watchMs?: number;
      readonly notes?: () => ReadonlyArray<string>;
    } = {},
  ): Promise<ToolResult> => {
    const observation = await session.observe(label, act, {
      ...(options.prepare === undefined ? {} : { prepare: options.prepare }),
      maxMs: Math.min(args.watch_ms ?? options.watchMs ?? 6_000, MAX_WATCH_MS),
    });
    if (observation.error !== undefined && !(await session.answers())) return frozen(label);
    return {
      content: await render(
        observation,
        args.frames ?? 4,
        options.notes?.() ?? [],
        viewport().width,
      ),
      isError: observation.error !== undefined,
    };
  };

  const actOnTarget = async (
    args: Arguments,
    verb: string,
    onLocator: (locator: Locator) => Promise<unknown>,
    onPoint: (point: Point) => Promise<unknown>,
    // A trial click waits until the element can be pressed, so waiting is not timed as response.
    trial = true,
  ) => {
    const wanted = need(args.target, "target");
    const target = await resolve(session.page, wanted);
    const label = `${verb} ${describe(wanted)}`;
    return isPoint(target)
      ? observe(args, label, () => onPoint(target))
      : observe(
          args,
          label,
          () => onLocator(target),
          trial ? { prepare: () => target.click({ trial: true, timeout: ACTION_TIMEOUT_MS }) } : {},
        );
  };

  const typeInto = (args: Arguments, value: string, shown: string) => {
    const clear = args.clear !== false;
    const delay = Math.min(35, 3_000 / Math.max(value.length, 1));
    const enter = async () => {
      const { keyboard } = session.page;
      if (clear) {
        await keyboard.press("ControlOrMeta+a");
        await keyboard.press("Backspace");
      }
      await keyboard.type(value, { delay });
      if (args.submit === true) await keyboard.press("Enter");
    };
    return actOnTarget(
      args,
      `type ${shown} into`,
      async (locator) => {
        await locator.click({ timeout: ACTION_TIMEOUT_MS });
        await enter();
      },
      async ({ x, y }) => {
        await session.page.mouse.click(x, y);
        await enter();
      },
    );
  };

  const viewport = () => session.page.viewportSize() ?? { width: 1_440, height: 900 };

  const pointerNote = () => {
    if (session.held === undefined || session.pointer === undefined)
      return ["mouse button released"];
    const { x, y } = session.pointer;
    const keys =
      session.held.modifiers.length === 0 ? "" : ` with ${session.held.modifiers.join("+")}`;
    return [
      `pointer at (${x.toFixed(0)}, ${y.toFixed(0)}); left button held${keys}; end with pointer_up`,
    ];
  };

  const aim = async (args: Arguments, scroll: boolean): Promise<Point> => {
    const wanted = need(args.target, "target");
    const target = await resolve(session.page, wanted);
    let point: Point;
    if (isPoint(target)) point = target;
    else {
      if (scroll) await target.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS });
      const box = await target.boundingBox({ timeout: ACTION_TIMEOUT_MS });
      if (box === null) throw new ToolInputError(`${describe(wanted)} is not on screen.`);
      point = anchorPoint(box, args.at ?? "center");
    }
    const { width, height } = viewport();
    if (point.x < 0 || point.y < 0 || point.x >= width || point.y >= height) {
      throw new ToolInputError(
        `${describe(wanted)} is at (${point.x.toFixed(0)}, ${point.y.toFixed(0)}), outside the ${width}x${height} view. A held pointer cannot jump there: move it near the edge of the page or of the scrolling area to see whether it scrolls by itself, or turn the wheel with scroll, then aim again.`,
      );
    }
    return point;
  };

  const travel = async (points: ReadonlyArray<Point>, intervalMs: number) => {
    let due = performance.now();
    for (const point of points) {
      await session.page.mouse.move(point.x, point.y);
      session.pointer = point;
      due += intervalMs;
      await sleep(Math.max(0, due - performance.now()));
    }
  };

  const typing = {
    target: TARGET,
    clear: { type: "boolean", description: "Clear the field first (default true)." },
    submit: { type: "boolean", description: "Press Enter afterwards." },
  };

  const tools: ReadonlyArray<BrowserTool & { readonly whileHeld?: true }> = [
    {
      name: "navigate",
      description: "Go to a URL, as if typed into the address bar, and watch the page load.",
      inputSchema: watched({ url: { type: "string" } }, ["url"]),
      run: (args) => {
        const url = need(args.url, "url");
        return observe(
          args,
          `navigate ${url}`,
          () => session.page.goto(url, { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS }),
          { watchMs: 10_000 },
        );
      },
    },
    {
      name: "click",
      description: "Click an element (or a point) and watch what happens.",
      inputSchema: watched(
        {
          target: TARGET,
          button: { type: "string", enum: ["left", "right", "middle"] },
          double: { type: "boolean" },
          dialog: {
            type: "string",
            enum: ["accept", "dismiss"],
            description: "How to answer a browser confirm/alert this opens (default dismiss).",
          },
        },
        ["target"],
      ),
      run: async (args) => {
        const options = { button: args.button ?? "left", clickCount: args.double ? 2 : 1 } as const;
        session.dialogAnswer = args.dialog ?? "dismiss";
        try {
          return await actOnTarget(
            args,
            args.double ? "double-click" : "click",
            (locator) => locator.click({ ...options, timeout: ACTION_TIMEOUT_MS }),
            ({ x, y }) => session.page.mouse.click(x, y, options),
          );
        } finally {
          session.dialogAnswer = "dismiss";
        }
      },
    },
    {
      name: "type",
      description:
        "Click into a field and type text key by key (like a person), then watch the result.",
      inputSchema: watched({ ...typing, text: { type: "string" } }, ["target", "text"]),
      run: (args) => {
        const value = need(args.text, "text");
        return typeInto(args, value, value.length > 40 ? `"${value.slice(0, 40)}…"` : `"${value}"`);
      },
    },
    {
      name: "type_secret",
      description:
        "Type a sign-in secret you were given by name (its value is never shown to you)." +
        ` Available: ${Object.keys(secrets).toSorted().join(", ") || "none"}.`,
      inputSchema: watched({ ...typing, secret: { type: "string", description: "Secret name." } }, [
        "target",
        "secret",
      ]),
      run: async (args) => {
        const name = need(args.secret, "secret");
        const value = Object.hasOwn(secrets, name) ? secrets[name] : undefined;
        if (value === undefined) return failure(`no secret named "${name}".`);
        return typeInto(args, value, `secret:${name}`);
      },
    },
    {
      name: "press",
      description:
        "Press a key or chord (Enter, Escape, Tab, Shift+Tab, ArrowDown, Control+k, ...).",
      inputSchema: watched({ key: { type: "string" } }, ["key"]),
      whileHeld: true,
      run: (args) => {
        const key = need(args.key, "key");
        return observe(args, `press ${key}`, () => session.page.keyboard.press(key));
      },
    },
    {
      name: "hover",
      description:
        "Move the mouse over an element (or point) and watch for hover effects or tooltips.",
      inputSchema: watched({ target: TARGET }, ["target"]),
      run: (args) =>
        actOnTarget(
          args,
          "hover",
          (locator) => locator.hover({ timeout: ACTION_TIMEOUT_MS }),
          ({ x, y }) => session.page.mouse.move(x, y, { steps: 8 }),
          false,
        ),
    },
    {
      name: "pointer_down",
      description:
        "Start a drag: move the mouse onto an element (or point) and press and hold the left button. It stays held while you look at the screen and act with pointer_move, then let go with pointer_up; until then only pointer_move, pointer_up, press (Escape to cancel), scroll, wait, snapshot and screenshot are available. Frames never show the mouse cursor, nor the browser's own drag image (the faint copy of an item that follows the pointer in native drag and drop); a preview the page draws itself shows.",
      inputSchema: watched(
        {
          target: TARGET,
          at: AT,
          modifiers: {
            type: "array",
            items: { type: "string", enum: MODIFIERS },
            description:
              "Keys held for the whole drag, e.g. Alt to copy, Shift to constrain or add to a selection.",
          },
        },
        ["target"],
      ),
      run: async (args) => {
        const modifiers = args.modifiers ?? [];
        const unknown = modifiers.find((name) => !MODIFIERS.includes(name));
        if (unknown !== undefined) return failure(`unknown modifier "${unknown}".`);
        const point = await aim(args, true);
        const act = async () => {
          const { mouse, keyboard } = session.page;
          await mouse.move(point.x, point.y, { steps: 8 });
          for (const key of modifiers) await keyboard.down(key);
          await mouse.down();
          session.pointer = point;
          session.held = { modifiers };
        };
        return observe(args, `press and hold on ${describe(args.target ?? {})}`, act, {
          notes: pointerNote,
        });
      },
    },
    {
      name: "pointer_move",
      description:
        "Move the held pointer to an element (or point) the way a hand does, gliding over whatever lies between, and watch the page respond: what lifts, which places light up, where it would land. The in-between frames show the places passed on the way; only the settled frame shows the spot under the pointer now. Move several times to pass over places a person would, and hold still a while (hold_ms) where hovering should do something (open a folder, scroll the list near its edge).",
      inputSchema: watched(
        {
          target: TARGET,
          at: AT,
          hold_ms: {
            type: "integer",
            description: `Rest there this long after arriving (max ${MAX_HOLD_MS}).`,
          },
        },
        ["target"],
      ),
      whileHeld: true,
      run: async (args) => {
        const start = session.pointer;
        if (session.held === undefined || start === undefined) {
          return failure("no drag in progress; start one with pointer_down.");
        }
        const point = await aim(args, false);
        const holdMs = clamp(args.hold_ms ?? 0, 0, MAX_HOLD_MS);
        const act = async () => {
          await travel(glide(start, point), FRAME_MS);
          await travel(rest(point, holdMs), REST_MS);
        };
        const label = `drag to ${describe(args.target ?? {})}`;
        return observe(args, holdMs > 0 ? `${label} and hold ${holdMs} ms` : label, act, {
          notes: pointerNote,
        });
      },
    },
    {
      name: "pointer_up",
      description:
        "Finish a drag: glide the held pointer to an element (or point) and let go, or let go where it is when no target is given. Watch what lands where.",
      inputSchema: watched({ target: TARGET, at: AT }),
      whileHeld: true,
      run: async (args) => {
        const { held, pointer: start } = session;
        if (held === undefined || start === undefined) {
          return failure("no drag in progress; start one with pointer_down.");
        }
        const point = args.target === undefined ? undefined : await aim(args, false);
        const act = async () => {
          try {
            if (point !== undefined) await travel(glide(start, point), FRAME_MS);
            await session.page.mouse.up();
          } finally {
            for (const key of held.modifiers.toReversed()) await session.page.keyboard.up(key);
            session.held = undefined;
          }
        };
        const label = args.target === undefined ? "let go" : `let go on ${describe(args.target)}`;
        return observe(args, label, act, { notes: pointerNote });
      },
    },
    {
      name: "scroll",
      description:
        "Scroll the page (or the scrollable area under a target) with the mouse wheel. During a drag the wheel turns where the held pointer is, and the target is ignored.",
      inputSchema: watched(
        {
          direction: { type: "string", enum: ["down", "up", "left", "right"] },
          amount: { type: "integer", description: "Pixels (default 600)." },
          target: TARGET,
        },
        ["direction"],
      ),
      whileHeld: true,
      run: async (args) => {
        const direction = need(args.direction, "direction");
        const amount = args.amount ?? 600;
        const sign = direction === "up" || direction === "left" ? -amount : amount;
        const sideways = direction === "left" || direction === "right";
        const { width, height } = viewport();
        const held = session.held === undefined ? undefined : session.pointer;
        let point = held ?? { x: width / 2, y: height / 2 };
        if (held === undefined && args.target !== undefined) {
          const target = await resolve(session.page, args.target);
          const box = isPoint(target) ? null : await target.boundingBox();
          if (isPoint(target)) point = target;
          else if (box !== null) point = anchorPoint(box, "center");
        }
        const act = async () => {
          await session.page.mouse.move(point.x, point.y);
          await session.page.mouse.wheel(sideways ? sign : 0, sideways ? 0 : sign);
        };
        return observe(
          args,
          `scroll ${direction} ${amount}px`,
          act,
          held === undefined ? {} : { notes: pointerNote },
        );
      },
    },
    {
      name: "select",
      description: "Choose an option in a native <select> dropdown by its visible label.",
      inputSchema: watched({ target: TARGET, option: { type: "string" } }, ["target", "option"]),
      run: (args) => {
        const option = need(args.option, "option");
        return actOnTarget(
          args,
          `select "${option}" in`,
          (locator) => locator.selectOption({ label: option }, { timeout: ACTION_TIMEOUT_MS }),
          () => Promise.reject(new Error("select needs an element target, not coordinates.")),
          false,
        );
      },
    },
    {
      name: "history",
      description: "Use the browser's Back, Forward or Reload.",
      inputSchema: watched({ action: { type: "string", enum: ["back", "forward", "reload"] } }, [
        "action",
      ]),
      run: (args) => {
        const action = need(args.action, "action");
        const { page } = session;
        const options = { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS } as const;
        const go = {
          back: () => page.goBack(options),
          forward: () => page.goForward(options),
          reload: () => page.reload(options),
        };
        return observe(args, action, go[action], { watchMs: 10_000 });
      },
    },
    {
      name: "wait",
      description: "Do nothing and keep watching the screen for a while (e.g. a slow load).",
      inputSchema: schema(
        {
          ms: { type: "integer", description: "How long to watch (max 20000)." },
          frames: FRAMES,
        },
        ["ms"],
      ),
      whileHeld: true,
      run: (args) => {
        const ms = clamp(need(args.ms, "ms"), 100, MAX_WATCH_MS);
        return observe({ ...args, watch_ms: ms }, `wait ${ms} ms`, () => sleep(ms));
      },
    },
    {
      name: "set_viewport",
      description: "Resize the browser window (e.g. 390x844 for a phone, 768x1024 for a tablet).",
      inputSchema: watched({ width: { type: "integer" }, height: { type: "integer" } }, [
        "width",
        "height",
      ]),
      run: (args) => {
        const width = clamp(need(args.width, "width"), 320, 2_560);
        const height = clamp(need(args.height, "height"), 480, 1_600);
        return observe(args, `resize to ${width}x${height}`, () =>
          session.setViewport(width, height),
        );
      },
    },
    {
      name: "snapshot",
      description:
        "Read the page's accessibility tree (what a screen reader would announce): roles, names, states. No images.",
      inputSchema: schema({}),
      whileHeld: true,
      run: async () => {
        const { page, tabs } = session;
        const tree = await page.locator("body").ariaSnapshot({ timeout: 10_000 });
        const scroll = await page.evaluate<string>(
          "`scroll x=${Math.round(scrollX)} y=${Math.round(scrollY)}; document ${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`",
        );
        const { width, height } = viewport();
        const header = [
          `url: ${page.url()}`,
          `title: ${await page.title()}`,
          `viewport: ${width}x${height}; ${scroll}`,
          ...(tabs.length > 1 ? [`tabs open: ${tabs.length} (active: ${tabs.indexOf(page)})`] : []),
        ];
        const shown =
          tree.length > SNAPSHOT_LIMIT ? `${tree.slice(0, SNAPSHOT_LIMIT)}\n… (truncated)` : tree;
        return { content: [text(`${header.join("\n")}\n\n${shown}`)] };
      },
    },
    {
      name: "screenshot",
      description: "Take a still screenshot of the current view, or of the whole scrollable page.",
      inputSchema: schema({ full_page: { type: "boolean" } }),
      whileHeld: true,
      run: async (args) => {
        const fullPage = args.full_page === true;
        const data = await session.page.screenshot({ type: "jpeg", quality: 80, fullPage });
        const name = await session.saveStill(data, fullPage ? "full-page" : "view");
        return {
          content: [
            text(`saved /out/${name}${fullPage ? "" : scaleNote(viewport().width)}`),
            await image(data, FINAL_WIDTH),
          ],
        };
      },
    },
    {
      name: "tabs",
      description: "List open tabs, or switch to one by index.",
      inputSchema: schema({ switch_to: { type: "integer" } }),
      run: async (args) => {
        if (args.switch_to !== undefined) await session.switchTab(args.switch_to);
        const lines = await Promise.all(
          session.tabs.map(
            async (page, index) =>
              `${page === session.page ? "*" : " "} ${index}: ${await page.title()} (${page.url()})`,
          ),
        );
        return { content: [text(lines.join("\n"))] };
      },
    },
  ];

  const redacted = (result: ToolResult): ToolResult => ({
    ...result,
    content: result.content.map((part) =>
      part.type === "text" ? { ...part, text: redact(part.text) } : part,
    ),
  });

  return tools.map(({ whileHeld, ...tool }) => ({
    ...tool,
    run: async (args) => {
      if (session.held !== undefined && whileHeld !== true) {
        return failure(
          `\`${tool.name}\` would break the drag in progress: the left button is still held. Finish it with pointer_up (with no target it lets go where it is).`,
        );
      }
      const timeout = new AbortController();
      try {
        return redacted(
          await Promise.race([
            tool.run(args),
            sleep(TOOL_TIMEOUT_MS, undefined, { signal: timeout.signal }).then(() =>
              frozen(tool.name),
            ),
          ]),
        );
      } catch (cause) {
        return failure(redact(cause instanceof Error ? cause.message.slice(0, 2_000) : "failed"));
      } finally {
        timeout.abort();
      }
    },
  }));
}
