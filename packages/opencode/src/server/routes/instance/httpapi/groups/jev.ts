import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"

export const AutoJevPayload = Schema.Struct({
  prompt: Schema.String,
})

export const JevApi = HttpApi.make("jev").add(
  HttpApiGroup.make("jev")
    .add(
      HttpApiEndpoint.post("autoJev", "/experimental/jev/auto", {
        query: WorkspaceRoutingQuery,
        payload: AutoJevPayload,
        success: Schema.Struct({
          modelClass: Schema.optional(Schema.Literals(["class1", "class2", "class3"])),
          error: Schema.optional(Schema.String),
        }),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.jev.auto",
          summary: "Pick a model class",
          description:
            "AutoJev: pick the model class for a prompt with the user's Jev endpoint, or their Class 3 model when none is set.",
        }),
      ),
    )
    .annotateMerge(OpenApi.annotations({ title: "jev", description: "Jev decision routes." }))
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
