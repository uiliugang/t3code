import { createFileRoute } from "@tanstack/react-router";
import { TagsAndRepositoriesSettings } from "../components/settings/TagsAndRepositoriesSettings";

export const Route = createFileRoute("/_chat/settings/tags")({
  component: TagsAndRepositoriesSettings,
});
