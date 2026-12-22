// @vitest-environment jsdom

import { render } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TracewayErrorBoundary } from "./error-boundary.js";
import { TracewayProvider } from "./provider.js";
import * as sdk from "./sdk.js";
import { TracewayMask } from "./traceway-mask.js";
import { useTraceway } from "./use-traceway.js";

vi.mock("./sdk.js", () => ({
  init: vi.fn(),
  captureException: vi.fn(),
  captureExceptionWithAttributes: vi.fn(),
  captureMessage: vi.fn(),
  log: vi.fn(),
  recordAction: vi.fn(),
  recordNavigation: vi.fn(),
  setDeviceAttributes: vi.fn(),
  setRoute: vi.fn(),
  startInteraction: vi.fn(),
  track: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

describe("TracewayProvider", () => {
  it("starts the SDK with the token before its children render", () => {
    const order: string[] = [];
    (sdk.init as ReturnType<typeof vi.fn>).mockImplementation(() => order.push("init"));
    function Child() {
      order.push("child");
      return null;
    }
    render(
      <TracewayProvider token="test-token" baseUrl="https://traceway.example.com" options={{ debug: true }}>
        <Child />
      </TracewayProvider>,
    );
    expect(sdk.init).toHaveBeenCalledWith({
      debug: true,
      token: "test-token",
      baseUrl: "https://traceway.example.com",
    });
    expect(order[0]).toBe("init");
  });

  it("still takes a 1.x connection string", () => {
    render(
      <TracewayProvider connectionString="test-token@https://traceway.example.com/api/report">
        <span />
      </TracewayProvider>,
    );
    expect(sdk.init).toHaveBeenCalledWith(
      "test-token@https://traceway.example.com/api/report",
      undefined,
    );
  });

  it("preserves options.token when the top-level token prop is omitted", () => {
    render(
      <TracewayProvider options={{ token: "opt-token", baseUrl: "https://opt.example.com" }}>
        <span />
      </TracewayProvider>,
    );
    expect(sdk.init).toHaveBeenCalledWith({
      token: "opt-token",
      baseUrl: "https://opt.example.com",
    });
  });

  it("lets top-level token override options.token", () => {
    render(
      <TracewayProvider token="prop-token" options={{ token: "opt-token" }}>
        <span />
      </TracewayProvider>,
    );
    expect(sdk.init).toHaveBeenCalledWith({
      token: "prop-token",
      baseUrl: undefined,
    });
  });

  it("reports what a child throws while rendering and throws it on", () => {
    const error = new Error("render failed");
    function Broken(): React.ReactElement {
      throw error;
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      render(
        <TracewayProvider token="test-token">
          <Broken />
        </TracewayProvider>,
      ),
    ).toThrow("render failed");
    expect(sdk.captureException).toHaveBeenCalledWith(error);
  });

  it("gives its children the capture functions through useTraceway", () => {
    let seen: ReturnType<typeof useTraceway> | null = null;
    function Child() {
      seen = useTraceway();
      return null;
    }
    render(
      <TracewayProvider token="test-token">
        <Child />
      </TracewayProvider>,
    );
    expect(seen!.captureException).toBe(sdk.captureException);
    expect(seen!.recordNavigation).toBe(sdk.recordNavigation);
    expect(seen!.log).toBe(sdk.log);
  });
});

describe("TracewayErrorBoundary", () => {
  it("reports the error and shows the fallback in place of the children", () => {
    function Broken(): React.ReactElement {
      throw new Error("list failed");
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onError = vi.fn();
    const { getByText } = render(
      <TracewayErrorBoundary fallback={<p>Something went wrong</p>} onError={onError}>
        <Broken />
      </TracewayErrorBoundary>,
    );
    expect(getByText("Something went wrong")).toBeTruthy();
    expect(sdk.captureException).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("TracewayMask", () => {
  it("is a view the native recorders find by its marker and React Native keeps as the parent of its children", () => {
    const { getByTestId } = render(
      <TracewayMask testID="mine" nativeID="mine">
        <span>4242 4242 4242 4242</span>
      </TracewayMask>,
    );
    const view = getByTestId("traceway-mask");
    expect(view.getAttribute("data-collapsable")).toBe("false");
    expect(view.getAttribute("data-nativeid")).toBe("traceway-mask");
    expect(view.textContent).toBe("4242 4242 4242 4242");
  });

  it("mode blank marks a blank box", () => {
    const { getByTestId } = render(
      <TracewayMask mode="blank">
        <span>secret</span>
      </TracewayMask>,
    );
    expect(getByTestId("traceway-blank")).toBeTruthy();
  });
});
