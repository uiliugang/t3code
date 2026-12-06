import { describe, expect, it } from "@effect/vitest";

import { classifyEndpointResponse } from "./endpointFailure.ts";

describe("classifyEndpointResponse", () => {
  it.each([
    [530, "error code: 1033", "tunnel_down"],
    [530, "", "tunnel_down"],
    [530, "error code: 1016", "dns"],
    [502, "Bad Gateway", "unknown"],
    [503, "", "unknown"],
    [521, "error code: 521", "refused"],
    [524, "", "timeout"],
    [526, "", "tls"],
    [404, "Not Found", "invalid_response"],
  ] as const)("maps HTTP %i with body %j to %s", (status, body, expected) => {
    expect(classifyEndpointResponse(status, body)).toBe(expected);
  });
});
