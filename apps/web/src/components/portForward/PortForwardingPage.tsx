/* oxlint-disable t3code/no-untranslated-copy -- self-hosted feature, English only */
import {
  AuthPreviewOperateScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  parsePortForwardTemplate,
  portForwardAuthUrl,
  resolvePortForwardAddress,
} from "@t3tools/shared/portForward";
import { ArrowRightIcon, GlobeIcon, RotateCwIcon } from "lucide-react";
import { type FormEvent, useEffect, useEffectEvent, useRef, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useDiscoveredPortsState } from "../../portDiscoveryState";
import { type RightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { issuePortForwardTicket, waitForForwardedPort } from "../../state/portForward";
import { useEnvironmentScope } from "../../state/session";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

interface PortForwardingPageProps {
  readonly environmentId?: EnvironmentId | undefined;
  readonly url?: string | undefined;
}

export function PortForwardingPage(props: PortForwardingPageProps) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = props.environmentId ?? primaryEnvironmentId;
  return (
    <AppRouteModal label="Ports">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center gap-1 border-b ps-5 pe-2">
          <h1 className="flex-1 text-sm font-medium">Ports</h1>
          <AppRouteModalClose />
        </header>
        {environmentId === null ? (
          <p className="p-5 text-sm text-muted-foreground">
            Connect to an environment to forward its ports.
          </p>
        ) : (
          <PortForwarding key={environmentId} environmentId={environmentId} url={props.url} />
        )}
      </div>
    </AppRouteModal>
  );
}

/** A right panel tab: one forwarded page, kept mounted while other tabs show. */
export function PortForwardPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly surface: Extract<RightPanelSurface, { kind: "port" }>;
  readonly hidden: boolean;
}) {
  const { threadRef, surface } = props;
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", props.hidden && "hidden")}>
      <PortForwarding
        key={props.environmentId}
        environmentId={props.environmentId}
        url={surface.url ?? undefined}
        compact
        onLocationChange={(url) =>
          useRightPanelStore.getState().setPortUrl(threadRef, surface.id, url)
        }
      />
    </div>
  );
}

function PortForwarding(props: {
  readonly environmentId: EnvironmentId;
  readonly url: string | undefined;
  /** One column for the right panel: address bar on top, then the port list or the page. */
  readonly compact?: boolean;
  readonly onLocationChange?: (url: string) => void;
}) {
  const { compact = false, onLocationChange } = props;
  const { environmentId } = props;
  const templateSetting = useEnvironmentSettings(environmentId, (s) => s.portForwardUrlTemplate);
  const forwardedPorts = useEnvironmentSettings(environmentId, (s) => s.forwardedPorts);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const canConfigure = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const discovered = useDiscoveredPortsState(environmentId).servers;
  const template = parsePortForwardTemplate(templateSetting);

  const [templateDraft, setTemplateDraft] = useState(templateSetting);
  const [editingTemplate, setEditingTemplate] = useState(false);
  const [address, setAddress] = useState(props.url ?? "");
  const [frame, setFrame] = useState<{ readonly src: string; readonly port: number } | null>(null);
  const [opening, setOpening] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const initialUrl = useRef(props.url);

  const setForwarded = (port: number, forwarded: boolean) => {
    const next = forwarded
      ? [...new Set([...forwardedPorts, port])].toSorted((a, b) => a - b)
      : forwardedPorts.filter((value) => value !== port);
    updateSettings({ forwardedPorts: next });
    if (!forwarded && frame?.port === port) setFrame(null);
  };

  const openAddress = async (input: string) => {
    if (template === null) return;
    const target = resolvePortForwardAddress(template, input);
    if (target === null) {
      toastManager.add({
        type: "warning",
        title: "Not a localhost address",
        description: "Enter a port or a URL such as http://localhost:3000/path.",
      });
      return;
    }
    if (!forwardedPorts.includes(target.port)) {
      if (!canConfigure) {
        toastManager.add({
          type: "warning",
          title: `localhost:${target.port} is not forwarded`,
          description: "This connection cannot change which ports are forwarded.",
        });
        return;
      }
      setForwarded(target.port, true);
      if (!(await waitForForwardedPort(environmentId, target.port))) {
        toastManager.add({ type: "error", title: `Could not forward localhost:${target.port}` });
        return;
      }
    }
    const ticket = await issuePortForwardTicket(environmentId);
    if (ticket === null) {
      toastManager.add({ type: "error", title: "Could not sign in to the forwarded port" });
      return;
    }
    // A page calls its other ports too, and each forwarded origin needs its own cookie.
    await Promise.all(
      forwardedPorts
        .filter((port) => port !== target.port)
        .map((port) =>
          fetch(portForwardAuthUrl(template, port, ticket), {
            mode: "no-cors",
            credentials: "include",
          }).catch(() => undefined),
        ),
    );
    const location = `http://localhost:${target.port}${target.path}`;
    setAddress(location);
    onLocationChange?.(location);
    setFrame({
      port: target.port,
      src: portForwardAuthUrl(template, target.port, ticket, target.path),
    });
  };

  const open = (input: string) => {
    setOpening(true);
    void openAddress(input).finally(() => setOpening(false));
  };

  const reportLocation = useEffectEvent((url: string) => {
    setAddress(url);
    onLocationChange?.(url);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows navigations inside the cross-origin frame, which only it can report.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; url?: unknown } | null;
      if (data?.type === "t3-port:location" && typeof data.url === "string") {
        reportLocation(data.url);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a ?url= link opens once the environment's template has loaded.
  useEffect(() => {
    if (template === null || initialUrl.current === undefined) return;
    const url = initialUrl.current;
    initialUrl.current = undefined;
    open(url);
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    open(address);
  };

  const ports = [
    ...new Map(
      [
        ...discovered.map((server) => ({ port: server.port, label: server.processName })),
        ...forwardedPorts.map((port) => ({ port, label: null })),
      ]
        .toReversed()
        .map((entry) => [entry.port, entry] as const),
    ).values(),
  ].toSorted((a, b) => a.port - b.port);

  if (template === null || editingTemplate) {
    return (
      <div className="flex max-w-xl flex-col gap-3 p-5 text-sm">
        <p className="text-muted-foreground">
          Forwarded ports open inside T3 Code at their own address. Route a wildcard hostname to
          this server, then enter the address pattern with <code>{"{port}"}</code> where the port
          goes, such as <code>{"https://{port}-t3.example.com"}</code>.
        </p>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (parsePortForwardTemplate(templateDraft) === null) {
              toastManager.add({
                type: "warning",
                title: "Invalid address pattern",
                description:
                  "Use http(s)://, one {port} in the first part of the hostname, and no path.",
              });
              return;
            }
            updateSettings({ portForwardUrlTemplate: templateDraft.trim() });
            setEditingTemplate(false);
            setFrame(null);
          }}
        >
          <Input
            aria-label="Forwarded address pattern"
            placeholder="https://{port}-t3.example.com"
            value={templateDraft}
            disabled={!canConfigure}
            onChange={(event) => setTemplateDraft(event.target.value)}
          />
          <Button type="submit" disabled={!canConfigure}>
            Save
          </Button>
          {template !== null ? (
            <Button type="button" variant="ghost" onClick={() => setEditingTemplate(false)}>
              Cancel
            </Button>
          ) : null}
        </form>
      </div>
    );
  }

  const portList = (
    <>
      <ScrollArea className="min-h-0 flex-1">
        <ul className="m-0 list-none p-2">
          {ports.length === 0 ? (
            <li className="p-3 text-sm text-muted-foreground">
              No servers are listening. Start one, or enter a port above.
            </li>
          ) : null}
          {ports.map(({ port, label }) => {
            const forwarded = forwardedPorts.includes(port);
            return (
              <li key={port} className="flex items-center gap-2 rounded-lg px-2 py-0.5">
                <Button
                  variant="ghost"
                  size="sm-multiline"
                  className="min-w-0 flex-1 justify-start text-left"
                  disabled={!canOperate || opening}
                  onClick={() => open(String(port))}
                >
                  <GlobeIcon aria-hidden />
                  <span className="flex min-w-0 flex-col">
                    <span className="whitespace-nowrap">localhost:{port}</span>
                    {label ? (
                      <span className="truncate text-xs text-muted-foreground">{label}</span>
                    ) : null}
                  </span>
                </Button>
                <Switch
                  aria-label={`Forward localhost:${port}`}
                  checked={forwarded}
                  disabled={!canConfigure}
                  onCheckedChange={(checked) => setForwarded(port, Boolean(checked))}
                />
              </li>
            );
          })}
        </ul>
      </ScrollArea>
      <div className="flex items-start gap-2 border-t p-3 text-xs text-muted-foreground">
        <p className="min-w-0 flex-1 break-all">
          Forwarded ports load only inside T3 Code, at {templateSetting}.
        </p>
        {canConfigure ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              setTemplateDraft(templateSetting);
              setEditingTemplate(true);
            }}
          >
            Change
          </Button>
        ) : null}
      </div>
    </>
  );

  const addressBar = (
    <form className="flex shrink-0 items-center gap-1 border-b p-2" onSubmit={submit}>
      {frame !== null ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={compact ? undefined : "md:hidden"}
          onClick={() => setFrame(null)}
        >
          Ports
        </Button>
      ) : null}
      <Input
        size="sm"
        aria-label="Address"
        placeholder="http://localhost:3000/ or a port"
        value={address}
        disabled={!canOperate}
        onChange={(event) => setAddress(event.target.value)}
      />
      <Button type="submit" variant="ghost" size="icon-sm" aria-label="Open" disabled={opening}>
        <ArrowRightIcon aria-hidden />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Reload"
        disabled={frame === null || opening}
        onClick={() => open(address)}
      >
        <RotateCwIcon aria-hidden />
      </Button>
    </form>
  );

  const page =
    frame === null ? null : (
      // oxlint-disable-next-line react/iframe-missing-sandbox -- A forwarded dev server is a whole app on its own origin and needs its scripts and storage.
      <iframe
        ref={frameRef}
        key={frame.src}
        title={`localhost:${frame.port}`}
        src={frame.src}
        className="min-h-0 w-full flex-1 border-0 bg-white"
        allow="clipboard-read; clipboard-write; fullscreen; camera; microphone; geolocation"
      />
    );

  if (compact) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {addressBar}
        {page ?? portList}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <aside
        className={
          frame === null
            ? "flex min-h-0 flex-1 flex-col md:w-64 md:flex-none md:border-e"
            : "hidden min-h-0 flex-col md:flex md:w-64 md:flex-none md:border-e"
        }
      >
        {portList}
      </aside>
      <section
        className={
          frame === null ? "hidden min-h-0 flex-1 flex-col md:flex" : "flex min-h-0 flex-1 flex-col"
        }
      >
        {addressBar}
        {page ?? (
          <p className="p-5 text-sm text-muted-foreground">
            Pick a port, or paste a localhost URL, such as a sign-in callback, to open it here.
          </p>
        )}
      </section>
    </div>
  );
}
