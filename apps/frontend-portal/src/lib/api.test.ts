import { describe, expect, it } from "vitest";
import { ApiError, errorMessage } from "./api";

describe("errorMessage", () => {
  it("adds the request ID of an API error, so the matching API log line can be found", () => {
    const err = new ApiError(500, "INTERNAL", "An unexpected error occurred", [], "req-7f3a");
    expect(errorMessage(err)).toBe("An unexpected error occurred (request ID: req-7f3a)");
  });

  it("leaves the message alone when the API sent no request ID", () => {
    expect(errorMessage(new ApiError(502, "HTTP_ERROR", "Request failed (502)"))).toBe("Request failed (502)");
  });

  it("uses the message of any other error, and a generic text for non-errors", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("boom")).toBe("Something went wrong");
  });
});
