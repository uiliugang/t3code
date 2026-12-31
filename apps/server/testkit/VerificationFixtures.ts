import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Layer from "effect/Layer";
import { workspaceFoldersTestLayer } from "./CheckpointFixtures.ts";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as CheckpointService from "../src/orchestration-v2/CheckpointService.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as WorkspaceRepositoryResolver from "../src/workspace/WorkspaceRepositoryResolver.ts";
export const verificationCheckpoints = CheckpointService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      WorkspaceRepositoryResolver.layer,
      CheckpointStore.layer,
      IdAllocator.layer,
      workspaceFoldersTestLayer(),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(VcsDriverRegistry.layer, GitVcsDriver.layer)),
  Layer.provideMerge(VcsProcess.layer),
);
