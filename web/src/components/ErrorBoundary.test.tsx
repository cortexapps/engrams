import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

afterEach(() => vi.restoreAllMocks());

it("contains a child failure and remounts the child on retry", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let broken = true;
  function Child() {
    if (broken) throw new Error("private failure detail");
    return <p>Ready</p>;
  }
  render(
    <>
      <p>Other pane</p>
      <ErrorBoundary>
        <Child />
      </ErrorBoundary>
    </>,
  );
  expect(screen.getByRole("alert").textContent).toContain("This view could not load");
  expect(screen.queryByText("private failure detail")).toBeNull();
  expect(screen.getByText("Other pane")).toBeTruthy();
  broken = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(screen.getByText("Ready")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});
