import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import ConsoleError from "./error";

describe("console error boundary", () => {
  afterEach(() => vi.restoreAllMocks());
  const quietConsole = () => vi.spyOn(console, "error").mockImplementation(() => {});

  it("shows the digest of a server error, which matches the portal's error log line", () => {
    quietConsole();
    const err = Object.assign(new Error("An error occurred in the Server Components render."), { digest: "2841936503" });
    render(<ConsoleError error={err} retry={() => {}} />);
    expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeTruthy();
    expect(screen.getByText("2841936503")).toBeTruthy();
  });

  it("shows the request ID of an API error", () => {
    quietConsole();
    render(<ConsoleError error={new ApiError(500, "INTERNAL", "An unexpected error occurred", [], "req-7f3a")} retry={() => {}} />);
    expect(screen.getByText("An unexpected error occurred (request ID: req-7f3a)")).toBeTruthy();
  });

  it("copes with a thrown value that is not an Error", () => {
    quietConsole();
    render(<ConsoleError error="boom" retry={() => {}} />);
    expect(screen.getByText("Something went wrong", { selector: "p" })).toBeTruthy();
  });

  it("retries the page and logs the error to the browser console", () => {
    const log = quietConsole();
    const retry = vi.fn();
    const err = new Error("render failed");
    render(<ConsoleError error={err} retry={retry} />);
    expect(log).toHaveBeenCalledWith(err);
    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(retry).toHaveBeenCalledOnce();
  });
});
