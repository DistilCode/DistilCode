import { useProject } from "../../context/project"
import { useSync } from "../../context/sync"
import { createMemo, Show } from "solid-js"
import { useTheme } from "../../context/theme"
import { useTuiConfig } from "../../config"
import { InstallationChannel } from "@opencode-ai/core/installation/version"
import { usePluginRuntime } from "../../plugin/runtime"

import { getScrollAcceleration } from "../../util/scroll"
import { WorkspaceLabel } from "../../component/workspace-label"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { useKV } from "../../context/kv.tsx"

export function Sidebar(props: { sessionID: string; overlay?: boolean }) {
  const pluginRuntime = usePluginRuntime()
  const project = useProject()
  const sync = useSync()
  const { theme } = useTheme()
  const tuiConfig = useTuiConfig()
  const session = createMemo(() => sync.session.get(props.sessionID))
  const workspace = () => {
    const workspaceID = session()?.workspaceID
    if (!workspaceID) return
    return project.workspace.get(workspaceID)
  }
  const scrollAcceleration = createMemo(() => getScrollAcceleration(tuiConfig))
  const kv = useKV()
  const [, setCollapsed] = kv.signal("sidebar_collapsed", false)

  const header = () => (
    <box flexDirection="row" flexShrink={0}>
      <box flexGrow={1} minWidth={0}>
        <pluginRuntime.Slot
          name="sidebar_title"
          mode="single_winner"
          session_id={props.sessionID}
          title={session()!.title}
          share_url={session()!.share?.url}
        >
          <box paddingRight={1}>
            <text fg={theme.text}>
              <b>{session()!.title}</b>
            </text>
            <Show when={InstallationChannel !== "latest"}>
              <text fg={theme.textMuted}>{props.sessionID}</text>
            </Show>
            <Show when={session()!.workspaceID}>
              <text fg={theme.textMuted}>
                <Show
                  when={workspace()}
                  fallback={<WorkspaceLabel type="unknown" name={session()!.workspaceID!} status="error" icon />}
                >
                  {(item) => (
                    <WorkspaceLabel
                      type={item().type}
                      name={item().name}
                      status={project.workspace.status(item().id) ?? "error"}
                      icon
                    />
                  )}
                </Show>
              </text>
            </Show>
            <Show when={session()!.share?.url}>
              <text fg={theme.textMuted}>{session()!.share!.url}</text>
            </Show>
          </box>
        </pluginRuntime.Slot>
      </box>
      <SidebarToggle icon="»" onPress={() => setCollapsed(() => true)} />
    </box>
  )

  return (
    <Show when={session()}>
      <box
        backgroundColor={theme.backgroundPanel}
        width={42}
        height="100%"
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={2}
        paddingRight={2}
        position={props.overlay ? "absolute" : "relative"}
      >
        <box
          flexGrow={1}
          minHeight={0}
          flexDirection="column"
          backgroundColor={theme.backgroundPanel}
          paddingTop={1}
          paddingBottom={1}
          paddingLeft={1}
          paddingRight={1}
        >
          <scrollbox
            flexGrow={1}
            minHeight={0}
            scrollAcceleration={scrollAcceleration()}
            verticalScrollbarOptions={{
              trackOptions: {
                backgroundColor: theme.backgroundPanel,
                foregroundColor: theme.borderActive,
              },
            }}
          >
            <box flexShrink={0} gap={1}>
              {header()}
              <pluginRuntime.Slot name="sidebar_content" session_id={props.sessionID} />
            </box>
          </scrollbox>
        </box>

        <pluginRuntime.Slot name="sidebar_control" session_id={props.sessionID} />

        <box flexShrink={0} gap={1} paddingTop={1}>
          <pluginRuntime.Slot name="sidebar_footer" mode="single_winner" session_id={props.sessionID} />
          <text fg={theme.textMuted}>{InstallationVersion}</text>
        </box>
      </box>
    </Show>
  )
}

export function SidebarToggle(props: { icon: string; onPress: () => void }) {
  const { theme } = useTheme()
  return (
    <box
      flexShrink={0}
      width={3}
      height={1}
      alignItems="center"
      justifyContent="center"
      backgroundColor={theme.backgroundElement}
      onMouseDown={props.onPress}
    >
      <text fg={theme.text}>{props.icon}</text>
    </box>
  )
}
