import type { ForwardState } from "./port-forward";

/** How long a tapped link waits. After the app was in the background, or the
 *  phone changed networks, the list of ports is old until it is connected
 *  again. */
const PATIENCE_MS = 8_000;

export interface PortSource {
  now(): ForwardState;
  subscribe(listener: () => void): () => void;
  /** Reads the computer's list again and listens on its ports. Rejects
   *  without a connection. */
  ask(): Promise<void>;
}

/**
 * Waits until the phone listens on `port` (or could not), or the computer
 * says that no server is there. False when it did not answer in time: then
 * the list says nothing about the port.
 */
export function settlePort(
  port: number,
  source: PortSource,
  patience = PATIENCE_MS,
): Promise<boolean> {
  const isDecided = () => {
    const { listening, failed } = source.now();
    return listening.has(port) || failed.has(port);
  };
  if (isDecided()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const settle = (known: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(known);
    };
    const timer = setTimeout(() => settle(false), patience);
    const unsubscribe = source.subscribe(() => {
      if (isDecided()) settle(true);
    });
    source.ask().then(
      () => settle(true),
      // Connecting again also brings the list; `subscribe` hears of it.
      () => undefined,
    );
  });
}
