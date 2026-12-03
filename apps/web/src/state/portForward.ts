import { issueMediaTicket } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

const portForwardTicketAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return issueMediaTicket(prepared);
    })
    .pipe(Atom.withLabel(`port-forward-ticket:${environmentId}`)),
);

/** A fresh ticket the forwarded origin trades for its own cookie. */
export function issuePortForwardTicket(environmentId: EnvironmentId): Promise<string | null> {
  const atom = portForwardTicketAtom(environmentId);
  appAtomRegistry.refresh(atom);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
}

/** Resolves once the environment reports the port as forwarded, so the frame is not refused. */
export function waitForForwardedPort(environmentId: EnvironmentId, port: number): Promise<boolean> {
  const atom = serverEnvironment.settingsValueAtom(environmentId);
  const forwarded = () => appAtomRegistry.get(atom)?.forwardedPorts.includes(port) === true;
  if (forwarded()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (value: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 10_000);
    const unsubscribe = appAtomRegistry.subscribe(atom, () => {
      if (forwarded()) finish(true);
    });
  });
}
