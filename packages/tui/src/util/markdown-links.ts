import path from "node:path"
import { pathToFileURL } from "node:url"
import { BoxRenderable, CodeRenderable, type MarkdownOptions, type Renderable } from "@opentui/core"

export function resolveFileLink(href: string, cwd: string) {
  if (/^[a-z]:[\\/]/i.test(href)) return pathToFileURL(href).href
  if (!href || /^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(href)) return href
  return new URL(href.replaceAll("\\", "/"), pathToFileURL(path.resolve(cwd) + path.sep)).href
}

export function fileLinkRenderer(cwd: string): NonNullable<MarkdownOptions["renderNode"]> {
  return (token, context) => {
    resolveTokens(token, cwd)
    const rendered = context.defaultRender()
    if (!rendered) return rendered
    resolveChunks(rendered, cwd)
    // Nested blocks can create new children on update; recreate them so those
    // children also get the link resolver after syntax highlighting.
    if (token.type !== "list" && token.type !== "blockquote") return rendered
    const wrapper = new BoxRenderable(rendered.ctx, {
      flexDirection: "column",
      flexShrink: 0,
      marginTop: rendered.marginTop,
    })
    rendered.marginTop = 0
    wrapper.add(rendered)
    return wrapper
  }
}

function resolveTokens(value: unknown, cwd: string) {
  if (!value || typeof value !== "object") return
  if ("type" in value && value.type === "link" && "href" in value && typeof value.href === "string") {
    value.href = resolveFileLink(value.href, cwd)
  }
  Object.values(value).forEach((child) => resolveTokens(child, cwd))
}

function resolveChunks(rendered: Renderable, cwd: string) {
  if (rendered instanceof CodeRenderable && rendered.filetype === "markdown") {
    const onChunks = rendered.onChunks
    rendered.onChunks = async (chunks, context) =>
      ((await onChunks?.(chunks, context)) ?? chunks).map((chunk) =>
        chunk.link ? { ...chunk, link: { ...chunk.link, url: resolveFileLink(chunk.link.url, cwd) } } : chunk,
      )
  }
  rendered.getChildren().forEach((child) => resolveChunks(child, cwd))
}
