import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentId,
  managedCapabilityDenial,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TagService from "../tags/TagService.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";

const decodeSourceEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
export const PEER_TAG_SYNC_SOURCE_HEADER = "x-t3-source-environment-id";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * A link session is accepted on `/mcp` and here, nowhere else. This is a route and not an MCP
 * tool so that no agent's tool list can hold it: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const tagServiceOption = yield* Effect.serviceOption(TagService.TagService);
    const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    return handlers
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
          if (request.headers.origin !== undefined) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "This route does not accept browser requests.",
            });
          }
          const caller = yield* auth.authenticateMcpClient(request).pipe(
            Effect.mapError((error) =>
              EnvironmentAuth.isServerAuthCredentialError(error)
                ? new EnvironmentHttpUnauthorizedError({
                    message: "Only a linked environment's session is accepted here.",
                  })
                : new EnvironmentHttpInternalServerError({
                    message: "The session could not be checked.",
                  }),
            ),
          );
          return yield* issuer.issue(caller, args.payload).pipe(
            Effect.catchTags({
              PeerClientPairingRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      )
      .handle(
        "tagsSync",
        Effect.fn("environment.peerLink.tagsSync")(function* (args) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers.origin !== undefined) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "This route does not accept browser requests.",
            });
          }
          const caller = yield* auth.authenticateMcpClient(request).pipe(
            Effect.mapError((error) =>
              EnvironmentAuth.isServerAuthCredentialError(error)
                ? new EnvironmentHttpUnauthorizedError({
                    message: "Only a linked environment's session is accepted here.",
                  })
                : new EnvironmentHttpInternalServerError({
                    message: "The session could not be checked.",
                  }),
            ),
          );
          const managedPolicy = Option.isSome(serverSettingsOption)
            ? serverSettingsOption.value.managedPolicy
            : undefined;
          const linksDisabled = managedCapabilityDenial(managedPolicy, "linkedEnvironments");
          if (linksDisabled !== undefined) {
            return yield* new EnvironmentHttpForbiddenError({
              message: linksDisabled,
            });
          }
          const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
          if (
            !caller.peerLink ||
            caller.access !== "full-access" ||
            (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access")
          ) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "Only a full-access linked environment may sync tags here.",
            });
          }
          if (Option.isNone(tagServiceOption)) {
            return {
              changed: { tags: [], repositoryTags: [] },
              snapshot: { tags: [], repositoryTags: [] },
            };
          }
          const sourceHeader = request.headers[PEER_TAG_SYNC_SOURCE_HEADER];
          const sourceEnvironmentId =
            typeof sourceHeader === "string"
              ? Option.getOrUndefined(decodeSourceEnvironmentId(sourceHeader))
              : undefined;
          return yield* tagServiceOption.value
            .applyRemoteSync(args.payload, sourceEnvironmentId)
            .pipe(
              Effect.mapError(
                (error) =>
                  new EnvironmentHttpInternalServerError({
                    message: error.message,
                  }),
              ),
            );
        }),
      );
  }),
);
