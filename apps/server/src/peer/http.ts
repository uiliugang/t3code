import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpNotFoundError,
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
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SkillSyncService from "../skills/SkillSyncService.ts";
import * as TagService from "../tags/TagService.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";

const decodeSourceEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
export const PEER_SYNC_SOURCE_HEADER = "x-t3-source-environment-id";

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
    const skillSyncServiceOption = yield* Effect.serviceOption(SkillSyncService.SkillSyncService);
    const serverEnvironmentOption = yield* Effect.serviceOption(
      ServerEnvironment.ServerEnvironment,
    );
    const serverIdentityOption = yield* Effect.serviceOption(
      ServerEnvironment.ServerEnvironmentIdentity,
    );
    const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

    const getSelfEnvironmentId = Option.isSome(serverEnvironmentOption)
      ? serverEnvironmentOption.value.getEnvironmentId.pipe(Effect.asSome)
      : Option.isSome(serverIdentityOption)
        ? serverIdentityOption.value.getEnvironmentId.pipe(Effect.asSome)
        : Effect.succeed(Option.none<EnvironmentId>());

    // Shared peer-link full-access guard runs under the enclosing route handler span.
    const authorizeFullAccessPeer = Effect.fnUntraced(function* (
      request: HttpServerRequest.HttpServerRequest,
      forbiddenMessage: string,
    ) {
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
          message: forbiddenMessage,
        });
      }
      return caller;
    });

    const readSourceEnvironmentId = (request: HttpServerRequest.HttpServerRequest) => {
      const sourceHeader = request.headers[PEER_SYNC_SOURCE_HEADER];
      return typeof sourceHeader === "string"
        ? Option.getOrUndefined(decodeSourceEnvironmentId(sourceHeader))
        : undefined;
    };

    const resolveAuthenticatedSkillSource = Effect.fnUntraced(function* (
      caller: EnvironmentAuth.McpClientSession,
      request: HttpServerRequest.HttpServerRequest,
      resourceLabel: string,
    ) {
      const rawHeader = request.headers[PEER_SYNC_SOURCE_HEADER];
      const headerSourceEnvironmentId = readSourceEnvironmentId(request);
      const selfEnvId = Option.getOrUndefined(yield* getSelfEnvironmentId);

      if (caller.peerEnvironmentId !== undefined) {
        if (rawHeader !== undefined && headerSourceEnvironmentId !== caller.peerEnvironmentId) {
          return yield* new EnvironmentHttpForbiddenError({
            message: `x-t3-source-environment-id header does not match the authenticated peer for ${resourceLabel}.`,
          });
        }
        if (selfEnvId !== undefined && caller.peerEnvironmentId === selfEnvId) {
          return yield* new EnvironmentHttpForbiddenError({
            message: `Source environment cannot match the target environment for ${resourceLabel}.`,
          });
        }
        return {
          sourceEnvironmentId: caller.peerEnvironmentId,
          sourceEnvironmentVerified: true,
        } as const;
      }

      if (headerSourceEnvironmentId === undefined) {
        return yield* new EnvironmentHttpForbiddenError({
          message: `A valid x-t3-source-environment-id header is required for ${resourceLabel}.`,
        });
      }
      if (selfEnvId !== undefined && headerSourceEnvironmentId === selfEnvId) {
        return yield* new EnvironmentHttpForbiddenError({
          message: `Source environment cannot match the target environment for ${resourceLabel}.`,
        });
      }
      return {
        sourceEnvironmentId: headerSourceEnvironmentId,
        sourceEnvironmentVerified: false,
      } as const;
    });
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
          const caller = yield* authorizeFullAccessPeer(
            request,
            "Only a full-access linked environment may sync tags here.",
          );
          if (Option.isNone(tagServiceOption)) {
            return {
              changed: { tags: [], repositoryTags: [] },
              snapshot: { tags: [], repositoryTags: [] },
            };
          }
          const rawHeader = request.headers[PEER_SYNC_SOURCE_HEADER];
          const headerSourceEnvironmentId = readSourceEnvironmentId(request);
          if (
            caller.peerEnvironmentId !== undefined &&
            rawHeader !== undefined &&
            headerSourceEnvironmentId !== caller.peerEnvironmentId
          ) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "x-t3-source-environment-id header does not match the authenticated peer.",
            });
          }
          const sourceEnvironmentId = caller.peerEnvironmentId ?? headerSourceEnvironmentId;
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
      )
      .handle(
        "skillsSync",
        Effect.fn("environment.peerLink.skillsSync")(function* (args) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const caller = yield* authorizeFullAccessPeer(
            request,
            "Only a full-access linked environment may sync skills here.",
          );
          const { sourceEnvironmentId, sourceEnvironmentVerified } =
            yield* resolveAuthenticatedSkillSource(caller, request, "skill sync");
          if (Option.isNone(skillSyncServiceOption)) {
            return {
              changed: { definitions: [] },
              snapshot: { definitions: [] },
            };
          }
          return yield* skillSyncServiceOption.value
            .handlePeerSync(args.payload, sourceEnvironmentId, { sourceEnvironmentVerified })
            .pipe(
              Effect.catchTags({
                EnvironmentHttpForbiddenError: (error) => Effect.fail(error),
                SkillManagerError: (error) =>
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: error.message,
                    }),
                  ),
              }),
            );
        }),
      )
      .handle(
        "skillsBlob",
        Effect.fn("environment.peerLink.skillsBlob")(function* (args) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          const caller = yield* authorizeFullAccessPeer(
            request,
            "Only a full-access linked environment may download skill packages here.",
          );
          const { sourceEnvironmentId, sourceEnvironmentVerified } =
            yield* resolveAuthenticatedSkillSource(caller, request, "skill blobs");
          if (Option.isNone(skillSyncServiceOption)) {
            return yield* new EnvironmentHttpNotFoundError({
              message: "Skill sync is not available on this environment.",
            });
          }
          return yield* skillSyncServiceOption.value
            .serveBlobForPeer(args.params.skillId, args.params.digest, sourceEnvironmentId, {
              sourceEnvironmentVerified,
            })
            .pipe(
              Effect.catchTags({
                SkillBlobForbiddenError: (error) =>
                  Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
                SkillBlobNotFoundError: (error) =>
                  Effect.fail(new EnvironmentHttpNotFoundError({ message: error.message })),
                SkillManagerError: (error) =>
                  Effect.fail(
                    error.reason === "not-found"
                      ? new EnvironmentHttpNotFoundError({ message: error.message })
                      : new EnvironmentHttpInternalServerError({ message: error.message }),
                  ),
              }),
            );
        }),
      );
  }),
);
