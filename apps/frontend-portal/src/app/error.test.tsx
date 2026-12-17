import { fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import AppError from "./error";
import GlobalError from "./global-error";

afterEach(() => vi.restoreAllMocks());

describe("app error boundary (console menu and header, sign-in page)", () => {
  it("shows the error with its request ID and retries", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const retry = vi.fn();
    render(<AppError error={new ApiError(500, "INTERNAL", "An unexpected error occurred", [], "req-7f3a")} retry={retry} />);
    expect(screen.getByText("An unexpected error occurred (request ID: req-7f3a)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(retry).toHaveBeenCalledOnce();
  });
});

describe("global error boundary (root layout)", () => {
  it("renders its own document with the error ID, since it replaces the root layout", () => {
    const err = Object.assign(new Error("An error occurred in the Server Components render."), { digest: "2841936503" });
    const html = renderToStaticMarkup(<GlobalError error={err} retry={() => {}} />);
    expect(html).toMatch(/^<html lang="en"[^>]*>(<head>.*<\/head>)?<body[^>]*>/);
    expect(html).toContain("<title>Error · Thermis</title>");
    expect(html).toContain("Something went wrong");
    expect(html).toContain("2841936503");
  });
});
