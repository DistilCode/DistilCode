import { createMemo, createSignal } from "solid-js"
import { useLocal } from "../context/local"
import { map, pipe, flatMap, entries, filter, sortBy, take } from "remeda"
import { ModelClasses } from "@opencode-ai/core/model-classes"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { createDialogProviderOptions, DialogProvider } from "./dialog-provider"
import { DialogVariant } from "./dialog-variant"
import * as fuzzysort from "fuzzysort"
import { useConnected } from "./use-connected"
import { useSync } from "../context/sync"
import { useTheme } from "../context/theme"

// Set while onboarding is open: the provider dialogs land here after an API key, and AutoJev is not offered there.
export const [hideAutoJev, setHideAutoJev] = createSignal(false)

export function DialogModelClasses() {
  const local = useLocal()
  const sync = useSync()
  const dialog = useDialog()
  const { theme } = useTheme()

  function label(id: ModelClasses.ID, model: { providerID: string; modelID: string } | undefined) {
    if (!model) return "No model set"
    const provider = sync.data.provider.find((item) => item.id === model.providerID)
    const info = provider?.models[model.modelID]
    const variant = local.model.classes.variant(id)
    return `${provider?.name ?? model.providerID} · ${info?.name ?? model.modelID}${variant ? ` · ${variant}` : ""}`
  }

  const options = createMemo(() => [
    ...(hideAutoJev()
      ? []
      : [
          {
            value: "autojev" as const,
            title: "AutoJev",
            description: !local.model.canUseAutoJev()
              ? "Available only before the first message in a chat"
              : local.model.autoJev()
                ? "On · Alt+J to turn off"
                : "Jev chooses the chat model from one of three classes",
            details: ["Uses the three configured classes. Free for users, with usage limits."],
            disabled: !local.model.canUseAutoJev(),
            gutter: local.model.autoJev() ? () => <text fg={theme.success}>●</text> : undefined,
            onSelect: () => {
              local.model.toggleAutoJev()
            },
          },
        ]),
    ...ModelClasses.ids.map((id) => {
      const meta = ModelClasses.meta[id]
      return {
        value: id,
        title: meta.title,
        description: label(id, local.model.classes.current(id)),
        details: [meta.description],
        onSelect: () => {
          dialog.replace(() => <DialogModel classID={id} />)
        },
      }
    }),
  ])

  return <DialogSelect<ModelClasses.ID | "autojev"> options={options()} title="Select model class" />
}

export function DialogModel(props: { providerID?: string; classID?: ModelClasses.ID }) {
  const local = useLocal()
  const sync = useSync()
  const dialog = useDialog()
  const [query, setQuery] = createSignal("")

  const connected = useConnected()
  const providers = createDialogProviderOptions()

  const showExtra = createMemo(() => connected() && !props.providerID)

  const options = createMemo(() => {
    const needle = query().trim()
    const showSections = showExtra() && needle.length === 0
    const favorites = connected() ? local.model.favorite() : []
    const recents = local.model.recent()

    function toOptions(items: typeof favorites, category: string) {
      if (!showSections) return []
      return items.flatMap((item) => {
        const provider = sync.data.provider.find((provider) => provider.id === item.providerID)
        if (!provider) return []
        const model = provider.models[item.modelID]
        if (!model) return []
        return [
          {
            key: item,
            value: { providerID: provider.id, modelID: model.id },
            title: model.name ?? item.modelID,
            description: provider.name,
            category,
            disabled: provider.id === "opencode" && model.id.includes("-nano"),
            footer: model.cost?.input === 0 && provider.id === "opencode" ? "Free" : undefined,
            onSelect: () => {
              onSelect(provider.id, model.id)
            },
          },
        ]
      })
    }

    const favoriteOptions = toOptions(favorites, "Favorites")
    const recentOptions = toOptions(
      recents.filter(
        (item) => !favorites.some((fav) => fav.providerID === item.providerID && fav.modelID === item.modelID),
      ),
      "Recent",
    )

    const providerOptions = pipe(
      sync.data.provider,
      sortBy(
        (provider) => provider.id !== "opencode",
        (provider) => provider.name,
      ),
      flatMap((provider) =>
        pipe(
          provider.models,
          entries(),
          filter(([_, info]) => info.status !== "deprecated"),
          filter(([_, info]) => (props.providerID ? info.providerID === props.providerID : true)),
          map(([model, info]) => {
            return {
              value: { providerID: provider.id, modelID: model },
              title: info.name ?? model,
              releaseDate: info.release_date,
              description: favorites.some((item) => item.providerID === provider.id && item.modelID === model)
                ? "(Favorite)"
                : undefined,
              category: connected() ? provider.name : undefined,
              disabled: provider.id === "opencode" && model.includes("-nano"),
              footer: info.cost?.input === 0 && provider.id === "opencode" ? "Free" : undefined,
              onSelect() {
                onSelect(provider.id, model)
              },
            }
          }),
          filter((option) => {
            if (!showSections) return true
            if (
              favorites.some(
                (item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID,
              )
            )
              return false
            if (
              recents.some(
                (item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID,
              )
            )
              return false
            return true
          }),
          (options) => sortModelOptions(options, props.providerID !== undefined),
        ),
      ),
    )

    const popularProviders = !connected()
      ? pipe(
          providers(),
          map((option) => ({
            ...option,
            category: "Popular providers",
          })),
          take(6),
        )
      : []

    if (needle) {
      return [
        ...sortModelOptions(
          fuzzysort.go(needle, providerOptions, { keys: ["title", "category"] }).map((x) => x.obj),
          false,
        ),
        ...fuzzysort.go(needle, popularProviders, { keys: ["title"] }).map((x) => x.obj),
      ]
    }

    return [...favoriteOptions, ...recentOptions, ...providerOptions, ...popularProviders]
  })

  const provider = createMemo(() =>
    props.providerID ? sync.data.provider.find((item) => item.id === props.providerID) : null,
  )

  const title = createMemo(() => {
    if (props.classID) return `Select ${ModelClasses.meta[props.classID].title}`
    const value = provider()
    if (!value) return "Select model"
    return value.name
  })

  const current = createMemo(() => (props.classID ? local.model.classes.current(props.classID) : local.model.current()))

  function onSelect(providerID: string, modelID: string) {
    const model = { providerID, modelID }
    if (props.classID) {
      const classID = props.classID
      local.model.classes.set(classID, model)
      if (classID === "class1") local.model.variant.set(undefined, model)
      if (local.model.variant.list(model).length > 0) {
        dialog.replace(() => (
          <DialogVariant
            model={model}
            selected={() => local.model.classes.variant(classID) ?? "default"}
            onSelect={(variant) => {
              local.model.classes.setVariant(classID, variant)
              if (classID === "class1") local.model.variant.set(variant, model)
              dialog.replace(() => <DialogModelClasses />)
            }}
          />
        ))
        return
      }
      dialog.replace(() => <DialogModelClasses />)
      return
    }
    local.model.set(model, { recent: true })
    if (local.model.variant.list(model).length > 0) {
      dialog.replace(() => <DialogVariant model={model} />)
      return
    }
    dialog.clear()
  }

  return (
    <DialogSelect<ReturnType<typeof options>[number]["value"]>
      options={options()}
      actions={[
        {
          command: "model.dialog.provider",
          title: connected() ? "Connect provider" : "View all providers",
          onTrigger() {
            dialog.replace(() => <DialogProvider />)
          },
        },
        {
          command: "model.dialog.favorite",
          title: "Favorite",
          hidden: !connected(),
          onTrigger: (option) => {
            local.model.toggleFavorite(option.value as { providerID: string; modelID: string })
          },
        },
      ]}
      onFilter={setQuery}
      flat={true}
      skipFilter={true}
      title={title()}
      current={current()}
    />
  )
}

export function sortModelOptions<T extends { footer?: string; releaseDate: string | number; title: string }>(
  options: T[],
  newestFirst: boolean,
) {
  if (newestFirst) return sortBy(options, [(option) => option.releaseDate, "desc"], (option) => option.title)
  return sortBy(
    options,
    (option) => option.footer !== "Free",
    [(option) => option.releaseDate, "desc"],
    (option) => option.title,
  )
}
