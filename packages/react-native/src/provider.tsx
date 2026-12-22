import React, { Component, createContext } from "react";
import type { TracewayReactNativeOptions } from "./client.js";
import {
  init,
  captureException,
  captureExceptionWithAttributes,
  captureMessage,
  log,
  recordAction,
  recordNavigation,
  setDeviceAttributes,
  setRoute,
  startInteraction,
  track,
} from "./sdk.js";

export interface TracewayContextValue {
  captureException: typeof captureException;
  captureExceptionWithAttributes: typeof captureExceptionWithAttributes;
  captureMessage: typeof captureMessage;
  log: typeof log;
  recordAction: typeof recordAction;
  recordNavigation: typeof recordNavigation;
  setRoute: typeof setRoute;
  startInteraction: typeof startInteraction;
  track: typeof track;
  /** @deprecated See `setDeviceAttributes`. */
  setDeviceAttributes: typeof setDeviceAttributes;
}

export const TracewayContext = createContext<TracewayContextValue | null>(null);

const contextValue: TracewayContextValue = {
  captureException,
  captureExceptionWithAttributes,
  captureMessage,
  log,
  recordAction,
  recordNavigation,
  setRoute,
  startInteraction,
  track,
  setDeviceAttributes,
};

export interface TracewayProviderProps {
  /** The project token. */
  token?: string;
  /** The Traceway server; default Traceway Cloud. */
  baseUrl?: string;
  /** @deprecated Use `token` (and `baseUrl` for a server of your own). */
  connectionString?: string;
  options?: TracewayReactNativeOptions;
  children: React.ReactNode;
}

interface TracewayProviderState {
  thrown: Error | null;
}

/**
 * Starts the SDK when it is constructed and reports what its children throw while rendering, then throws it on,
 * so an error boundary of the app's own still sees it.
 */
export class TracewayProvider extends Component<
  TracewayProviderProps,
  TracewayProviderState
> {
  state: TracewayProviderState = { thrown: null };

  constructor(props: TracewayProviderProps) {
    super(props);
    if (props.token || !props.connectionString)
      init({
        ...props.options,
        token: props.token ?? props.options?.token,
        baseUrl: props.baseUrl ?? props.options?.baseUrl,
      });
    else init(props.connectionString, props.options);
  }

  static getDerivedStateFromError(error: Error): TracewayProviderState {
    captureException(error);
    return { thrown: error };
  }

  render(): React.ReactNode {
    if (this.state.thrown) {
      throw this.state.thrown;
    }
    return (
      <TracewayContext.Provider value={contextValue}>
        {this.props.children}
      </TracewayContext.Provider>
    );
  }
}
