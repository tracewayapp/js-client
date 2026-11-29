import React, { Component } from "react";
import { captureException } from "./sdk.js";

export interface TracewayErrorBoundaryProps {
  children: React.ReactNode;
  fallback: React.ReactNode;
  onError?: (error: Error, errorInfo: React.ErrorInfo) => void;
}

interface TracewayErrorBoundaryState {
  hasError: boolean;
}

/**
 * Reports what its children throw while rendering and shows `fallback` in their place. `TracewayProvider` reports
 * render errors itself and throws them on; use this where a part of the screen should be replaced instead.
 */
export class TracewayErrorBoundary extends Component<
  TracewayErrorBoundaryProps,
  TracewayErrorBoundaryState
> {
  constructor(props: TracewayErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): TracewayErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    captureException(error);
    this.props.onError?.(error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}
